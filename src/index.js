require("dotenv").config();
const { loadConfig } = require("./config");
const logger = require("./utils/logger");
const { createMetal } = require("./metal");

async function startFromEnv() {
  const config = loadConfig();

  const metal = createMetal({
    appName: config.appName,
    port: config.port,
    upstreams: config.upstreams,
    maxBodyBytes: config.maxBodyBytes,
    exposeUpstream: config.exposeUpstream,
    strategy: config.strategy,
    retry: config.retry,
    requestTimeoutMs: config.requestTimeoutMs,
    trustProxy: config.trustProxy,
    sticky: config.sticky,
    admin: {
      token: config.adminToken,
    },
    health: {
      path: config.healthPath,
      intervalMs: config.healthIntervalMs,
      timeoutMs: config.healthTimeoutMs,
    },
    cache: {
      enabled: config.cache.enabled,
      ttlSeconds: config.cache.ttlSeconds,
      staleIfErrorSeconds: config.cache.staleIfErrorSeconds,
      maxObjectBytes: config.cache.maxObjectBytes,
      redisUrl: config.cache.redisUrl,
      redisInitialConnectTimeoutMs: config.cache.redisInitialConnectTimeoutMs,
      redisErrorLogIntervalMs: config.cache.redisErrorLogIntervalMs,
      keyPrefix: config.cache.keyPrefix,
      bypassHeader: config.cache.bypassHeader,
      methods: config.cache.methods,
      statuses: config.cache.statuses,
      privateHeaders: config.cache.privateHeaders,
      l1MaxBytes: config.cache.l1MaxBytes,
      l1Enabled: config.cache.l1Enabled,
      l1TtlMs: config.cache.l1TtlMs,
      l1MaxEntries: config.cache.l1MaxEntries,
    },
    rateLimit: config.rateLimit,
    waf: config.waf,
  });
  await metal.listen(config.port);
  logger.info("lb_started", {
    port: config.port,
    strategy: config.strategy,
    upstreamCount: config.upstreams.length,
    cacheEnabled: config.cache.enabled,
    redisUrl: config.cache.redisUrl,
  });
  return metal;
}

if (require.main === module) {
  startFromEnv().catch((error) => {
    logger.error("fatal", { detail: error.message });
    process.exit(1);
  });
} else {
  module.exports = {
    createMetal,
    startFromEnv,
  };
}
