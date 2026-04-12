const crypto = require("node:crypto");

function buildCacheKeyFromParts(method, url) {
  const base = `${method}:${url}`;
  return crypto.createHash("sha1").update(base).digest("hex");
}

function buildCacheKeyFromRequest(req) {
  return buildCacheKeyFromParts(req.method, req.originalUrl);
}

module.exports = {
  buildCacheKeyFromParts,
  buildCacheKeyFromRequest,
};
