const { createClient } = require("redis");
const logger = require("../utils/logger");

class RedisStore {
  constructor({
    url,
    keyPrefix,
    enabled,
    initialConnectTimeoutMs = 1200,
    errorLogIntervalMs = 5000,
    l1Enabled = true,
    l1TtlMs = 1000,
    l1MaxEntries = 2000,
    l1MaxBytes = 64 * 1024 * 1024,
  }) {
    this.enabled = enabled;
    this.keyPrefix = keyPrefix;
    this.client = enabled ? createClient({ url }) : null;
    this.ready = false;
    this.initialConnectTimeoutMs = Number(initialConnectTimeoutMs);
    this.errorLogIntervalMs = Number(errorLogIntervalMs);
    this.lastErrorLogAt = 0;
    this.listenersRegistered = false;
    this.connectingPromise = null;
    this.l1Enabled = Boolean(l1Enabled);
    this.l1TtlMs = Number(l1TtlMs);
    this.l1MaxEntries = Number(l1MaxEntries);
    this.l1 = new Map();
    this.l1MaxBytes = Number(l1MaxBytes);
    this.l1Bytes = 0;
  }

  registerListenersOnce() {
    if (!this.client || this.listenersRegistered) {
      return;
    }

    this.client.on("ready", () => {
      this.ready = true;
      logger.info("redis_ready");
    });

    this.client.on("error", (error) => {
      this.ready = false;
      const now = Date.now();
      if (now - this.lastErrorLogAt >= this.errorLogIntervalMs) {
        this.lastErrorLogAt = now;
        logger.warn("redis_error", { detail: error.message });
      }
    });

    this.listenersRegistered = true;
  }

  async connect() {
    if (!this.client) {
      return;
    }

    this.registerListenersOnce();

    if (!this.connectingPromise) {
      this.connectingPromise = this.client.connect().catch((error) => {
        this.ready = false;
        logger.warn("redis_connect_failed", { detail: error.message });
      });
    }

    let timer;
    try {
      await Promise.race([
        this.connectingPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, this.initialConnectTimeoutMs);
        }),
      ]);
      if (!this.ready) {
        logger.warn("redis_startup_degraded", {
          detail: `Redis not ready after ${this.initialConnectTimeoutMs}ms; continuing in degraded mode`,
        });
      }
    } catch {
      // Best effort only. Service keeps running in degraded mode.
    } finally {
      clearTimeout(timer);
    }
  }

  disconnect() {
    if (this.client?.isOpen) {
      this.client.destroy();
    }
    this.ready = false;
    this.connectingPromise = null;
    this.l1.clear();
    this.l1Bytes = 0;
  }

  dropL1(key) {
    const item = this.l1.get(key);
    if (!item) {
      return false;
    }
    this.l1Bytes -= item.bytes;
    return this.l1.delete(key);
  }

  isReady() {
    return Boolean(this.client && this.ready);
  }

  makeKey(key) {
    return `${this.keyPrefix}:${key}`;
  }

  setL1(key, value) {
    if (!this.l1Enabled) {
      return;
    }

    this.dropL1(key);
    const bytes = value?.body?.length || 0;
    if (bytes > this.l1MaxBytes) {
      return;
    }
    while (
      this.l1.size &&
      (this.l1.size >= this.l1MaxEntries || this.l1Bytes + bytes > this.l1MaxBytes)
    ) {
      this.dropL1(this.l1.keys().next().value);
    }

    this.l1Bytes += bytes;
    this.l1.set(key, {
      expiresAt: Date.now() + this.l1TtlMs,
      value,
      bytes,
    });
  }

  getL1(key) {
    if (!this.l1Enabled) {
      return null;
    }

    const item = this.l1.get(key);
    if (!item) {
      return null;
    }
    if (Date.now() > item.expiresAt) {
      this.dropL1(key);
      return null;
    }
    return item.value;
  }

  async get(key) {
    const l1Cached = this.getL1(key);
    if (l1Cached) {
      return l1Cached;
    }

    if (!this.client || !this.ready) {
      return null;
    }
    const raw = await this.client.get(this.makeKey(key));
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed) {
      this.setL1(key, parsed);
    }
    return parsed;
  }

  async set(key, value, ttlSeconds) {
    this.setL1(key, value);

    if (!this.client || !this.ready) {
      return;
    }
    await this.client.set(this.makeKey(key), JSON.stringify(value), {
      EX: ttlSeconds,
    });
  }

  async delete(key) {
    this.dropL1(key);

    if (!this.client || !this.ready) {
      return 0;
    }
    return this.client.del(this.makeKey(key));
  }

  async deleteByPrefix(rawPrefix) {
    let local = 0;
    for (const key of [...this.l1.keys()]) {
      if (key.startsWith(rawPrefix) && this.dropL1(key)) {
        local += 1;
      }
    }

    if (!this.client || !this.ready) {
      return local;
    }

    // Escape glob characters so the prefix is matched literally.
    const match = `${this.makeKey(rawPrefix).replace(/[*?[\]\\]/g, "\\$&")}*`;
    let cursor = "0";
    let total = 0;

    do {
      const result = await this.client.scan(cursor, { MATCH: match, COUNT: 100 });
      cursor = String(result.cursor);
      if (result.keys.length) {
        total += await this.client.del(result.keys);
      }
    } while (cursor !== "0");

    return total;
  }

  async increment(key, ttlMs) {
    if (!this.client || !this.ready) {
      return null;
    }

    const fullKey = this.makeKey(key);
    // One transaction, so a counter can never be left without an expiry.
    const [count] = await this.client.multi().incr(fullKey).pExpire(fullKey, ttlMs).exec();
    return Number(count);
  }

  async exists(key) {
    if (!this.client || !this.ready) {
      return false;
    }
    return (await this.client.exists(this.makeKey(key))) === 1;
  }

  async setString(key, value, ttlMs) {
    if (!this.client || !this.ready) {
      return;
    }
    await this.client.set(this.makeKey(key), value, {
      PX: ttlMs,
    });
  }
}

module.exports = {
  RedisStore,
};
