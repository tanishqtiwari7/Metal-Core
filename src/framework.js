const express = require("express");
const { buildCacheKeyFromParts } = require("./cache/cacheKey");
const { RedisStore } = require("./cache/redisStore");
const { createHealthChecker } = require("./lb/healthChecker");
const { UpstreamPool } = require("./lb/upstreamPool");
const { createMetrics } = require("./metrics");
const { createProxyHandler } = require("./proxyHandler");
const { createRateLimiter } = require("./security/rateLimiter");
const { createWaf } = require("./security/waf");

function toBool(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  return String(value).toLowerCase() === "true";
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
    port: Number(input.port || 8080),
    upstreams: Array.isArray(input.upstreams) ? input.upstreams : [],
    strategy: input.strategy || "round-robin",
    retry: {
      attempts: Number(retry.attempts || 1),
      retryOn5xx: toBool(retry.retryOn5xx, true),
    },
    requestTimeoutMs: Number(input.requestTimeoutMs || 8000),
    trustProxy: toBool(input.trustProxy, false),
    healthPath: health.path || "/health",
    healthIntervalMs: Number(health.intervalMs || 8000),
    healthTimeoutMs: Number(health.timeoutMs || 2000),
    sticky: {
      enabled: toBool(sticky.enabled, false),
      header: sticky.header || "x-session-id",
      cookieName: sticky.cookieName || "sid",
    },
    adminToken: admin.token || "",
    cache: {
      enabled: toBool(cache.enabled, true),
      ttlSeconds: Number(cache.ttlSeconds || 30),
      staleIfErrorSeconds: Number(cache.staleIfErrorSeconds || 60),
      maxObjectBytes: Number(cache.maxObjectBytes || 2 * 1024 * 1024),
      redisUrl: cache.redisUrl || "redis://127.0.0.1:6379",
      redisInitialConnectTimeoutMs: Number(
        cache.redisInitialConnectTimeoutMs || 1200,
      ),
      redisErrorLogIntervalMs: Number(cache.redisErrorLogIntervalMs || 5000),
      keyPrefix: cache.keyPrefix || "mlbc",
      bypassHeader: cache.bypassHeader || "x-cache-bypass",
      methods: Array.isArray(cache.methods) ? cache.methods : ["GET"],
      statuses: Array.isArray(cache.statuses) ? cache.statuses : [200],
      l1Enabled: toBool(cache.l1Enabled, true),
      l1TtlMs: Number(cache.l1TtlMs || 1000),
      l1MaxEntries: Number(cache.l1MaxEntries || 2000),
    },
    rateLimit: {
      enabled: toBool(rateLimit.enabled, false),
      windowMs: Number(rateLimit.windowMs || 60000),
      maxRequests: Number(rateLimit.maxRequests || 120),
      burst: Number(rateLimit.burst || 30),
      keyHeader: rateLimit.keyHeader || "",
      blockDurationMs: Number(rateLimit.blockDurationMs || 120000),
      skipPaths: Array.isArray(rateLimit.skipPaths)
        ? rateLimit.skipPaths
        : ["/lb/health"],
    },
    waf: {
      enabled: toBool(waf.enabled, false),
      mode: waf.mode || "block",
      maxUrlLength: Number(waf.maxUrlLength || 2048),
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
  app.use(express.raw({ type: "*/*", limit: "10mb" }));

  app.get("/lb/health", (_req, res) => {
    res.json({
      ok: true,
      app: config.appName,
      upstreams: pool.all(),
    });
  });

  app.get("/lb/stats", (_req, res) => {
    res.json({
      ok: true,
      cacheReady: cacheStore.isReady(),
      strategy: config.strategy,
      stats: metrics.snapshot(),
    });
  });

  app.post("/lb/cache/purge", async (req, res) => {
    if (config.adminToken) {
      const token = req.headers["x-admin-token"];
      if (token !== config.adminToken) {
        return res.status(401).json({ error: "Unauthorized" });
      }
    }

    if (!cacheStore.isReady()) {
      return res.status(503).json({ error: "Cache backend is not ready" });
    }

    const url = String(req.query.url || "");
    const method = String(req.query.method || "GET").toUpperCase();
    const prefix = String(req.query.prefix || "");

    if (!url && !prefix) {
      return res.status(400).json({
        error:
          "Provide either url (with optional method) or prefix query parameter",
      });
    }

    try {
      if (url) {
        const key = buildCacheKeyFromParts(method, url);
        const deleted = await cacheStore.delete(key);
        return res.json({ ok: true, deleted, key, method, url });
      }

      const deleted = await cacheStore.deleteByPrefix(prefix);
      return res.json({ ok: true, deleted, prefix });
    } catch (error) {
      return res
        .status(500)
        .json({ error: "Purge failed", detail: error.message });
    }
  });

  app.use(waf);
  app.use(rateLimiter);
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
      checker.start();

      await new Promise((resolve) => {
        server = app.listen(port, resolve);
      });

      return server;
    },
    async close() {
      checker.stop();
      if (!server) {
        return;
      }
      await new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      server = null;
    },
  };
}

module.exports = {
  createMetal,
};
