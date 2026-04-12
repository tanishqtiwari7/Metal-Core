const logger = require("./utils/logger");
const { buildCacheKeyFromRequest } = require("./cache/cacheKey");

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function copyHeadersToUpstream(req) {
  const headers = { ...req.headers };
  delete headers.host;
  return headers;
}

function applyUpstreamHeaders(res, headers) {
  for (const [key, value] of headers.entries()) {
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      continue;
    }
    res.setHeader(key, value);
  }
}

function shouldUseCache(req, config) {
  const bypassValue = String(
    req.headers[config.cache.bypassHeader] || "",
  ).toLowerCase();
  const cacheControl = String(req.headers["cache-control"] || "").toLowerCase();
  const noCacheByHeader = bypassValue === "1" || bypassValue === "true";
  const noCacheByControl =
    cacheControl.includes("no-cache") || cacheControl.includes("no-store");
  return (
    config.cache.enabled &&
    config.cache.methods.includes(req.method) &&
    !noCacheByHeader &&
    !noCacheByControl
  );
}

function shouldStoreResponse(statusCode, bodyLength, config) {
  return (
    config.cache.statuses.includes(statusCode) &&
    bodyLength <= config.cache.maxObjectBytes
  );
}

function isFresh(entry) {
  if (!entry || !entry.freshUntil) {
    return true;
  }
  return Date.now() <= entry.freshUntil;
}

function isStaleUsable(entry) {
  if (!entry || !entry.staleUntil) {
    return false;
  }
  return Date.now() <= entry.staleUntil;
}

function parseCookies(rawCookieHeader) {
  if (!rawCookieHeader) {
    return {};
  }
  return rawCookieHeader.split(";").reduce((acc, part) => {
    const [key, ...rest] = part.trim().split("=");
    if (!key) {
      return acc;
    }
    acc[key] = rest.join("=");
    return acc;
  }, {});
}

function getSelectionKey(req, config) {
  const stickyHeaderValue = req.headers[config.sticky.header];
  if (config.sticky.enabled && stickyHeaderValue) {
    return String(stickyHeaderValue);
  }

  if (config.sticky.enabled) {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[config.sticky.cookieName]) {
      return cookies[config.sticky.cookieName];
    }
  }

  return req.ip || req.socket.remoteAddress || "default";
}

function createProxyHandler({ config, pool, cacheStore, metrics }) {
  return async function proxyHandler(req, res) {
    metrics.markRequest();

    const cacheEligible = shouldUseCache(req, config);
    if (!cacheEligible && config.cache.enabled && req.method === "GET") {
      metrics.markCacheBypassed();
    }

    const cacheKey = cacheEligible ? buildCacheKeyFromRequest(req) : null;
    const cacheProvider = cacheStore.isReady() ? "redis" : "disabled";

    let staleCandidate = null;

    if (cacheEligible) {
      try {
        const cached = await cacheStore.get(cacheKey);
        if (cached && isFresh(cached)) {
          Object.entries(cached.headers || {}).forEach(([key, value]) => {
            res.setHeader(key, value);
          });
          res.setHeader("x-cache", "HIT");
          res.setHeader("x-cache-provider", cacheProvider);
          metrics.markCacheHit();
          metrics.markStatus(cached.status);
          res.status(cached.status).send(Buffer.from(cached.body, "base64"));
          return;
        }

        if (cached && isStaleUsable(cached)) {
          staleCandidate = cached;
        }
      } catch (error) {
        logger.warn("cache_read_failed", { detail: error.message });
      }
    }

    if (cacheEligible) {
      metrics.markCacheMiss();
    }

    const selectionKey = getSelectionKey(req, config);
    const maxAttempts = Math.max(1, 1 + Number(config.retry.attempts || 0));
    const attempted = [];
    let lastFailure = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const upstream = pool.nextHealthy(selectionKey, attempted);
      if (!upstream) {
        break;
      }

      attempted.push(upstream.url);
      pool.onRequestStart(upstream.url);
      metrics.markUpstream(upstream.url);

      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        config.requestTimeoutMs,
      );

      try {
        const hasBody = req.method !== "GET" && req.method !== "HEAD";
        const upstreamResponse = await fetch(
          `${upstream.url}${req.originalUrl}`,
          {
            method: req.method,
            headers: copyHeadersToUpstream(req),
            body: hasBody ? req.body : undefined,
            signal: controller.signal,
          },
        );

        const bodyBuffer = Buffer.from(await upstreamResponse.arrayBuffer());
        const retriable5xx =
          config.retry.retryOn5xx &&
          upstreamResponse.status >= 500 &&
          attempt + 1 < maxAttempts;

        if (retriable5xx) {
          metrics.markRetry();
          lastFailure = {
            status: upstreamResponse.status,
            headers: upstreamResponse.headers,
            bodyBuffer,
            upstreamUrl: upstream.url,
          };
          continue;
        }

        applyUpstreamHeaders(res, upstreamResponse.headers);
        res.setHeader("x-cache", "MISS");
        res.setHeader("x-cache-provider", cacheProvider);
        res.setHeader("x-lb-target", upstream.url);
        metrics.markStatus(upstreamResponse.status);
        res.status(upstreamResponse.status).send(bodyBuffer);

        if (
          cacheEligible &&
          shouldStoreResponse(
            upstreamResponse.status,
            bodyBuffer.length,
            config,
          )
        ) {
          const now = Date.now();
          const staleWindow = Math.max(0, config.cache.staleIfErrorSeconds);
          const headersToCache = {
            "content-type":
              upstreamResponse.headers.get("content-type") ||
              "application/octet-stream",
          };

          await cacheStore.set(
            cacheKey,
            {
              status: upstreamResponse.status,
              headers: headersToCache,
              body: bodyBuffer.toString("base64"),
              freshUntil: now + config.cache.ttlSeconds * 1000,
              staleUntil: now + (config.cache.ttlSeconds + staleWindow) * 1000,
            },
            config.cache.ttlSeconds + staleWindow,
          );
        }

        return;
      } catch (error) {
        logger.error("proxy_failed", {
          target: upstream.url,
          detail: error.message,
        });
        metrics.markUpstreamError();
        if (attempt + 1 < maxAttempts) {
          metrics.markRetry();
        }
        lastFailure = {
          status: 502,
          error,
          upstreamUrl: upstream.url,
        };
      } finally {
        pool.onRequestEnd(upstream.url);
        clearTimeout(timeout);
      }
    }

    if (staleCandidate) {
      Object.entries(staleCandidate.headers || {}).forEach(([key, value]) => {
        res.setHeader(key, value);
      });
      res.setHeader("x-cache", "STALE");
      res.setHeader("x-cache-provider", cacheProvider);
      metrics.markCacheStale();
      metrics.markStatus(staleCandidate.status);
      res
        .status(staleCandidate.status)
        .send(Buffer.from(staleCandidate.body, "base64"));
      return;
    }

    if (lastFailure && lastFailure.bodyBuffer && lastFailure.headers) {
      applyUpstreamHeaders(res, lastFailure.headers);
      res.setHeader("x-cache", "MISS");
      res.setHeader("x-cache-provider", cacheProvider);
      res.setHeader("x-lb-target", lastFailure.upstreamUrl || "unknown");
      metrics.markStatus(lastFailure.status);
      res.status(lastFailure.status).send(lastFailure.bodyBuffer);
      return;
    }

    metrics.markStatus(503);
    res.status(503).json({
      error: "No healthy upstreams available",
    });
  };
}

module.exports = {
  createProxyHandler,
};
