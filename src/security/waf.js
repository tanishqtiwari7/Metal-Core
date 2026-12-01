const logger = require("../utils/logger");

function escapeRegex(input) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// "::ffff:10.0.0.1" and "10.0.0.1" are the same client on a dual-stack socket.
function normalizeIp(ip) {
  return String(ip).replace(/^::ffff:/i, "");
}

// Decodes each valid escape on its own, so one malformed escape cannot hide the rest.
function decode(value) {
  return value
    .replace(/\+/g, " ")
    .replace(/%([0-9a-f]{2})/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16)));
}

// A heuristic pattern filter. It is not a substitute for input validation upstream.
function createWaf({ config, metrics }) {
  const builtInPatterns = [
    /(?:\.|%2e){2}\//i,
    /<\s*script/i,
    /(?:union\s+select|select\s+\*\s+from|drop\s+table)/i,
    /(?:\bor\b\s+1=1|\band\b\s+1=1)/i,
    /(?:\$\{|`|\|\||&&)/i,
  ];

  const customPatterns = config.waf.customPatterns
    .map((pattern) => {
      try {
        return new RegExp(pattern, "i");
      } catch (error) {
        logger.warn("waf_invalid_pattern", { pattern, detail: error.message });
        return null;
      }
    })
    .filter(Boolean);

  const blockedUaRegexes = config.waf.blockedUserAgents.map(
    (item) => new RegExp(escapeRegex(item), "i"),
  );

  const blockedIps = new Set(config.waf.blockedIps.map(normalizeIp));

  function inspect(req) {
    const ip = normalizeIp(req.ip || req.socket.remoteAddress || "");
    if (blockedIps.has(ip)) {
      return { rule: "blocked_ip", detail: ip };
    }

    const userAgent = String(req.headers["user-agent"] || "");
    if (blockedUaRegexes.some((regex) => regex.test(userAgent))) {
      return { rule: "blocked_user_agent", detail: userAgent };
    }

    if (req.originalUrl.length > config.waf.maxUrlLength) {
      return { rule: "url_too_long", detail: req.originalUrl.length };
    }

    const inspectionString = [
      req.originalUrl,
      decode(req.originalUrl),
      userAgent,
      String(req.headers["x-forwarded-for"] || ""),
    ].join("\n");

    const hit = [...builtInPatterns, ...customPatterns].find((regex) =>
      regex.test(inspectionString),
    );
    if (hit) {
      return { rule: "pattern_match", detail: hit.toString() };
    }

    return null;
  }

  return function wafMiddleware(req, res, next) {
    if (!config.waf.enabled) {
      next();
      return;
    }

    const violation = inspect(req);
    if (!violation) {
      next();
      return;
    }

    metrics.markWafBlocked();
    if (config.waf.mode === "log") {
      logger.warn("waf_match", violation);
      next();
      return;
    }

    res.status(403).json({
      error: "Blocked by WAF",
      rule: violation.rule,
    });
  };
}

module.exports = {
  createWaf,
};
