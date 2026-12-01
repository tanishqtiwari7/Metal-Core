// Runs only when REDIS_TEST_URL is set (CI provides a Redis service).
const test = require("node:test");
const assert = require("node:assert/strict");
const { RedisStore } = require("../src/cache/redisStore");

const url = process.env.REDIS_TEST_URL;

test("real Redis: counters expire and purge by prefix works", { skip: !url }, async (t) => {
  const store = new RedisStore({
    url,
    keyPrefix: `t${Date.now()}`,
    enabled: true,
    initialConnectTimeoutMs: 2000,
    l1Enabled: false,
  });
  await store.connect();
  t.after(() => store.disconnect());
  assert.equal(store.isReady(), true);

  assert.equal(await store.increment("c", 5000), 1);
  assert.equal(await store.increment("c", 5000), 2);
  const ttl = await store.client.pTTL(store.makeKey("c"));
  assert.ok(ttl > 0 && ttl <= 5000);

  await store.set("/a*b GET host", { v: 1 }, 30);
  await store.set("/aXb GET host", { v: 2 }, 30);
  // The "*" must be matched literally, not as a glob.
  assert.equal(await store.deleteByPrefix("/a*b"), 1);
  assert.equal(await store.get("/a*b GET host"), null);
  assert.deepEqual(await store.get("/aXb GET host"), { v: 2 });
});
