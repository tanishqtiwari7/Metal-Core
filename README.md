# Metal Docs

The utility-first toolkit for backend load balancing and caching.

Write server traffic and cache logic faster with clean wrapper functions.

Metal is an application-layer traffic framework. It is not a replacement for full edge infrastructure (CDN/WAF/L7 gateways), but it is ideal for service-level routing, cache control, and request policies.

## Features

- Minimal setup API (`upstreams`, `balance`, `cache`, `start`)
- One-line startup (`start(port)`)
- Multiple balancing strategies: `round-robin`, `weighted-round-robin`, `least-connections`, `random`, `ip-hash`
- Retry-based failover for upstream errors
- Weighted upstream routing
- Redis-backed GET caching with TTL
- L1 memory cache in front of Redis
- Stale-if-error cache fallback
- Degraded startup mode when Redis is unreachable
- Cache bypass support
- Cache purge endpoint for operations
- Sticky session routing
- Advanced rate limiting middleware
- WAF security middleware
- Health checks and runtime metrics endpoints

## Installation

```bash
npm install metal-lb-cache
```

Run locally without global install:

```bash
npx metal-lb-cache
```

## Environment Variables

Users do not need to set every env variable.

How it works:

- Almost everything has defaults in code.
- Only one variable is effectively required: `UPSTREAMS`.
- Everything else is optional and should be set only when overriding defaults.

### Minimum Required Env

```env
UPSTREAMS=http://127.0.0.1:3001,http://127.0.0.1:3002
```

Run:

```bash
metal-lb-cache
```

### Common Overrides

```env
PORT=8080
LB_STRATEGY=least-connections
CACHE_TTL_SECONDS=60
WAF_ENABLED=true
RATE_LIMIT_ENABLED=true
```

Use [.env.example](.env.example) as the full reference for all available settings.

## Quick Start

```javascript
const { upstreams, start } = require("metal-lb-cache");

upstreams(["http://127.0.0.1:3001", "http://127.0.0.1:3002"]);
start(8080);
```

## Usage Guide

### 1. Start Server

```javascript
const { upstreams, start } = require("metal-lb-cache");

upstreams(["http://127.0.0.1:3001", "http://127.0.0.1:3002"]);
start(8080);
```

### 2. Configure Upstreams

```javascript
const { upstreams } = require("metal-lb-cache");

upstreams([
  "http://127.0.0.1:3001",
  "http://127.0.0.1:3002",
  "http://127.0.0.1:3003",
]);
```

Weighted upstreams using env:

```bash
set UPSTREAMS=http://127.0.0.1:3001|3,http://127.0.0.1:3002|1
```

### 3. Load Balancing

```javascript
const { balance, retry } = require("metal-lb-cache");

balance("least-connections");

retry({
  attempts: 2,
  retryOn5xx: true,
});
```

### 4. Caching

```javascript
const { cache } = require("metal-lb-cache");

cache({
  enabled: true,
  redisUrl: "redis://127.0.0.1:6379",
  redisInitialConnectTimeoutMs: 1200,
  redisErrorLogIntervalMs: 5000,
  keyPrefix: "metal",
  ttlSeconds: 45,
  staleIfErrorSeconds: 120,
  maxObjectBytes: 2 * 1024 * 1024,
  bypassHeader: "x-cache-bypass",
  methods: ["GET", "HEAD"],
  statuses: [200, 203],
  l1Enabled: true,
  l1TtlMs: 800,
  l1MaxEntries: 2000,
});
```

When Redis is down, Metal now starts in degraded mode (serving uncached/proxy traffic) and reconnects in the background.

### 5. Rate Limiting

```javascript
const { rateLimit } = require("metal-lb-cache");

rateLimit({
  enabled: true,
  windowMs: 60000,
  maxRequests: 120,
  burst: 30,
  keyHeader: "x-api-key",
  blockDurationMs: 120000,
  skipPaths: ["/lb/health", "/lb/stats"],
});
```

### 6. WAF

```javascript
const { waf } = require("metal-lb-cache");

waf({
  enabled: true,
  mode: "block",
  maxUrlLength: 2048,
  blockedUserAgents: ["sqlmap", "nikto"],
  blockedIps: ["203.0.113.10"],
  customPatterns: ["\\bselect\\b.+\\bfrom\\b", "<script"],
});
```

### 7. Sticky Sessions

```javascript
const { sticky } = require("metal-lb-cache");

sticky({
  enabled: true,
  header: "x-session-id",
  cookieName: "sid",
});
```

### 8. Health Checks

```javascript
const { health } = require("metal-lb-cache");

health({
  path: "/health",
  intervalMs: 8000,
  timeoutMs: 2000,
});
```

### 9. Full Setup Example

```javascript
const {
  upstreams,
  balance,
  retry,
  cache,
  rateLimit,
  waf,
  sticky,
  health,
  start,
} = require("metal-lb-cache");

upstreams(["http://127.0.0.1:3001", "http://127.0.0.1:3002"]);
balance("least-connections");

retry({ attempts: 2, retryOn5xx: true });

cache({
  enabled: true,
  redisUrl: "redis://127.0.0.1:6379",
  ttlSeconds: 30,
  staleIfErrorSeconds: 120,
  keyPrefix: "api-v1",
  l1Enabled: true,
  l1TtlMs: 800,
});

rateLimit({
  enabled: true,
  windowMs: 60000,
  maxRequests: 200,
  burst: 50,
  keyHeader: "x-api-key",
});

waf({
  enabled: true,
  mode: "block",
  blockedUserAgents: ["sqlmap"],
});

sticky({ enabled: true, header: "x-user-id" });

health({ path: "/health", intervalMs: 5000, timeoutMs: 1500 });

start(8080);
```

## Advanced API

### createMetal

```javascript
const { createMetal } = require("metal-lb-cache");

const metal = createMetal({
  port: 9000,
  upstreams: ["http://127.0.0.1:3001", "http://127.0.0.1:3002"],
  strategy: "ip-hash",
  cache: {
    enabled: true,
    redisUrl: "redis://127.0.0.1:6379",
  },
});

await metal.listen();
```

### startMetal

```javascript
const { startMetal } = require("metal-lb-cache");

await startMetal({
  port: 8080,
  upstreams: ["http://127.0.0.1:3001", "http://127.0.0.1:3002"],
  strategy: "round-robin",
  cache: { enabled: true, redisUrl: "redis://127.0.0.1:6379" },
});
```

## Runtime Endpoints

### Health

```bash
curl -s http://127.0.0.1:8080/lb/health
```

### Stats

```bash
curl -s http://127.0.0.1:8080/lb/stats
```

### Purge Cache By URL

```bash
curl -X POST "http://127.0.0.1:8080/lb/cache/purge?url=/api/products&method=GET"
```

### Purge Cache By Prefix

```bash
curl -X POST "http://127.0.0.1:8080/lb/cache/purge?prefix=api"
```

Rate limit response headers:

- `x-ratelimit-limit`
- `x-ratelimit-remaining`

Cache response headers:

- `x-cache: HIT | MISS | STALE`

## CLI Usage

```bash
npm i -g metal-lb-cache
```

Primary executable command is `metal-lb-cache`.

Compatibility alias `metal-lb` is also available.

```bash
set UPSTREAMS=http://127.0.0.1:3001,http://127.0.0.1:3002
set REDIS_URL=redis://127.0.0.1:6379
metal-lb-cache
```

## Recommended Production Use

- Use Metal for application-layer traffic policies.
- Keep a dedicated edge layer for TLS termination, DDoS controls, and global traffic.
- Run Redis with persistence and monitoring.
- Use unique cache key prefixes per environment.
- Start WAF in `log` mode, then switch to `block` once false positives are tuned.

## About The `server` Folder

- End users of the npm package do not need the `server` folder.
- Published package contents are limited to `bin`, `src`, `scripts`, `README.md`, and `.env.example`.
- The `server` folder is a separate legacy/local example app and is not required for normal package usage.
