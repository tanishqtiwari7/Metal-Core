const logger = require("../utils/logger");

function createHealthChecker({ pool, healthPath, intervalMs, timeoutMs }) {
  let timer = null;

  async function checkOne(item) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(`${item.url}${healthPath}`, {
        method: "GET",
        signal: controller.signal,
      });
      const healthy = response.ok;
      await response.body?.cancel();
      pool.mark(
        item.url,
        healthy,
        healthy ? null : `status:${response.status}`,
      );
    } catch (error) {
      pool.mark(item.url, false, error.message);
      logger.warn("upstream_health_failed", {
        upstream: item.url,
        detail: error.message,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  async function runChecks() {
    const jobs = pool.all().map((item) => checkOne(item));
    await Promise.all(jobs);
  }

  return {
    start() {
      runChecks().catch((error) =>
        logger.error("health_check_boot_failed", { detail: error.message }),
      );
      timer = setInterval(() => {
        runChecks().catch((error) =>
          logger.error("health_check_cycle_failed", { detail: error.message }),
        );
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
      }
    },
  };
}

module.exports = {
  createHealthChecker,
};
