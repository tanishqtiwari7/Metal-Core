const express = require("express");

const app = express();
const port = Number(process.env.PORT || 3001);
const nodeName = process.env.NODE_NAME || `upstream-${port}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, node: nodeName });
});

app.get("/*path", (req, res) => {
  const delayMs = Number(req.query.delay || 0);
  const fail = String(req.query.fail || "0") === "1";

  const send = () => {
    if (fail) {
      return res.status(500).json({
        node: nodeName,
        error: "simulated failure",
        path: req.originalUrl,
      });
    }

    res.set("content-type", "application/json");
    return res.json({
      node: nodeName,
      path: req.originalUrl,
      ts: new Date().toISOString(),
    });
  };

  if (delayMs > 0) {
    sleep(delayMs).then(send);
    return;
  }

  res.set("content-type", "application/json");
  send();
});

app.listen(port, () => {
  console.log(`${nodeName} listening on ${port}`);
});
