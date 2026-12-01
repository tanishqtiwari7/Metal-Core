const http = require("node:http");
const { createMetal } = require("../src/metal");

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function stopServer(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
}

const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

// Raw client: no redirect following and no decompression, so tests see wire bytes.
function request(base, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = http.request(
      { host: url.hostname, port: url.port, path, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            text: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

// Starts real upstream servers and a real proxy in front of them.
// Redis points at a closed port unless a test passes redisUrl, so the L1 cache is used.
async function startStack(t, handlers, options = {}) {
  const upstreams = await Promise.all([].concat(handlers).map(listen));
  const metal = createMetal({
    ...options,
    upstreams: upstreams.map(urlOf),
    health: { intervalMs: 60000, path: "/__health", ...options.health },
    cache: {
      redisUrl: "redis://127.0.0.1:1",
      redisInitialConnectTimeoutMs: 20,
      l1TtlMs: 60000,
      ...options.cache,
    },
  });
  const server = await metal.listen(0);
  t.after(async () => {
    server.closeAllConnections();
    await metal.close();
    await Promise.all(upstreams.map(stopServer));
  });
  return { base: urlOf(server), metal, upstreams };
}

// Health probes are answered here so they never count as application requests.
function app(handler) {
  return (req, res) => {
    if (req.url === "/__health") {
      res.end("ok");
      return;
    }
    handler(req, res);
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

module.exports = { app, listen, request, settle, startStack, stopServer, urlOf };
