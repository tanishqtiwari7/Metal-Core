function toBool(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  return String(value).toLowerCase() === "true";
}

function toStringArray(value, fallback = []) {
  if (!value) {
    return fallback;
  }
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function toNumberArray(value, fallback = []) {
  return toStringArray(value, fallback.map(String))
    .map((item) => Number(item))
    .filter((num) => Number.isFinite(num));
}

function normalizeMethods(methods) {
  return methods.map((method) => String(method).toUpperCase());
}

function parseUpstreams(raw) {
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((entry) => {
      const [rawUrl, rawWeight] = entry.split("|").map((s) => s.trim());
      return {
        url: rawUrl.replace(/\/$/, ""),
        weight: Math.max(1, Number(rawWeight || 1)),
      };
    });
}

function loadConfig() {
  const upstreams = parseUpstreams(process.env.UPSTREAMS);

  return {
    appName: process.env.APP_NAME || "metal-lb-cache",
    env: process.env.NODE_ENV || "development",
    port: Number(process.env.PORT || 8080),
    requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 8000),
    healthPath: process.env.HEALTH_PATH || "/health",
    healthIntervalMs: Number(process.env.HEALTH_INTERVAL_MS || 8000),
    healthTimeoutMs: Number(process.env.HEALTH_TIMEOUT_MS || 2000),
    strategy: process.env.LB_STRATEGY || "round-robin",
    retry: {
      attempts: Number(process.env.LB_RETRY_ATTEMPTS || 1),
      retryOn5xx: toBool(process.env.LB_RETRY_ON_5XX, true),
    },
    trustProxy: toBool(process.env.TRUST_PROXY, false),
    sticky: {
      enabled: toBool(process.env.LB_STICKY_ENABLED, false),
      header: process.env.LB_STICKY_HEADER || "x-session-id",
      cookieName: process.env.LB_STICKY_COOKIE || "sid",
    },
    adminToken: process.env.ADMIN_TOKEN || "",
    upstreams,
    maxBodyBytes: process.env.MAX_BODY_BYTES,
    exposeUpstream: toBool(process.env.LB_EXPOSE_UPSTREAM, false),
    cache: {
      enabled: toBool(process.env.CACHE_ENABLED, true),
      ttlSeconds: Number(process.env.CACHE_TTL_SECONDS || 30),
      staleIfErrorSeconds: Number(
        process.env.CACHE_STALE_IF_ERROR_SECONDS || 60,
      ),
      maxObjectBytes: Number(
        process.env.CACHE_MAX_OBJECT_BYTES || 2 * 1024 * 1024,
      ),
      redisUrl: process.env.REDIS_URL || "redis://127.0.0.1:6379",
      redisInitialConnectTimeoutMs: Number(
        process.env.CACHE_REDIS_CONNECT_TIMEOUT_MS || 1200,
      ),
      redisErrorLogIntervalMs: Number(
        process.env.CACHE_REDIS_ERROR_LOG_INTERVAL_MS || 5000,
      ),
      keyPrefix: process.env.CACHE_KEY_PREFIX || "mlbc",
      bypassHeader: process.env.CACHE_BYPASS_HEADER || "x-cache-bypass",
      methods: toStringArray(process.env.CACHE_METHODS, ["GET"]),
      statuses: toNumberArray(process.env.CACHE_STATUSES, [200]),
      privateHeaders: toStringArray(process.env.CACHE_PRIVATE_HEADERS, [
        "x-api-key",
        "x-auth-token",
      ]),
      l1MaxBytes: process.env.CACHE_L1_MAX_BYTES,
      l1Enabled: toBool(process.env.CACHE_L1_ENABLED, true),
      l1TtlMs: Number(process.env.CACHE_L1_TTL_MS || 1000),
      l1MaxEntries: Number(process.env.CACHE_L1_MAX_ENTRIES || 2000),
    },
    rateLimit: {
      enabled: toBool(process.env.RATE_LIMIT_ENABLED, false),
      windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60000),
      maxRequests: Number(process.env.RATE_LIMIT_MAX_REQUESTS || 120),
      burst: Number(process.env.RATE_LIMIT_BURST || 30),
      keyHeader: process.env.RATE_LIMIT_KEY_HEADER || "",
      blockDurationMs: Number(
        process.env.RATE_LIMIT_BLOCK_DURATION_MS || 120000,
      ),
      skipPaths: toStringArray(process.env.RATE_LIMIT_SKIP_PATHS, [
        "/lb/health",
      ]),
    },
    waf: {
      enabled: toBool(process.env.WAF_ENABLED, false),
      mode: process.env.WAF_MODE || "block",
      maxUrlLength: Number(process.env.WAF_MAX_URL_LENGTH || 2048),
      blockedUserAgents: toStringArray(process.env.WAF_BLOCKED_USER_AGENTS, []),
      blockedIps: toStringArray(process.env.WAF_BLOCKED_IPS, []),
      customPatterns: toStringArray(process.env.WAF_CUSTOM_PATTERNS, []),
    },
  };
}

function loadNormalizedConfig() {
  const config = loadConfig();
  config.cache.methods = normalizeMethods(config.cache.methods);
  return config;
}

module.exports = {
  loadConfig: loadNormalizedConfig,
};
