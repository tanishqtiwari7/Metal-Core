const crypto = require("node:crypto");
const express = require("express");
const { buildCacheKeyFromParts } = require("./cache/cacheKey");
const { RedisStore } = require("./cache/redisStore");
const { createHealthChecker } = require("./lb/healthChecker");
const { UpstreamPool } = require("./lb/upstreamPool");
const { createMetrics } = require("./metrics");
const { createProxyHandler } = require("./proxyHandler");
const { createRateLimiter } = require("./security/rateLimiter");
const { createWaf } = require("./security/waf");
const logger = require("./utils/logger");

function toBool(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  return String(value).toLowerCase() === "true";
}

// Unlike "value || fallback", keeps an explicit 0.
function toNumber(value, fallback) {
  const number = value === undefined || value === null || value === "" ? NaN : Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function toPositive(value, fallback) {
  return toNumber(value, fallback) || fallback;
}

function normalizeOptions(input = {}) {
  const cache = input.cache || {};
  const health = input.health || {};
  const sticky = input.sticky || {};
  const admin = input.admin || {};
  const retry = input.retry || {};
  const rateLimit = input.rateLimit || {};
  const waf = input.waf || {};

  return {
    appName: input.appName || "metal-lb-cache",
    port: toNumber(input.port, 8080),
    upstreams: Array.isArray(input.upstreams) ? input.upstreams : [],
    maxBodyBytes: toNumber(input.maxBodyBytes, 10 * 1024 * 1024),
    exposeUpstream: toBool(input.exposeUpstream, false),
    strategy: input.strategy || "round-robin",
    retry: {
      attempts: toNumber(retry.attempts, 1),
      retryOn5xx: toBool(retry.retryOn5xx, true),
    },
    requestTimeoutMs: toPositive(input.requestTimeoutMs, 8000),
    trustProxy: toBool(input.trustProxy, false),
    healthPath: health.path || "/health",
    healthIntervalMs: toPositive(health.intervalMs, 8000),
    healthTimeoutMs: toPositive(health.timeoutMs, 2000),
    sticky: {
      enabled: toBool(sticky.enabled, false),
      header: sticky.header || "x-session-id",
      cookieName: sticky.cookieName || "sid",
    },
    adminToken: admin.token || "",
    cache: {
      enabled: toBool(cache.enabled, true),
      ttlSeconds: toNumber(cache.ttlSeconds, 30),
      staleIfErrorSeconds: toNumber(cache.staleIfErrorSeconds, 60),
      maxObjectBytes: toNumber(cache.maxObjectBytes, 2 * 1024 * 1024),
      redisUrl: cache.redisUrl || "redis://127.0.0.1:6379",
      redisInitialConnectTimeoutMs: toNumber(cache.redisInitialConnectTimeoutMs, 1200),
      redisErrorLogIntervalMs: toNumber(cache.redisErrorLogIntervalMs, 5000),
      keyPrefix: cache.keyPrefix || "mlbc",
      bypassHeader: cache.bypassHeader || "x-cache-bypass",
      methods: Array.isArray(cache.methods) ? cache.methods : ["GET"],
      statuses: Array.isArray(cache.statuses) ? cache.statuses : [200],
      // Authorization and Cookie are always treated as private.
      privateHeaders: [
        ...new Set(
          [
            "authorization",
            "cookie",
            ...(cache.privateHeaders || ["x-api-key", "x-auth-token"]),
            rateLimit.keyHeader || "",
          ]
            .map((name) => String(name).toLowerCase())
            .filter(Boolean),
        ),
      ],
      l1MaxBytes: toNumber(cache.l1MaxBytes, 64 * 1024 * 1024),
      l1Enabled: toBool(cache.l1Enabled, true),
      l1TtlMs: toNumber(cache.l1TtlMs, 1000),
      l1MaxEntries: toNumber(cache.l1MaxEntries, 2000),
    },
    rateLimit: {
      enabled: toBool(rateLimit.enabled, false),
      windowMs: toPositive(rateLimit.windowMs, 60000),
      maxRequests: toNumber(rateLimit.maxRequests, 120),
      burst: toNumber(rateLimit.burst, 30),
      keyHeader: rateLimit.keyHeader || "",
      blockDurationMs: toNumber(rateLimit.blockDurationMs, 120000),
      skipPaths: Array.isArray(rateLimit.skipPaths)
        ? rateLimit.skipPaths
        : ["/lb/health"],
    },
    waf: {
      enabled: toBool(waf.enabled, false),
      mode: waf.mode || "block",
      maxUrlLength: toNumber(waf.maxUrlLength, 2048),
      blockedUserAgents: Array.isArray(waf.blockedUserAgents)
        ? waf.blockedUserAgents
        : [],
      blockedIps: Array.isArray(waf.blockedIps) ? waf.blockedIps : [],
      customPatterns: Array.isArray(waf.customPatterns)
        ? waf.customPatterns
        : [],
    },
  };
}

function normalizeMethods(methods) {
  return methods.map((method) => String(method).toUpperCase());
}

function createMetal(options = {}) {
  const config = normalizeOptions(options);
  config.cache.methods = normalizeMethods(config.cache.methods);

  if (!config.upstreams.length) {
    throw new Error("createMetal requires at least one upstream URL");
  }

  const app = express();
  const metrics = createMetrics();
  const pool = new UpstreamPool(config.upstreams, config.strategy);
  const cacheStore = new RedisStore({
    url: config.cache.redisUrl,
    keyPrefix: config.cache.keyPrefix,
    enabled: config.cache.enabled,
    initialConnectTimeoutMs: config.cache.redisInitialConnectTimeoutMs,
    errorLogIntervalMs: config.cache.redisErrorLogIntervalMs,
    l1Enabled: config.cache.l1Enabled,
    l1TtlMs: config.cache.l1TtlMs,
    l1MaxEntries: config.cache.l1MaxEntries,
    l1MaxBytes: config.cache.l1MaxBytes,
  });

  const checker = createHealthChecker({
    pool,
    healthPath: config.healthPath,
    intervalMs: config.healthIntervalMs,
    timeoutMs: config.healthTimeoutMs,
  });

  let server = null;
  const waf = createWaf({ config, metrics });
  const rateLimiter = createRateLimiter({ config, cacheStore, metrics });

  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();
  const isAdmin = (req) =>
    Boolean(config.adminToken) &&
    crypto.timingSafeEqual(digest(req.headers["x-admin-token"]), digest(config.adminToken));

  function requireAdmin(req, res, next) {
    if (!config.adminToken) {
      return res.status(403).json({ error: "Admin endpoints are disabled: set an admin token" });
    }
    if (!isAdmin(req)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    return next();
  }

  // Runs before the admin routes so that token guessing is limited too.
  app.use(rateLimiter);

  // Public liveness shows counts only; upstream details need the admin token.
  app.get("/lb/health", (req, res) => {
    const items = pool.all();
    const healthy = items.filter((item) => item.healthy).length;
    res.json({
      ok: healthy > 0,
      app: config.appName,
      healthy,
      total: items.length,
      ...(isAdmin(req) ? { upstreams: items } : {}),
    });
  });

  app.get("/lb/stats", requireAdmin, (_req, res) => {
    res.json({
      ok: true,
      cacheReady: cacheStore.isReady(),
      strategy: config.strategy,
      stats: metrics.snapshot(),
    });
  });

  app.post("/lb/cache/purge", requireAdmin, async (req, res) => {
    const url = String(req.query.url || "");
    const method = String(req.query.method || "GET").toUpperCase();
    let prefix = String(req.query.prefix || "");

    if (!url && !prefix) {
      return res.status(400).json({
        error:
          "Provide either url (with optional method) or prefix query parameter",
      });
    }
    if (prefix && !prefix.startsWith("/")) {
      prefix = `/${prefix}`;
    }

    try {
      // A URL purge removes the entries for every Host.
      const target = url ? buildCacheKeyFromParts(method, url) : prefix;
      const deleted = await cacheStore.deleteByPrefix(target);
      if (config.cache.enabled && !cacheStore.isReady()) {
        return res.status(503).json({
          error: "Only the local cache was purged: Redis is not ready",
          deleted,
        });
      }
      return res.json({ ok: true, deleted, ...(url ? { url, method } : { prefix }) });
    } catch (error) {
      logger.error("purge_failed", { detail: error.message });
      return res.status(500).json({ error: "Purge failed" });
    }
  });

  app.use(waf);
  app.use(createProxyHandler({ config, pool, cacheStore, metrics }));

  return {
    app,
    config,
    metrics,
    async listen(port = config.port) {
      if (server) {
        return server;
      }

      await cacheStore.connect();

      await new Promise((resolve, reject) => {
        const candidate = app.listen(port, (error) => {
          if (error) {
            reject(error);
            return;
          }
          server = candidate;
          resolve();
        });
      });
      checker.start();

      return server;
    },
    async close() {
      checker.stop();
      cacheStore.disconnect();
      if (!server) {
        return;
      }
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      server = null;
    },
  };
}

module.exports = {
  createMetal,
};
