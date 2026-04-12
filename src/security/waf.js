function escapeRegex(input) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const blockedUaRegexes = config.waf.blockedUserAgents.map(
    (item) => new RegExp(escapeRegex(item), "i"),
  );

  const blockedIps = new Set(config.waf.blockedIps);

  function inspect(req) {
    const ip = req.ip || req.socket.remoteAddress || "";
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
