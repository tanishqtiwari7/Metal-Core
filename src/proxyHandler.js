const http = require("node:http");
const https = require("node:https");
const { pipeline } = require("node:stream");
const { urlToHttpOptions } = require("node:url");
const logger = require("./utils/logger");
const { buildCacheKeyFromParts, buildCacheKeyFromRequest } = require("./cache/cacheKey");
const { isRequestCacheable, responsePolicy } = require("./cache/policy");

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

// Drops hop-by-hop headers, including any named by the Connection header.
function endToEndHeaders(source) {
  const headers = { ...source };
  const listed = String(headers.connection || "")
    .split(",")
    .map((name) => name.trim().toLowerCase());
  for (const name of [...HOP_BY_HOP_HEADERS, ...listed]) {
    delete headers[name];
  }
  return headers;
}

function upstreamRequestHeaders(req, config, body, cacheable) {
  const headers = endToEndHeaders(req.headers);
  delete headers.host;
  delete headers.expect;
  delete headers["content-length"];

  if (body.length || req.headers["content-length"] !== undefined) {
    headers["content-length"] = body.length;
  }
  if (cacheable) {
    headers["accept-encoding"] = "identity";
  }

  const client = String(req.socket.remoteAddress || "").replace(/^::ffff:/i, "");
  const previous = config.trustProxy ? req.headers["x-forwarded-for"] : "";
  headers["x-forwarded-for"] = previous ? `${previous}, ${client}` : client;
  headers["x-forwarded-proto"] = req.protocol || "http";
  if (req.headers.host) {
    headers["x-forwarded-host"] = req.headers.host;
  }
  return headers;
}

// Collects the request body so that idempotent requests can be replayed.
// Resolves null when the body is larger than the limit.
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => resolve(size > limit ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Sends one attempt. Redirects are not followed and bodies are not decompressed.
function sendUpstream({ upstreamUrl, req, headers, body, timeoutMs, onRequest }) {
  return new Promise((resolve, reject) => {
    const target = new URL(upstreamUrl);
    const options = urlToHttpOptions(target);
    const client = target.protocol === "https:" ? https : http;
    const outgoing = client.request({
      protocol: options.protocol,
      hostname: options.hostname,
      port: options.port,
      auth: options.auth,
      method: req.method,
      path: `${target.pathname.replace(/\/$/, "")}${req.originalUrl}`,
      headers,
    });
    onRequest(outgoing);

    const timer = setTimeout(() => {
      outgoing.destroy(Object.assign(new Error("upstream timeout"), { code: "ETIMEDOUT" }));
    }, timeoutMs);

    outgoing.on("response", (response) => {
      clearTimeout(timer);
      // After the headers arrive the timeout applies to idle time, except for event streams.
      if (!String(response.headers["content-type"]).startsWith("text/event-stream")) {
        outgoing.setTimeout(timeoutMs, () => outgoing.destroy());
      }
      resolve(response);
    });
    outgoing.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    outgoing.end(body);
  });
}

function parseCookies(rawCookieHeader) {
  if (!rawCookieHeader) {
    return {};
  }
  return rawCookieHeader.split(";").reduce((acc, part) => {
    const [key, ...rest] = part.trim().split("=");
    if (key) {
      acc[key] = rest.join("=");
    }
    return acc;
  }, {});
}

function getSelectionKey(req, config) {
  if (config.sticky.enabled) {
    const fromHeader = req.headers[config.sticky.header.toLowerCase()];
    if (fromHeader) {
      return String(fromHeader);
    }
    const fromCookie = parseCookies(req.headers.cookie)[config.sticky.cookieName];
    if (fromCookie) {
      return fromCookie;
    }
  }
  return req.ip || req.socket.remoteAddress || "default";
}

function createProxyHandler({ config, pool, cacheStore, metrics }) {
  const provider = () => (cacheStore.isReady() ? "redis" : "memory");

  function sendCached(res, entry, label) {
    const age = Math.max(0, Math.floor((Date.now() - entry.storedAt) / 1000));
    const body = Buffer.from(entry.body, "base64");
    metrics.markStatus(entry.status);
    res.writeHead(entry.status, {
      "content-length": body.length,
      ...entry.headers,
      age: entry.upstreamAge + age,
      "x-cache": label,
      "x-cache-provider": provider(),
    });
    res.end(body);
  }

  async function invalidate(req) {
    for (const method of ["GET", "HEAD"]) {
      const key = buildCacheKeyFromParts(method, req.originalUrl, req.headers.host);
      try {
        await cacheStore.delete(key);
      } catch (error) {
        logger.warn("cache_invalidate_failed", { detail: error.message });
      }
    }
  }

  async function store(key, req, response, chunks, policy) {
    const headers = endToEndHeaders(response.headers);
    delete headers.age;
    if (req.method !== "HEAD") {
      delete headers["content-length"];
    }
    const now = Date.now();
    const staleSeconds = policy.mustRevalidate ? 0 : config.cache.staleIfErrorSeconds;
    try {
      await cacheStore.set(
        key,
        {
          status: response.statusCode,
          headers,
          body: Buffer.concat(chunks).toString("base64"),
          storedAt: now,
          upstreamAge: Number(response.headers.age || 0),
          freshUntil: now + policy.ttlSeconds * 1000,
          staleUntil: now + (policy.ttlSeconds + staleSeconds) * 1000,
        },
        policy.ttlSeconds + staleSeconds,
      );
    } catch (error) {
      logger.warn("cache_write_failed", { detail: error.message });
    }
  }

  async function relay(req, res, { upstream, response }, cacheable, cacheKey) {
    const headers = endToEndHeaders(response.headers);
    headers["x-cache"] = cacheable ? "MISS" : "BYPASS";
    headers["x-cache-provider"] = provider();
    if (config.exposeUpstream) {
      headers["x-lb-target"] = upstream.url;
    }

    if (!SAFE_METHODS.has(req.method) && response.statusCode < 400) {
      await invalidate(req);
    }

    const policy = cacheable
      ? responsePolicy(response.statusCode, response.headers, config)
      : null;
    let chunks = policy ? [] : null;
    let size = 0;

    metrics.markStatus(response.statusCode);
    res.writeHead(response.statusCode, headers);
    response.on("data", (chunk) => {
      if (!chunks) {
        return;
      }
      size += chunk.length;
      if (size > config.cache.maxObjectBytes) {
        chunks = null;
      } else {
        chunks.push(chunk);
      }
    });

    const failure = await new Promise((resolve) => pipeline(response, res, resolve));
    if (failure) {
      logger.warn("proxy_stream_failed", { target: upstream.url, detail: failure.message });
    } else if (chunks && response.complete) {
      await store(cacheKey, req, response, chunks, policy);
    }
  }

  return async function proxyHandler(req, res) {
    metrics.markRequest();

    if (!req.originalUrl.startsWith("/") && req.originalUrl !== "*") {
      metrics.markStatus(400);
      res.status(400).json({ error: "Only origin-form request targets are supported" });
      return;
    }

    const cacheable = isRequestCacheable(req, config);
    const cacheKey = cacheable ? buildCacheKeyFromRequest(req) : null;
    let stale = null;

    if (cacheable) {
      try {
        const cached = await cacheStore.get(cacheKey);
        if (cached && Date.now() <= cached.freshUntil) {
          metrics.markCacheHit();
          sendCached(res, cached, "HIT");
          return;
        }
        if (cached && Date.now() <= cached.staleUntil) {
          stale = cached;
        }
      } catch (error) {
        logger.warn("cache_read_failed", { detail: error.message });
      }
      metrics.markCacheMiss();
    } else if (config.cache.enabled && req.method === "GET") {
      metrics.markCacheBypassed();
    }

    const body = await readBody(req, config.maxBodyBytes);
    if (body === null) {
      metrics.markStatus(413);
      res.status(413).json({ error: "Request body too large" });
      return;
    }

    let current = null;
    let clientGone = false;
    res.on("close", () => {
      if (!res.writableFinished) {
        clientGone = true;
        current?.destroy();
      }
    });

    const headers = upstreamRequestHeaders(req, config, body, cacheable);
    const idempotent = IDEMPOTENT_METHODS.has(req.method);
    const selectionKey = getSelectionKey(req, config);
    const maxAttempts = 1 + Math.max(0, config.retry.attempts);
    const attempted = [];
    let result = null;
    let lastError = null;

    try {
      for (let attempt = 0; attempt < maxAttempts && !clientGone; attempt += 1) {
        const upstream = pool.nextHealthy(selectionKey, attempted);
        if (!upstream) {
          break;
        }
        if (attempt > 0) {
          metrics.markRetry();
        }
        attempted.push(upstream.url);
        pool.onRequestStart(upstream.url);
        metrics.markUpstream(upstream.url);

        let response;
        try {
          response = await sendUpstream({
            upstreamUrl: upstream.url,
            req,
            headers,
            body,
            timeoutMs: config.requestTimeoutMs,
            onRequest: (outgoing) => {
              current = outgoing;
            },
          });
        } catch (error) {
          pool.onRequestEnd(upstream.url);
          if (clientGone) {
            break;
          }
          lastError = error;
          metrics.markUpstreamError();
          logger.error("proxy_failed", { target: upstream.url, detail: error.message });
          // A refused connection never delivered the request, so any method may retry.
          if (idempotent || error.code === "ECONNREFUSED") {
            continue;
          }
          break;
        }

        const retry =
          idempotent &&
          config.retry.retryOn5xx &&
          response.statusCode >= 500 &&
          attempt + 1 < maxAttempts &&
          pool.hasHealthy(attempted);
        if (retry) {
          response.destroy();
          pool.onRequestEnd(upstream.url);
          continue;
        }

        result = { upstream, response };
        break;
      }

      if (clientGone) {
        result?.response.destroy();
        return;
      }

      if (stale && (!result || [500, 502, 503, 504].includes(result.response.statusCode))) {
        result?.response.destroy();
        metrics.markCacheStale();
        sendCached(res, stale, "STALE");
        return;
      }

      if (result) {
        await relay(req, res, result, cacheable, cacheKey);
        return;
      }

      const status = !lastError ? 503 : lastError.code === "ETIMEDOUT" ? 504 : 502;
      const message = {
        502: "Bad gateway",
        503: "No healthy upstreams available",
        504: "Upstream timed out",
      }[status];
      metrics.markStatus(status);
      res.status(status).json({ error: message });
    } finally {
      if (result) {
        pool.onRequestEnd(result.upstream.url);
      }
    }
  };
}

module.exports = {
  createProxyHandler,
};
