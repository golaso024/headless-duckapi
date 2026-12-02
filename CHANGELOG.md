# Changelog

## v1.4.0

### Highlights & Credits
Many hardening ideas and fixes in this release were inspired by or ported from community forks — thank you to:
- **[@BenjiThatFoxGuy](https://github.com/BenjiThatFoxGuy)** — HTTP JPEG double-conversion bug discovery/test, lazy SSE headers with real HTTP `429` + `Retry-After`, fail-fast on `429`, SQLite API token store idea, and CI test gating.
- **[@if1y](https://github.com/if1y)** — `STRICT_MODELS=1`, filtering `free: false` models from `/v1/models`, live model fallback alignment (`claude-haiku-5-5`), and client `reasoning_effort` clamping.
- **[@francyfox](https://github.com/francyfox)** — `pollLoop` `api` scope fix, `/help` HTML placeholder escaping, handler load ordering, and graceful shutdown chat draining.

### Protocol Engine (`bot/lib/duckai.js` & `serverless/tgcloud/lib/duckai.js`)
- Synced `serverless/tgcloud/lib/duckai.js` byte-for-byte with `bot/lib/duckai.js` (including `inflightToken` single-flight).
- Added `inflightFeMeta` single-flight, `res.ok` validation in `getFeMeta()`, preserved original L2 `ts`, and keyed L1 caches per `fetchFn`.
- Fixed multi-byte UTF-8 corruption across SSE chunk boundaries via stateful `createChunkDecoder()` and trailing-line flushing.
- Throw explicit errors for JSON error payloads inside `200 OK` SSE streams; fast-rethrow `AbortError` without resetting tokens or retrying.
- Fail fast on HTTP `429` with parsed `Retry-After` (`err.retryAfter`, override via `DUCKAI_RETRY_429=1`); keep `418` token refresh retries.
- Hardened `buildBrowserMock()`: `TextEncoder`/`TextDecoder` constructors, real SHA-256 in `crypto.subtle.digest`, attribute-aware `parseFragment()`, `textContent` getter/setter, deep `cloneNode`, `!function(){return this}()` support, cached RSA-2048 JWK, and optional `logger`.

### OpenAI-Compatible API (`api.js` & `api-store.js`)
- Fixed HTTP JPEG double conversion to PNG (`mime = 'image/png'`).
- Fixed streaming `image: true` responses and `stream_options.include_usage` (`{ result: out }` destructuring and canonical `usage` chunk).
- Fixed SSE client disconnect abort detection using `res.on('close')` (`!res.writableEnded`).
- Held back SSE `200` headers until first delta so pre-stream failures return real HTTP `429` (`retry-after` + `retry_after`), `400`, or `502`.
- Added optional `api-store.js` persisting tokens in a dedicated `DATA_DIR/duck-api.db` (never touching bot `duck.db`), enabled when `DATA_DIR` or `PERSIST_TOKENS=1` is set (mounted in `docker-compose.yml`).
- Filtered `free: false` models from `/v1/models` and `node api.js models`; updated `FALLBACK_MODELS` (`claude-haiku-5-5`, accurate `efforts`).
- Added `STRICT_MODELS=1`, simplified `resolveEffort()` clamping along `model.efforts`, temporary restricted-model deprioritization, `GET /v1/models/:id`, `x-api-key` auth, fractional token-bucket refill, `data:` image size cap, and SSRF guard on external `image_url`.

### Bot, CI & Tests
- Fixed `pollLoop(api)` scope bug and added 25s graceful chat-drain on `SIGINT`/`SIGTERM` in `app.js`.
- Escaped `<описание>`, `<вопрос>`, `<имя|auto>` in Telegram `/help` HTML and added `retryAfter` hint in `friendlyError()`.
- Added CI `test` job in `.github/workflows/docker-publish.yml` gating Docker image builds.
- Added `test/image.test.mjs`, `test/store.test.mjs`, `test/duckai.test.mjs`, and expanded `test/api.test.mjs` & `test/http.test.mjs`.
