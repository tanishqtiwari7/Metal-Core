// Keys stay readable ("<url> <method> <host>") so they can be purged by URL or URL prefix.
// A request target cannot contain a space, so the space is an unambiguous separator.
function buildCacheKeyFromParts(method, url, host = "") {
  return `${url} ${method} ${String(host).toLowerCase()}`;
}

function buildCacheKeyFromRequest(req) {
  return buildCacheKeyFromParts(req.method, req.originalUrl, req.headers.host);
}

module.exports = {
  buildCacheKeyFromParts,
  buildCacheKeyFromRequest,
};
