function createRateLimiter({ config, cacheStore, metrics }) {
  const memoryWindow = new Map();
  const memoryBlocked = new Map();

  function now() {
    return Date.now();
  }

  function buildFingerprint(req) {
    const headerKey = config.rateLimit.keyHeader
      ? req.headers[config.rateLimit.keyHeader.toLowerCase()]
      : null;
    return String(
      headerKey ||
        req.ip ||
        req.headers["x-forwarded-for"] ||
        req.socket.remoteAddress ||
        "anon",
    );
  }

  function shouldSkip(req) {
    return config.rateLimit.skipPaths.some((prefix) =>
      req.path.startsWith(prefix),
    );
  }

  function windowKey(fp, bucket) {
    return `rl:count:${fp}:${bucket}`;
  }

  function blockKey(fp) {
    return `rl:block:${fp}`;
  }

  async function checkRedis(fp) {
    const limit = config.rateLimit.maxRequests + config.rateLimit.burst;
    const bucket = Math.floor(now() / config.rateLimit.windowMs);
    const blocked = await cacheStore.exists(blockKey(fp));
    if (blocked) {
      return { allowed: false, limit };
    }

    const count = await cacheStore.increment(
      windowKey(fp, bucket),
      config.rateLimit.windowMs,
    );
    if (count === null) {
      return null;
    }

    const remaining = Math.max(0, limit - count);
    if (count > limit) {
      if (config.rateLimit.blockDurationMs > 0) {
        await cacheStore.setString(
          blockKey(fp),
          "1",
          config.rateLimit.blockDurationMs,
        );
      }
      return { allowed: false, remaining, limit };
    }

    return { allowed: true, remaining, limit };
  }

  function checkMemory(fp) {
    const limit = config.rateLimit.maxRequests + config.rateLimit.burst;
    const blockedUntil = memoryBlocked.get(fp) || 0;
    if (blockedUntil > now()) {
      return { allowed: false, remaining: 0, limit };
    }

    const bucket = Math.floor(now() / config.rateLimit.windowMs);
    const key = `${fp}:${bucket}`;
    const current = memoryWindow.get(key) || 0;
    const count = current + 1;
    memoryWindow.set(key, count);

    const remaining = Math.max(0, limit - count);
    if (count > limit) {
      if (config.rateLimit.blockDurationMs > 0) {
        memoryBlocked.set(fp, now() + config.rateLimit.blockDurationMs);
      }
      return { allowed: false, remaining, limit };
    }

    return { allowed: true, remaining, limit };
  }

  return async function rateLimiter(req, res, next) {
    if (!config.rateLimit.enabled || shouldSkip(req)) {
      next();
      return;
    }

    const fp = buildFingerprint(req);
    let result = null;

    if (cacheStore.isReady()) {
      result = await checkRedis(fp);
    }

    if (!result) {
      result = checkMemory(fp);
    }

    res.setHeader("x-ratelimit-limit", String(result.limit));
    res.setHeader("x-ratelimit-remaining", String(result.remaining || 0));

    if (!result.allowed) {
      metrics.markRateLimited();
      res.status(429).json({
        error: "Too many requests",
      });
      return;
    }

    next();
  };
}

module.exports = {
  createRateLimiter,
};
