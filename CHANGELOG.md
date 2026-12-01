# Changelog

## 2.0.0

Security and correctness release. **1.0.0 should not be used.**

### Security

- The cache could serve one user's response to another: the key ignored `Host` and credentials, and response `Cache-Control`, `Set-Cookie` and `Vary` were not honoured.
- Cache purge was open to anyone when no admin token was set. Admin endpoints are now disabled without one, and token comparison is constant-time.
- `/lb/health`, `/lb/stats` and the `x-lb-target` header exposed upstream addresses.
- Rotating the rate-limit key header gave a fresh budget each time.
- URL-encoded attacks passed the WAF, and blocked IPv4 addresses did not match on dual-stack sockets.

### Fixed

- Non-idempotent requests such as `POST` could be sent twice.
- Compressed responses kept `Content-Encoding` after being decompressed.
- Redirects were followed by the proxy instead of reaching the client.
- Responses were buffered whole in memory; they are now streamed.
- A failed cache write could try to answer an already answered request.
- Cached hits lost all headers except `Content-Type`.
- Purge by prefix could never match, because keys were hashed.
- Explicit `0` settings (such as `retry.attempts`) were replaced by defaults.
- `listen()` resolved even when the port was in use, and `close()` left Redis connected.
- Rate-limit counters could be left without an expiry, in-memory counters grew without bound, and Redis errors surfaced as `500`.
- `hitRate` counted bypassed requests.
- An unknown balancing strategy silently became round-robin.

### Breaking changes

- `/lb/stats` and `/lb/cache/purge` require an admin token.
- `/lb/health` returns counts, not the upstream list, without the token.
- `x-lb-target` is off by default.
- Requests with cookies or other credentials are no longer cached.
- `x-cache` can be `BYPASS`; `x-cache-provider` is `redis` or `memory`.
- Node.js 20 or newer is required.
