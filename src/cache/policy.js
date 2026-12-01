// Conservative shared-cache rules, a subset of RFC 9111. When in doubt, do not cache.
const CACHEABLE_METHODS = new Set(["GET", "HEAD"]);

function parseCacheControl(value) {
  const directives = new Map();
  for (const part of String(value || "").split(",")) {
    const [name, ...rest] = part.trim().split("=");
    if (name) {
      directives.set(name.toLowerCase(), rest.join("=").replace(/"/g, ""));
    }
  }
  return directives;
}

function isBypassRequested(req, config) {
  const bypass = String(req.headers[config.cache.bypassHeader] || "").toLowerCase();
  const directives = parseCacheControl(req.headers["cache-control"]);
  return (
    bypass === "1" ||
    bypass === "true" ||
    directives.has("no-cache") ||
    directives.has("no-store")
  );
}

function isRequestCacheable(req, config) {
  return (
    config.cache.enabled &&
    CACHEABLE_METHODS.has(req.method) &&
    config.cache.methods.includes(req.method) &&
    !req.headers.range &&
    !Number(req.headers["content-length"] || 0) &&
    !req.headers["transfer-encoding"] &&
    // Requests carrying credentials get per-user answers: never share them.
    !config.cache.privateHeaders.some((name) => req.headers[name] !== undefined) &&
    !isBypassRequested(req, config)
  );
}

// Returns { ttlSeconds, mustRevalidate } or null when the response must not be stored.
function responsePolicy(status, headers, config) {
  if (status === 206 || !config.cache.statuses.includes(status)) {
    return null;
  }
  if (headers["set-cookie"]) {
    return null;
  }

  const encoding = String(headers["content-encoding"] || "identity").toLowerCase();
  if (encoding !== "identity") {
    return null;
  }

  // Upstream requests for cacheable traffic always ask for identity encoding,
  // so Accept-Encoding is the only Vary member that is safe to ignore.
  const vary = String(headers.vary || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (vary.some((item) => item !== "accept-encoding")) {
    return null;
  }

  const directives = parseCacheControl(headers["cache-control"]);
  if (["no-store", "no-cache", "private"].some((name) => directives.has(name))) {
    return null;
  }

  let lifetime = config.cache.ttlSeconds;
  if (directives.has("s-maxage")) {
    lifetime = Number(directives.get("s-maxage"));
  } else if (directives.has("max-age")) {
    lifetime = Number(directives.get("max-age"));
  } else if (headers.expires !== undefined) {
    lifetime = (Date.parse(headers.expires) - Date.now()) / 1000;
  }

  const remaining = lifetime - Number(headers.age || 0);
  const ttlSeconds = Math.ceil(Math.min(config.cache.ttlSeconds, remaining));
  if (!(ttlSeconds > 0)) {
    return null;
  }

  return {
    ttlSeconds,
    mustRevalidate: ["must-revalidate", "proxy-revalidate", "s-maxage"].some(
      (name) => directives.has(name),
    ),
  };
}

module.exports = {
  isRequestCacheable,
  responsePolicy,
};
