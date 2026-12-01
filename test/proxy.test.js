const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { createMetal } = require("../src/metal");
const { app, listen, request, startStack, stopServer } = require("./helpers");

const failing = (log) =>
  app((req, res) => {
    log.push(req.method);
    res.writeHead(500);
    res.end("boom");
  });

for (const method of ["POST", "PATCH"]) {
  test(`${method} is sent to an upstream exactly once`, async (t) => {
    const log = [];
    const { base } = await startStack(t, [failing(log), failing(log)]);
    const res = await request(base, "/pay", { method, body: "x" });
    assert.equal(res.status, 500);
    assert.equal(log.length, 1);
  });
}

test("idempotent requests fail over to another upstream", async (t) => {
  const log = [];
  const { base } = await startStack(t, [failing(log), failing(log)]);
  await request(base, "/read");
  assert.equal(log.length, 2);
});

test("retry attempts can be set to zero", async (t) => {
  const log = [];
  const { base } = await startStack(t, [failing(log), failing(log)], { retry: { attempts: 0 } });
  await request(base, "/read");
  assert.equal(log.length, 1);
});

test("compressed responses arrive compressed and labelled correctly", async (t) => {
  const payload = zlib.gzipSync("hello".repeat(100));
  const { base } = await startStack(
    t,
    app((_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip", "content-length": payload.length });
      res.end(payload);
    }),
  );
  const res = await request(base, "/gz", { headers: { "accept-encoding": "gzip" } });
  assert.equal(res.headers["content-encoding"], "gzip");
  assert.deepEqual(res.body, payload);
});

test("redirects are passed to the client, not followed", async (t) => {
  const { base } = await startStack(
    t,
    app((_req, res) => {
      res.writeHead(302, { location: "/elsewhere", "set-cookie": ["a=1", "b=2"] });
      res.end();
    }),
  );
  const res = await request(base, "/login");
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/elsewhere");
  assert.deepEqual(res.headers["set-cookie"], ["a=1", "b=2"]);
});

test("request bodies and forwarding headers reach the upstream unchanged", async (t) => {
  const { base } = await startStack(
    t,
    app((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () =>
        res.end(JSON.stringify({ headers: req.headers, body: Buffer.concat(chunks).toString("base64") })),
      );
    }),
  );
  const body = zlib.gzipSync("data");
  const res = await request(base, "/up", {
    method: "POST",
    body,
    headers: {
      "content-encoding": "gzip",
      "content-length": body.length,
      connection: "keep-alive, x-secret",
      "x-secret": "hop",
      "x-forwarded-for": "6.6.6.6",
      host: "shop.example",
    },
  });
  const seen = JSON.parse(res.text);
  assert.equal(seen.body, body.toString("base64"));
  assert.equal(seen.headers["x-secret"], undefined);
  assert.equal(seen.headers["x-forwarded-for"], "127.0.0.1");
  assert.equal(seen.headers["x-forwarded-host"], "shop.example");
});

test("oversized request bodies are rejected before reaching an upstream", async (t) => {
  const log = [];
  const { base } = await startStack(t, failing(log), { maxBodyBytes: 10 });
  const res = await request(base, "/up", { method: "POST", body: "x".repeat(100) });
  assert.equal(res.status, 413);
  assert.equal(log.length, 0);
});

test("a slow upstream gives 504", async (t) => {
  const { base } = await startStack(t, app(() => {}), { requestTimeoutMs: 50 });
  assert.equal((await request(base, "/slow")).status, 504);
});

test("upstream addresses are not exposed by default", async (t) => {
  const { base } = await startStack(t, app((_req, res) => res.end("ok")));
  const res = await request(base, "/");
  assert.equal(res.headers["x-lb-target"], undefined);
  const health = await request(base, "/lb/health");
  assert.equal(health.status, 200);
  assert.doesNotMatch(health.text, /127\.0\.0\.1/);
});

test("admin endpoints are disabled without a token", async (t) => {
  const { base } = await startStack(t, app((_req, res) => res.end("ok")));
  assert.equal((await request(base, "/lb/stats")).status, 403);
  assert.equal((await request(base, "/lb/cache/purge?url=/a", { method: "POST" })).status, 403);
});

test("admin endpoints require the right token, and purge by URL and prefix works", async (t) => {
  let hits = 0;
  const { base } = await startStack(
    t,
    app((_req, res) => res.end(String((hits += 1)))),
    { admin: { token: "s3cret" } },
  );
  const auth = { "x-admin-token": "s3cret" };
  assert.equal((await request(base, "/lb/stats", { headers: { "x-admin-token": "no" } })).status, 401);
  assert.equal((await request(base, "/lb/stats", { headers: auth })).status, 200);

  await request(base, "/api/products");
  assert.equal((await request(base, "/api/products")).text, "1");
  await request(base, "/lb/cache/purge?url=/api/products", { method: "POST", headers: auth });
  assert.equal((await request(base, "/api/products")).text, "2");
  await request(base, "/lb/cache/purge?prefix=api", { method: "POST", headers: auth });
  assert.equal((await request(base, "/api/products")).text, "3");
});

test("rotating the key header does not bypass the per-IP rate limit", async (t) => {
  const { base } = await startStack(t, app((_req, res) => res.end("ok")), {
    rateLimit: { enabled: true, maxRequests: 2, burst: 0, keyHeader: "x-api-key" },
  });
  const statuses = [];
  for (let i = 0; i < 4; i += 1) {
    statuses.push((await request(base, "/r", { headers: { "x-api-key": `k${i}` } })).status);
  }
  assert.deepEqual(statuses, [200, 200, 429, 429]);
});

test("a skip path does not exempt paths that merely share its prefix", async (t) => {
  const { base } = await startStack(t, app((_req, res) => res.end("ok")), {
    rateLimit: { enabled: true, maxRequests: 1, burst: 0, skipPaths: ["/free"] },
  });
  assert.equal((await request(base, "/free/a")).status, 200);
  assert.equal((await request(base, "/free/b")).status, 200);
  assert.equal((await request(base, "/freeloader")).status, 200);
  assert.equal((await request(base, "/freeloader")).status, 429);
});

test("the WAF matches encoded attacks and blocked IPv4 addresses", async (t) => {
  const ok = app((_req, res) => res.end("ok"));
  const patterns = await startStack(t, ok, { waf: { enabled: true } });
  assert.equal((await request(patterns.base, "/q?x=%3Cscript%3E")).status, 403);
  const ips = await startStack(t, ok, { waf: { enabled: true, blockedIps: ["127.0.0.1"] } });
  assert.equal((await request(ips.base, "/")).status, 403);
});

test("listen rejects when the port is taken", async () => {
  const busy = await listen(() => {});
  const metal = createMetal({ upstreams: ["http://127.0.0.1:1"], cache: { enabled: false } });
  // Bind the same wildcard address the proxy uses.
  const holder = require("node:net").createServer();
  await new Promise((resolve) => holder.listen(0, resolve));
  try {
    await assert.rejects(metal.listen(holder.address().port), /EADDRINUSE/);
  } finally {
    await metal.close();
    await new Promise((resolve) => holder.close(resolve));
    await stopServer(busy);
  }
});

test("an unknown balancing strategy is an error", () => {
  assert.throws(
    () => createMetal({ upstreams: ["http://127.0.0.1:1"], strategy: "fastest" }),
    /strategy/,
  );
});
