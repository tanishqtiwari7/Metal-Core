const crypto = require("node:crypto");
const logger = require("../utils/logger");

// Fixed-window limiter. Every client IP is limited; when keyHeader is set, each
// key value is limited as well, so rotating keys does not reset the IP budget.
function createRateLimiter({ config, cacheStore, metrics }) {
  const memoryWindow = new Map();
  const memoryBlocked = new Map();
  let memoryBucket = 0;

  const limit = config.rateLimit.maxRequests + config.rateLimit.burst;

  function identities(req) {
    const list = [`ip:${req.ip || req.socket.remoteAddress || "anon"}`];
    const header = config.rateLimit.keyHeader.toLowerCase();
    if (header && req.headers[header]) {
      // Hashed so that credentials are never written into Redis key names.
      const digest = crypto.createHash("sha256").update(String(req.headers[header])).digest("hex");
      list.push(`key:${digest}`);
    }
    return list;
  }

  function shouldSkip(req) {
    return config.rateLimit.skipPaths.some(
      (skip) =>
        req.path === skip || req.path.startsWith(skip.endsWith("/") ? skip : `${skip}/`),
    );
  }

  async function checkRedis(id) {
    const bucket = Math.floor(Date.now() / config.rateLimit.windowMs);
    if (await cacheStore.exists(`rl:block:${id}`)) {
      return { allowed: false, remaining: 0 };
    }

    const count = await cacheStore.increment(`rl:count:${id}:${bucket}`, config.rateLimit.windowMs);
    if (count === null) {
      return null;
    }
    if (count > limit) {
      if (config.rateLimit.blockDurationMs > 0) {
        await cacheStore.setString(`rl:block:${id}`, "1", config.rateLimit.blockDurationMs);
      }
      return { allowed: false, remaining: 0 };
    }
    return { allowed: true, remaining: limit - count };
  }

  function checkMemory(id) {
    const now = Date.now();
    const bucket = Math.floor(now / config.rateLimit.windowMs);
    if (bucket !== memoryBucket) {
      // Drop the previous window and expired blocks so memory stays bounded.
      memoryBucket = bucket;
      memoryWindow.clear();
      for (const [key, until] of memoryBlocked) {
        if (until <= now) {
          memoryBlocked.delete(key);
        }
      }
    }

    if ((memoryBlocked.get(id) || 0) > now) {
      return { allowed: false, remaining: 0 };
    }

    const count = (memoryWindow.get(id) || 0) + 1;
    memoryWindow.set(id, count);
    if (count > limit) {
      if (config.rateLimit.blockDurationMs > 0) {
        memoryBlocked.set(id, now + config.rateLimit.blockDurationMs);
      }
      return { allowed: false, remaining: 0 };
    }
    return { allowed: true, remaining: limit - count };
  }

  async function check(id) {
    if (cacheStore.isReady()) {
      try {
        const result = await checkRedis(id);
        if (result) {
          return result;
        }
      } catch (error) {
        logger.warn("rate_limit_redis_failed", { detail: error.message });
      }
    }
    return checkMemory(id);
  }

  return async function rateLimiter(req, res, next) {
    if (!config.rateLimit.enabled || shouldSkip(req)) {
      next();
      return;
    }

    let remaining = limit;
    let allowed = true;
    for (const id of identities(req)) {
      const result = await check(id);
      remaining = Math.min(remaining, result.remaining);
      if (!result.allowed) {
        allowed = false;
        break;
      }
    }

    res.setHeader("x-ratelimit-limit", String(limit));
    res.setHeader("x-ratelimit-remaining", String(allowed ? remaining : 0));

    if (!allowed) {
      metrics.markRateLimited();
      const waitMs = config.rateLimit.blockDurationMs || config.rateLimit.windowMs;
      res.setHeader("retry-after", String(Math.ceil(waitMs / 1000)));
      res.status(429).json({ error: "Too many requests" });
      return;
    }

    next();
  };
}

module.exports = {
  createRateLimiter,
};
