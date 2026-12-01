const test = require("node:test");
const assert = require("node:assert/strict");
const { app, request, settle, startStack } = require("./helpers");

function counter(headers = {}) {
  let hits = 0;
  return app((req, res) => {
    hits += 1;
    res.writeHead(200, headers);
    res.end(`${hits}:${req.headers.authorization || req.headers.cookie || ""}`);
  });
}

async function twice(base, path, first = {}, second = first) {
  const a = await request(base, path, { headers: first });
  await settle();
  const b = await request(base, path, { headers: second });
  return [a, b];
}

test("a plain response is cached and served with its headers", async (t) => {
  const { base } = await startStack(t, counter({ "content-type": "text/plain", etag: '"v1"' }));
  const [a, b] = await twice(base, "/public");
  assert.equal(a.headers["x-cache"], "MISS");
  assert.equal(b.headers["x-cache"], "HIT");
  assert.equal(b.text, a.text);
  assert.equal(b.headers.etag, '"v1"');
});

for (const header of ["authorization", "cookie"]) {
  test(`requests with ${header} never share a cached response`, async (t) => {
    const { base } = await startStack(t, counter());
    const [, bob] = await twice(base, "/me", { [header]: "alice" }, { [header]: "bob" });
    assert.equal(bob.text, "2:bob");
    assert.notEqual(bob.headers["x-cache"], "HIT");
  });
}

for (const [name, headers] of [
  ["private", { "cache-control": "private" }],
  ["no-store", { "cache-control": "no-store" }],
  ["no-cache", { "cache-control": "no-cache" }],
  ["max-age=0", { "cache-control": "max-age=0" }],
  ["s-maxage=0", { "cache-control": "max-age=60, s-maxage=0" }],
  ["Set-Cookie", { "set-cookie": "sid=abc" }],
  ["Vary", { vary: "x-tenant" }],
  ["an expired Expires date", { expires: "Thu, 01 Jan 1970 00:00:00 GMT" }],
  ["Content-Encoding", { "content-encoding": "br" }],
]) {
  test(`a response with ${name} is not cached`, async (t) => {
    const { base } = await startStack(t, counter(headers));
    const [, second] = await twice(base, "/x");
    assert.equal(second.text, "2:");
  });
}

test("different Host headers get different cache entries", async (t) => {
  const { base } = await startStack(t, counter());
  const [, other] = await twice(base, "/h", { host: "a.example" }, { host: "b.example" });
  assert.equal(other.text, "2:");
});

test("a successful unsafe request invalidates the cached URL", async (t) => {
  const { base } = await startStack(t, counter());
  await request(base, "/item");
  await settle();
  await request(base, "/item", { method: "PUT", body: "new" });
  await settle();
  assert.equal((await request(base, "/item")).text, "3:");
});

test("methods other than GET and HEAD are never cached, even if configured", async (t) => {
  const { base } = await startStack(t, counter(), { cache: { methods: ["GET", "POST"] } });
  await request(base, "/p", { method: "POST", body: "a" });
  await settle();
  assert.equal((await request(base, "/p", { method: "POST", body: "b" })).text, "2:");
});

test("objects over the size limit are streamed in full and not cached", async (t) => {
  let hits = 0;
  const { base } = await startStack(
    t,
    app((_req, res) => {
      hits += 1;
      res.end(Buffer.alloc(5000, "a"));
    }),
    { cache: { maxObjectBytes: 1000 } },
  );
  const [a, b] = await twice(base, "/big");
  assert.equal(a.body.length, 5000);
  assert.equal(b.body.length, 5000);
  assert.equal(hits, 2);
});

test("a truncated upstream response is not cached", async (t) => {
  let hits = 0;
  const { base } = await startStack(
    t,
    app((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-length": "100" });
      res.write("partial");
      setTimeout(() => res.destroy(), 10);
    }),
  );
  await assert.rejects(request(base, "/cut"));
  await settle();
  await assert.rejects(request(base, "/cut"));
  assert.equal(hits, 2);
});

test("stale content is served on upstream 5xx, but not past must-revalidate", async (t) => {
  let fail = false;
  const handler = app((req, res) => {
    res.writeHead(fail ? 503 : 200, {
      "cache-control": req.url === "/strict" ? "max-age=1, must-revalidate" : "max-age=1",
    });
    res.end(fail ? "down" : "good");
  });
  const { base } = await startStack(t, handler);
  await request(base, "/loose");
  await request(base, "/strict");
  fail = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const loose = await request(base, "/loose");
  assert.equal(loose.headers["x-cache"], "STALE");
  assert.equal(loose.text, "good");
  assert.equal((await request(base, "/strict")).status, 503);
});
