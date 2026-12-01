const crypto = require("node:crypto");

const STRATEGIES = [
  "round-robin",
  "weighted-round-robin",
  "least-connections",
  "random",
  "ip-hash",
];

class UpstreamPool {
  constructor(upstreams, strategy = "round-robin") {
    if (!STRATEGIES.includes(strategy)) {
      throw new Error(`Unknown balancing strategy "${strategy}". Use one of: ${STRATEGIES.join(", ")}`);
    }

    this.items = upstreams.map((upstream) => {
      if (typeof upstream === "string") {
        return {
          url: upstream,
          weight: 1,
          currentWeight: 0,
          healthy: true,
          lastCheckAt: null,
          lastError: null,
          activeRequests: 0,
        };
      }

      return {
        url: upstream.url,
        weight: Math.max(1, Number(upstream.weight || 1)),
        currentWeight: 0,
        healthy: true,
        lastCheckAt: null,
        lastError: null,
        activeRequests: 0,
      };
    });
    this.items = this.items.filter((item) => Boolean(item.url));
    this.items = this.items.map((item) => ({
      ...item,
      healthy: true,
      lastCheckAt: null,
      lastError: null,
      activeRequests: 0,
    }));
    this.cursor = 0;
    this.strategy = strategy;
  }

  all() {
    return this.items;
  }

  mark(url, healthy, errorMessage = null) {
    const item = this.items.find((entry) => entry.url === url);
    if (!item) {
      return;
    }
    item.healthy = healthy;
    item.lastCheckAt = Date.now();
    item.lastError = errorMessage;
  }

  onRequestStart(url) {
    const item = this.items.find((entry) => entry.url === url);
    if (!item) {
      return;
    }
    item.activeRequests += 1;
  }

  onRequestEnd(url) {
    const item = this.items.find((entry) => entry.url === url);
    if (!item) {
      return;
    }
    item.activeRequests = Math.max(0, item.activeRequests - 1);
  }

  pickRoundRobin(healthy) {
    const pick = healthy[this.cursor % healthy.length];
    this.cursor += 1;
    return pick;
  }

  pickRandom(healthy) {
    const index = Math.floor(Math.random() * healthy.length);
    return healthy[index];
  }

  pickLeastConnections(healthy) {
    let pick = healthy[0];
    for (const item of healthy) {
      if (item.activeRequests < pick.activeRequests) {
        pick = item;
      }
    }
    return pick;
  }

  pickWeightedRoundRobin(healthy) {
    let pick = null;
    let totalWeight = 0;

    for (const item of healthy) {
      totalWeight += item.weight;
      item.currentWeight += item.weight;
      if (!pick || item.currentWeight > pick.currentWeight) {
        pick = item;
      }
    }

    if (pick) {
      pick.currentWeight -= totalWeight;
    }

    return pick;
  }

  pickIpHash(healthy, selectionKey) {
    const hash = crypto
      .createHash("sha1")
      .update(selectionKey || "default")
      .digest("hex");
    const index = parseInt(hash.slice(0, 8), 16) % healthy.length;
    return healthy[index];
  }

  hasHealthy(excludedUrls = []) {
    return this.items.some((item) => item.healthy && !excludedUrls.includes(item.url));
  }

  nextHealthy(selectionKey = "", excludedUrls = []) {
    const excluded = new Set(excludedUrls);
    const healthy = this.items.filter(
      (item) => item.healthy && !excluded.has(item.url),
    );
    if (!healthy.length) {
      return null;
    }

    if (this.strategy === "weighted-round-robin") {
      return this.pickWeightedRoundRobin(healthy);
    }

    if (this.strategy === "random") {
      return this.pickRandom(healthy);
    }

    if (this.strategy === "least-connections") {
      return this.pickLeastConnections(healthy);
    }

    if (this.strategy === "ip-hash") {
      return this.pickIpHash(healthy, selectionKey);
    }

    return this.pickRoundRobin(healthy);
  }
}

module.exports = {
  UpstreamPool,
};
