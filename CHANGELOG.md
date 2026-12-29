# Changelog

## DuckWatch v0.17 (2026-12-29) — Chromium Transports (Lazy WebView & Standalone Cronet 143)

- **Root cause fixed (`HTTP 418 ERR_BN_LIMIT`):** `duck.ai` began rejecting `OkHttp 3.14.9`'s legacy TLS/HTTP/2 fingerprint on `POST /duckchat/v1/chat` even with a bit-exact solved QuickJS token (`MATCH_ALL` vs Node.js V8).
- **Two APK flavors in the same release (the disk-vs-RAM paradox):**
  - **`DuckWatch.apk` (`~1.18 MiB`, ~25–60 MB RAM):** adds `WebViewTransport.java` — a lazy `1×1` hidden system `WebView` on an empty `https://duck.ai/` shell (initializes only on first `MIC: LOCAL` tap; **0 MB RAM** in `MIC: SERVER` mode) with automatic fallback to `OkHttp`.
  - **`DuckWatch-cronet.apk` (`~7.25 MiB`, ~5–15 MB RAM):** adds `CronetTransport.java` bundling standalone Chromium 143 (`org.chromium.net:cronet-embedded:143.7445.0`, `arm64-v8a` + `armeabi-v7a`, **no WebView, no Play Services**) via SHA-256-pinned `scripts/setup-cronet.sh` + `scripts/build_duckwatch_cronet.sh`.
- **Crypto & hygiene:** generates a fresh RSA-2048 JWK (`KeyPairGenerator`) and `SecureRandom` UUID/hex request IDs per session (optional backward-compatible overrides in `core/duckai.js`: `durableJwk`, `msgId`, `convId`, `journeyId`, `respId`, `uaOverride`), sends raw UTF-8 `application/json` (no `; charset=utf-8` on OkHttp fallback), splits `ERR_BN_LIMIT [code]` / `ERR_RATE_LIMIT` / `ERR_CHALLENGE` in `formatError()`, and clears cached `duckai_token`/`duckai_fe_meta`/cooldown on `CLEAR`.

## DuckWatch v0.16 (2026-12-29) — Opt-in Signed OTA Core Updates

- **Signed OTA updater (`CoreUpdater.java`):** update `core/duckai.js` without reinstalling `DuckWatch.apk`. Downloads `duckai.js`, `duckai.js.sig`, and `core-meta.json` from the rolling `duckai-core` GitHub Release over HTTPS, checks size bounds, verifies `SHA-256` and `SHA256withRSA` against the **APK's own signing certificate**, runs a QuickJS `nativeLoadModule` smoke-test (8 MB stack, mutex-guarded against concurrent loads), and atomically swaps `files/duckai.js`.
- **Off by default (opt-in):** `core_auto_update` defaults to `false`. Settings (`⚙`) adds the `duckai.js Core (OTA)` section with active core status/SHA-8, `OFF / ON (24h)` toggle, manual `Check for core update` button, update confirmation dialog, and `Rollback to bundled` button. Automatic rollback also triggers if an OTA override fails to load or after installing a newer APK `versionCode`.
- **Zero-new-secret CI workflow (`.github/workflows/duckai-core.yml`):** reuses `DUCKWATCH_KEYSTORE_B64` to sign `core/duckai.js` and publish `duckai.js`, `duckai.js.sig`, and `core-meta.json` (`apk_min_version: 16`) to the rolling `duckai-core` release (`--latest=false`, concurrency-serialized).

## v1.5.0 (2026-12-29) — Monorepo Layout & `core/duckai.js` v3 Hardening

### Repository Structure (breaking for existing `git pull` / `systemd` paths)
- `core/`: shared single-source protocol core & media codecs (`duckai.js`, `proxyfetch.js`, `imgconv.js`, `jpegdec.js`, `pakodef.js`).
- `server/`: entrypoints (`api.js`, `app.js`, `cli.js`, `api-store.js`, `env.js`), `bot/`, and `platform/sdk/`.
- `deploy/`: `Dockerfile`, `docker-compose.yml`, `systemd/duckai.service`, `examples/Caddyfile`.
- `duckwatch/`: clean Wear OS / Android client (`v0.15`, no experimental assets), staging `../core/duckai.js`.
- Migration: use `node server/api.js`, `node server/app.js`, `node server/cli.js`, and `docker compose -f deploy/docker-compose.yml`. Pre-built `ghcr.io` images keep working after pull.

### Protocol Core (`core/duckai.js`)
- **418/429 hardening:** `getFeMeta()` no longer swallows `429`/`451`/`418` into stale cache; `418 ERR_BN_LIMIT` / `ERR_RATE_LIMIT` / long `Retry-After` fail fast without wiping `fe_meta`; `ERR_CHALLENGE` refreshes at most once; `418` on `/status` added to `noRetry`; added per-`fetchFn` cooldown (`resetCooldown`).
- **HTTP/2 transport:** fixed `headWaiter` early error/close rejection, cleared `headTimer`, raised `h2session` idle timeout to 60s, handled `'goaway'`/`'close'`, added backpressure (`req.pause()`/`req.resume()`), fixed mid-stream error propagation (`waiter = { resolve, reject }`), cached `body.readableStream`, added `body.getReader()`, detached abort listeners, and stopped downgrading `/duckchat/v1/chat` to HTTP/1.1 on H2 failure.
- **Parser, codecs & DOM mock:** fixed `normalizeChallengeSource` unbalanced-paren and `!` negation bugs; single-pass `B64_LUT` `b64ToBytes`; unified strict streaming UTF-8 decoder; `Uint32Array` SHA-256 schedule & `Uint8Array` `utf8Bytes`; `O(N)` SSE line cursor with `getReader()` fallback; `ArrayBuffer.isView` slice safety; `Object.create(null)` maps; `Element.prototype` accessors with versioned `_childrenView` cache; `<!DOCTYPE>` skip; `</br/>` & orphan `</p>` fixes; monotonic `performance.now()`; microtask `setTimeout`; removed dead `contentDoc`/`contentWin` mock code.
- **Caching & signals:** skipped ~3 MB bundle re-download when `entry` URL hash is unchanged (`accept: '*/*'`); `extractStackOffsets()` uses `indexOf`/`slice` with distance guard; prevented caching `fallback: true` tokens; isolated `inflight` `AbortSignal` via `raceWithSignal`; `forceBundle: true` bypasses normal inflight; accurate `duck_token_reused` metric; `400` effort downgrade `high -> medium -> low -> none` without eating retry budget; hoisted `JSON.stringify(body)`.
- **Tests:** updated `test/duckai.test.mjs` expectation for `!function(){return this}()` (real browser `false`) and added unit tests covering the v3 hardening fixes.

## v1.4.3

### Telegram bot / Mini App: use the engine's own HTTP/2 transport
The engine (`bot/lib/duckai.js`) picks its own transport per caller: when no
`fetchFn` is passed it uses `node:http2` (HTTP/2 with a persistent session);
when a caller passes a fetch explicitly, that fetch is used as-is. The bot
handlers and the Mini App endpoints passed the platform `sdk.fetch` — plain
undici, i.e. HTTP/1.1. duck.ai's botnet check (Dec 2026) answers
`418 ERR_BN_LIMIT` to HTTP/1.1 chat requests even with a perfectly solved
challenge token — which is exactly why `cli.js` (no `fetchFn`) worked while
the Telegram bot 418'd on the same VPS, same IP, same engine. All bot-side
duck.ai calls (`chat`, `getModels`, fe meta/token) now go through the engine
transport; verified live on the test VPS (`pong` over HTTP/2 where the same
request over `sdk.fetch` 418'd four times).

### Model catalog: Dec 11 live list + legacy migration (bot side)
Ported from the cloud card: `gpt-6-luna` is back in the free list,
`gpt-5.6-terra`/`gpt-5.6-sol` renamed by duck.ai to `gpt-6.1-terra`/`gpt-6.2-sol`,
restricted models marked `free=false`, and `LEGACY_MODEL_MAP` silently migrates
chats still holding a retired model id. Cloud modules unchanged — this is the
plain `bot/` variant only.

## v1.4.2

### Challenge v5: live-bundle stack offsets
duck.ai redeploys its frontend bundle every few hours (`entry.duckai.<hash>.js` rotates), and
the backend now verifies the challenge `meta.stack` against the **live** bundle — a hardcoded
offset from yesterday rejects with `418` today. `getFeMeta()` now downloads the current bundle
(rare, cached together with the fe meta), locates the two call sites
(`stack:<id>(new Error)` frame + the `new Error("jsa_evaluation_timeout")` await site) and
builds the stack string from the real offsets. Also probes run in an offscreen `#jsa` iframe
with laid-out metrics, matching the Dec 2026 capture.

### Resilience patches
- `chat()`: **HTTP 400 → effort downgrade** — when a model rejects the requested
  `reasoningEffort`, retry automatically with `medium → low → none` instead of failing.
- `getFeMeta()`: **stale fe-meta fallback** — if `duck.ai/` is unreachable (network drop,
  rate limit), fall back to the last stored meta regardless of TTL instead of throwing.

### Telegram serverless: cloud design is now protected in git
The tgcloud modules lived only in the cloud and were lost twice during deploys. The full
cloud state (rich messages, widgets, threads, memory, tools, scheduler, cards, imgflow) is
now the [`cloud-design` branch](https://github.com/golaso024/headless-duckapi/tree/cloud-design)
— the source of truth for `serverless/tgcloud/`. Never overwrite it with a plain tree.

### Known issue
Some requests still answer `418` after a solved challenge: the new bundle ships an
`auth/authorize → auth/token → auth/callback` flow that the solver does not replay yet.
Under investigation for v1.4.3. Model names also rotated again (`gpt-6.1-terra` replaces
`gpt-6-luna`) — run `/models` to see the live list.

## v1.4.1

### Fixed: duck.ai antibot update (Dec 2026) — HTTP 418 for everyone
duck.ai shipped a new antibot generation; every request answered `418 ERR_BN_LIMIT` /
`ERR_CHALLENGE`, so both the Telegram bot and the OpenAI-compatible API stopped working.
Root causes found by live reverse-engineering of the new challenge bundle
(`entry.duckai.f14d37dec14426c07b3a.js`):

- **Transport**: `duckai.js` gained its own `duckaiFetch` HTTP/2 transport (h2 via ALPN, real
  header order, `:authority`/`:path` pseudo-headers). The bot (VPS) and API builds use it
  automatically; an explicit `fetchFn` argument still overrides the transport completely, so
  the tgcloud/serverless handlers keep working on the platform SDK `fetch` unchanged.
  Isolate-safety: no top-level `node:` imports, `globalThis.process` guarded, and a
  `setFallbackFetch()` hook if a serverless entry module wants to register its platform fetch.
- **Challenge v4 (hidden iframe)**: probes now run inside a `display:none` iframe — layout
  metrics are **zero** there, and the backend verifies the reported sums against per-challenge
  HMACs. The browser mock reported laid-out values (`1`) -> sums off by 4 -> `418`.
  The mock now reports hidden-iframe truth: `offset*`/`client*`/`scroll*` = 0, all-zero
  `getBoundingClientRect`, while `getComputedStyle` still resolves declared `cssText`.
- **Consent-era headers**: added required `x-duckai-consent-purposes`, `x-duckai-response-id`,
  `x-duckai-continuation`, `x-duckai-tool-approval`.
- **Stack signature**: updated `meta.stack` offsets to the new bundle
  (`entry.duckai.f14d37dec14426c07b3a.js`).

Verified live: `chat()` passes the challenge and streams answers (4/5 immediate, 1 after
2 retries; before the fix — 0/N, always 418). `bot/lib/duckai.js` and
`serverless/tgcloud/lib/duckai.js` remain byte-identical; full `npm test` green.

Note: `PROXY_URL` in `api.js`/`discord.js` still tunnels through HTTP/1.1 proxies —
if you see 418 with a proxy configured, that's why (proxy mode is outside the h2 layer yet).
On the Telegram Serverless platform the actual protocol depends on the isolate's network
stack: the challenge-side fix applies regardless, and if `node:http2` is unavailable the
SDK `fetch` is used as the fallback transport.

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
