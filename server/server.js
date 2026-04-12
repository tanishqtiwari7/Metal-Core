const express = require("express");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createClient } = require("redis");
require("dotenv").config();

const app = express();

const PORT = Number(process.env.PORT || 3000);
const ROLE = process.env.ROLE || "origin";
const NODE_NAME = process.env.NODE_NAME || `${ROLE}-${PORT}`;
const STATIC_DIR =
  process.env.STATIC_DIR || path.join(__dirname, "..", "Frontend", "dist");
const ORIGIN_BASE_URL = process.env.ORIGIN_BASE_URL || "http://origin-lb:8080";
const CACHE_TTL = Number(process.env.CACHE_TTL_SECONDS || 30);
const REDIS_URL = process.env.REDIS_URL || "redis://redis:6379";
const CACHE_PROVIDER = process.env.CACHE_PROVIDER || "memory";

let redisClient = null;
let redisReady = false;
const inMemoryCache = new Map();

function getCacheProviderStatus() {
  if (ROLE !== "edge") {
    return "n/a";
  }
  if (CACHE_PROVIDER === "redis") {
    return redisReady ? "redis-ready" : "redis-disconnected";
  }
  return "memory-ready";
}

function getMemoryCache(cacheKey) {
  const cached = inMemoryCache.get(cacheKey);
  if (!cached) {
    return null;
  }
  if (Date.now() > cached.expiresAt) {
    inMemoryCache.delete(cacheKey);
    return null;
  }
  return cached.value;
}

function setMemoryCache(cacheKey, value, ttlSeconds) {
  inMemoryCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

function normalizeStaticPath(rawPath) {
  const withoutLeading = (rawPath || "").replace(/^\/+/, "");
  const normalized = path.posix
    .normalize(`/${withoutLeading}`)
    .replace(/^\//, "");
  if (normalized.startsWith("..")) {
    return null;
  }
  return normalized;
}

async function readStaticFile(relPath) {
  const safePath = normalizeStaticPath(relPath);
  if (!safePath) {
    return null;
  }

  const filePath = path.join(STATIC_DIR, safePath);
  const resolvedRoot = path.resolve(STATIC_DIR);
  const resolvedFile = path.resolve(filePath);
  if (!resolvedFile.startsWith(resolvedRoot)) {
    return null;
  }

  try {
    const body = await fs.readFile(resolvedFile);
    const ext = path.extname(resolvedFile).toLowerCase();
    const contentTypes = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".svg": "image/svg+xml",
      ".txt": "text/plain; charset=utf-8",
    };
    return {
      body,
      contentType: contentTypes[ext] || "application/octet-stream",
    };
  } catch {
    return null;
  }
}

async function connectRedis() {
  if (ROLE !== "edge" || CACHE_PROVIDER !== "redis") {
    return;
  }

  redisClient = createClient({ url: REDIS_URL });

  redisClient.on("error", (error) => {
    redisReady = false;
    console.error("[edge] Redis error:", error.message);
  });

  redisClient.on("ready", () => {
    redisReady = true;
    console.log(`[edge] Redis connected: ${REDIS_URL}`);
  });

  await redisClient.connect();
}

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    role: ROLE,
    node: NODE_NAME,
    cache: getCacheProviderStatus(),
  });
});

app.get("/static/*path", async (req, res) => {
  const requestedPath = Array.isArray(req.params.path)
    ? req.params.path.join("/")
    : req.params.path;

  if (ROLE === "origin") {
    const file = await readStaticFile(requestedPath);
    if (!file) {
      return res
        .status(404)
        .json({ error: "Static file not found", node: NODE_NAME });
    }

    res.set("Content-Type", file.contentType);
    res.set("Cache-Control", "public, max-age=300");
    res.set("X-Origin-Node", NODE_NAME);
    return res.status(200).send(file.body);
  }

  const safePath = normalizeStaticPath(requestedPath);
  if (!safePath) {
    return res.status(400).json({ error: "Invalid path" });
  }

  const cacheKey = `cdn:${safePath}`;

  try {
    if (CACHE_PROVIDER === "redis" && redisClient && redisReady) {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        res.set("Content-Type", parsed.contentType);
        res.set("X-Cache", "HIT");
        res.set("X-Edge-Node", NODE_NAME);
        res.set("X-Cache-Provider", "redis");
        return res.status(200).send(Buffer.from(parsed.body, "base64"));
      }
    }

    if (CACHE_PROVIDER === "memory") {
      const cached = getMemoryCache(cacheKey);
      if (cached) {
        res.set("Content-Type", cached.contentType);
        res.set("X-Cache", "HIT");
        res.set("X-Edge-Node", NODE_NAME);
        res.set("X-Cache-Provider", "memory");
        return res.status(200).send(Buffer.from(cached.body, "base64"));
      }
    }
  } catch (error) {
    console.error("[edge] Cache read failed:", error.message);
  }

  try {
    const originResponse = await fetch(`${ORIGIN_BASE_URL}/static/${safePath}`);
    if (!originResponse.ok) {
      return res
        .status(originResponse.status)
        .json({ error: "Origin fetch failed" });
    }

    const contentType =
      originResponse.headers.get("content-type") || "application/octet-stream";
    const upstreamNode =
      originResponse.headers.get("x-origin-node") || "unknown";
    const body = Buffer.from(await originResponse.arrayBuffer());

    try {
      if (CACHE_PROVIDER === "redis" && redisClient && redisReady) {
        await redisClient.set(
          cacheKey,
          JSON.stringify({
            body: body.toString("base64"),
            contentType,
          }),
          { EX: CACHE_TTL },
        );
      }

      if (CACHE_PROVIDER === "memory") {
        setMemoryCache(
          cacheKey,
          {
            body: body.toString("base64"),
            contentType,
          },
          CACHE_TTL,
        );
      }
    } catch (error) {
      console.error("[edge] Cache write failed:", error.message);
    }

    res.set("Content-Type", contentType);
    res.set("X-Cache", "MISS");
    res.set("X-Edge-Node", NODE_NAME);
    res.set("X-Origin-Node", upstreamNode);
    res.set("X-Cache-Provider", CACHE_PROVIDER);
    return res.status(200).send(body);
  } catch (error) {
    return res.status(502).json({
      error: "Unable to reach origin",
      detail: error.message,
    });
  }
});

app.get("/", (_req, res) => {
  res.json({
    message: "CDN simulator",
    role: ROLE,
    node: NODE_NAME,
    routes: ["GET /health", "GET /static/<path>"],
  });
});

connectRedis()
  .catch((error) => {
    console.error("Redis startup error:", error.message);
  })
  .finally(() => {
    app.listen(PORT, () => {
      console.log(`CDN node started on port ${PORT} as ${ROLE} (${NODE_NAME})`);
    });
  });
