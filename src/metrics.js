function createMetrics() {
  const state = {
    startedAt: Date.now(),
    totalRequests: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheBypassed: 0,
    cacheStaleServed: 0,
    upstreamErrors: 0,
    retries: 0,
    rateLimited: 0,
    wafBlocked: 0,
    responsesByStatus: {},
    upstreamRequests: {},
  };

  return {
    markRequest() {
      state.totalRequests += 1;
    },
    markCacheHit() {
      state.cacheHits += 1;
    },
    markCacheMiss() {
      state.cacheMisses += 1;
    },
    markCacheBypassed() {
      state.cacheBypassed += 1;
    },
    markCacheStale() {
      state.cacheStaleServed += 1;
    },
    markUpstreamError() {
      state.upstreamErrors += 1;
    },
    markRetry() {
      state.retries += 1;
    },
    markRateLimited() {
      state.rateLimited += 1;
    },
    markWafBlocked() {
      state.wafBlocked += 1;
    },
    markStatus(status) {
      const key = String(status);
      state.responsesByStatus[key] = (state.responsesByStatus[key] || 0) + 1;
    },
    markUpstream(url) {
      state.upstreamRequests[url] = (state.upstreamRequests[url] || 0) + 1;
    },
    snapshot() {
      const uptimeMs = Date.now() - state.startedAt;
      return {
        ...state,
        uptimeMs,
        // Share of cache lookups that hit; bypassed requests are not lookups.
        hitRate:
          state.cacheHits + state.cacheMisses
            ? state.cacheHits / (state.cacheHits + state.cacheMisses)
            : 0,
      };
    },
  };
}

module.exports = {
  createMetrics,
};
