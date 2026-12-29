<p align="center"><img src="assets/banner.svg" alt="headless-duckapi" width="100%"></p>

<h1 align="center">headless-duckapi</h1>

<p align="center"><b>An OpenAI-compatible API, Telegram bot, CLI &amp; Wear OS app on DuckDuckGo's free duck.ai models.<br>
Streaming answers · GPT / Claude / Mistral / Gemma · image generation · photo vision · zero API keys</b></p>

<p align="center">
  <a href="README.ru.md">🇷🇺 README на русском</a>&nbsp;·&nbsp;
  <a href="#openai-compatible-api">🔌 OpenAI-compatible API</a>&nbsp;·&nbsp;
  <a href="duckwatch/README.md">⌚ DuckWatch (Wear OS)</a>&nbsp;·&nbsp;
  <a href="LICENSE">MIT</a>
</p>

> **headless-duckapi** turns [duck.ai](https://duck.ai) (free models from DuckDuckGo — no API key, no account) into an **OpenAI-compatible API**, a **Telegram bot**, a **terminal CLI**, and a **~1.15 MiB Wear OS / Android app**. Inside is a **pure-JavaScript implementation of the duck.ai protocol** ([`core/duckai.js`](core/duckai.js), ~68 KB, zero runtime dependencies), including a challenge solver that runs the obfuscated JS inside a hand-built browser mock. No OpenAI keys, no VPS GPU, no headless browser.

---

## Four ways to run the same core (`core/duckai.js`)

| Surface | Entrypoint | Needs Telegram? | Highlights |
|---|---|---|---|
| **OpenAI-compatible API** | `node server/api.js` | No | `/v1/chat/completions`, `/v1/models`, `/v1/audio/speech`, Duo Piper TTS, per-key rate limits |
| **Telegram bot** | `node server/app.js` | Yes (`BOT_TOKEN`) | Live streaming edits, `/img`, photo vision, web search, reasoning effort, `/stats`, SQLite memory |
| **Terminal CLI** | `node server/cli.js` | No | Streaming chat, `/duo` two-model comparison, `/img`, `Esc` interrupt, queued prompts, `--proxy` |
| **Wear OS & Android** | [`duckwatch/`](duckwatch/README.md) | No | ~1.15 MiB signed APK, on-device **QuickJS `2026-06-04`** + **OkHttp HTTP/2**, RU/EN UI, TTS |

## What the bot gives you

| | |
|---|---|
| 💬 **Streaming chat** | Answers edit a single message live, token by token (Telegram-safe edit throttling, rollover for long texts) |
| 🤖 **Models** | GPT-5.4 mini, GPT-6 Luna, Claude Haiku 5.5, Mistral Small, GPT-OSS 120B, Gemma 4… — fetched live from duck.ai with a static fallback |
| 🎨 **`/img` image generation** | duck.ai's GenerateImage tool: draft preview while rendering, then the final image as a photo, per-user daily quota |
| 📸 **Photo vision** | Send a photo (JPEG auto-re-encoded to PNG in pure JS), ask about it |
| 🌐 **Web search toggle** | duck.ai's WebSearch tool, per-chat |
| 🧠 **Reasoning effort** | `none` / `low` / `medium`, per-chat |
| 📊 **`/stats`** | Users, sources (incl. deep-link refs and groups), daily activity, model top, duck.ai protocol health |
| 💾 **Memory** | Per-chat conversation history in SQLite, auto-pruned |
| 🦆 **Antibot-hardened** | Challenge tokens, frontend versions, and solved proofs cached in SQLite / memory to avoid 418/429 |

**Bot commands:** `/start` `/help` `/img` `/models` `/model` `/effort` `/web` `/reset` `/settings` `/stats` — plus a persistent reply-keyboard menu. On first boot the bot configures its own description, command list, and avatar.

## Architecture

```text
                        Telegram                       duck.ai
                 (Bot API, long polling)       (undocumented HTTP/2 API)
                          │                              │
                 ┌────────▼─────────┐          ┌─────────▼──────────┐
                 │  server/app.js   │          │ core/duckai.js  │
                 │  polling loop    │◄────────►│  protocol client   │
                 │  + bot/handlers  │          │  challenge solver  │
                 ├──────────────────┤          │  (pure JS, 0 deps) │
                 │ platform/sdk/    │          │  SSE streaming     │
                 │  api → Bot API   │          └─────────▲──────────┘
                 │  db  → SQLite    │                    │
                 └──────────────────┘       ┌────────────┼────────────┐
                                            │            │            │
                                         api.js       cli.js     duckwatch/
                                       (OpenAI API) (terminal) (QuickJS + OkHttp h2)
```

- **`core/duckai.js`** — single source of truth for the protocol (~78 KB, zero dependencies). Shared by `app.js`, `api.js`, `cli.js`, and staged automatically into `duckwatch/` at APK build time.
- **`server/platform/sdk/`** — thin adapter layer: `api` → Bot API over HTTPS (with multipart uploads), `db` → SQLite via built-in `node:sqlite`, `fetch` → global fetch (HTTP/2 via `core/duckai.js`).
- **`api.js`** — Telegram-free OpenAI-compatible HTTP server (`/v1/chat/completions`, `/v1/models`, `/v1/audio/speech`, `/health`).
- **`duckwatch/`** — standalone Wear OS & Android client (~175 KB of pure text in git; QuickJS `2026-06-04` and Maven jars are fetched with pinned SHA-256 during build).

## Quick start (Docker)

```bash
git clone https://github.com/golaso024/headless-duckapi.git && cd headless-duckapi
cp .env.example .env          # put BOT_TOKEN (and/or API_KEY) into .env
docker compose -f deploy/docker-compose.yml up -d --build
```

Prebuilt image (published to GHCR on `main` / `v*` tags; `duckwatch/` is excluded via `.dockerignore`):

```bash
# API mode (no Telegram token):
docker run -d -p 8081:8080 -e API_KEY=secret ghcr.io/golaso024/headless-duckapi:latest node server/api.js
# or the Telegram bot:
docker run -d -e BOT_TOKEN=123:ABC ghcr.io/golaso024/headless-duckapi:latest
```

## Quick start (native)

Node.js **≥ 22.5** (24 recommended — SQLite is built in, so `npm install` pulls zero runtime dependencies):

```bash
git clone https://github.com/golaso024/headless-duckapi.git && cd headless-duckapi
npm install
cp .env.example .env          # put your bot token into .env
node server/app.js
```

To run as a systemd service:

```bash
sudo cp deploy/systemd/duckai.service /etc/systemd/system/
# edit User=/WorkingDirectory=/EnvironmentFile= paths inside to match your install
sudo systemctl daemon-reload && sudo systemctl enable --now duckai
journalctl -u duckai -f
```

> Get the token from **@BotFather → your bot → API Token**. Never run two polling instances on the same token at once.

## OpenAI-compatible API

No `BOT_TOKEN`, no `.env`, no required DB (challenge tokens are cached in memory by default, or persisted with `PERSIST_TOKENS=1`):

```bash
# Docker — API only:
docker compose -f deploy/docker-compose.yml --profile api up -d --build headless-duckapi-api
# → http://localhost:8081/v1/chat/completions

# Native:
node server/api.js                   # or: PORT=8080 API_KEY=secret node server/api.js
node server/api.js models            # print the live model list and exit
```

Try it:

```bash
curl http://localhost:8081/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-5.4-mini","messages":[{"role":"user","content":"Hello!"}],"stream":true}'
```

| Endpoint | Description |
|---|---|
| `GET /v1/models` | Live free model list from duck.ai (`free: false` restricted models filtered; static fallback) |
| `GET /v1/models/:id` | Single model metadata (`404 model_not_found` if absent) |
| `POST /v1/chat/completions` | Chat completion, `stream: true/false` — OpenAI-format SSE chunks |
| `POST /v1/audio/speech` | Optional TTS proxy via local Piper (`PIPER_URL`, default `http://127.0.0.1:5000`); returns `audio/wav` |
| `GET /health` | Liveness probe (also used by the Docker healthcheck) |

OpenAI client compatibility (`baseURL = http://localhost:8081/v1`, any `apiKey` unless `API_KEY` is set):

- stale model ids (`gpt-4o-mini`, `claude-3-haiku`, …) resolve to the closest live duck.ai model — `GET /v1/models` is the source of truth;
- `content` may be an array of `{type:"text"}` and `{type:"image_url"}` parts (data: or http(s) URLs; JPEG is re-encoded to PNG in pure JS);
- `system` and `role: "developer"` prompts are folded into the first user turn (duck.ai rejects `system` with HTTP 400);
- `temperature`, `max_tokens`, and similar knobs are accepted and ignored.

Optional extensions:

| Field | Meaning |
|---|---|
| `reasoning_effort` | duck.ai reasoning effort (`none`/`low`/`medium`). Unsupported values are clamped to `model.efforts` by default (`STRICT_MODELS=1` enforces strict `400`). Omitted → model default |
| `web_search: true` | duck.ai WebSearch tool |
| `image: true` | duck.ai GenerateImage tool — returns `message.images: ["data:image/…;base64,…"]` (default bot `/img` model is `gpt-6-luna`) |
| `audio: true` | Duo mode (non-stream): synthesizes the reply via local Piper (`PIPER_URL`) and returns `audio_b64` + `audio_format: "wav"` in the same response (1 HTTP round-trip for Wear OS / mobile) |

Auth & scaling: set `API_KEY` (or comma-separated `API_KEYS=k1,k2,k3` for per-key `RATE_LIMIT_RPM` buckets, default 30/min → HTTP 429 + `Retry-After`). Clients may send `Authorization: Bearer <KEY>` or `x-api-key`. Set `PERSIST_TOKENS=1` (or `DATA_DIR`) to cache challenge tokens in `DATA_DIR/duck-api.db`, and `STRICT_MODELS=1` to disable model aliasing/fallback.

## Terminal CLI (`cli.js`)

Interactive chat in your terminal — same models, streaming, and solver, no Telegram or HTTP server:

```bash
node server/cli.js                       # default model
node server/cli.js --model haiku         # start with another model (alias or id)
node server/cli.js --web                 # enable duck.ai WebSearch
node server/cli.js --proxy socks5://127.0.0.1:40000
```

Commands: `/model` (↑/↓ + Enter, or `/model 2`), `/web [on|off]`, `/effort`, `/img <prompt>` (saves to `./out`), `/duo <question>`, `/duomodel [id|auto]`, `/reset`, `/help`, `/exit`.

Extras: `Esc` interrupts the current answer (keeping partial output), typed lines queue while streaming, and `/duo` queries two model families (GPT ↔ Claude) using one shared challenge solve.

## Wear OS & Android (`duckwatch/`)

A lightweight (~1.15 MiB signed APK, **no Gradle / no browser**) voice AI client for Wear OS and Android:

- **`MIC: LOCAL`** — runs the shared `core/duckai.js` core on-device inside embedded **QuickJS `2026-06-04`** (`libduckjs.so`, `arm64-v8a` + `armeabi-v7a`, `-lm`, 16 KB ELF page alignment, `llvm-strip`) over **OkHttp HTTP/2 (ALPN)**.
- **`MIC: SERVER`** — connects to any OpenAI-compatible server (`headless-duckapi` `api.js`, Ollama, LM Studio, OpenRouter), with optional **Duo Piper TTS** (chat + WAV in 1 HTTP round-trip).
- **RU / EN UI**, model switcher + `FAST`/`THINK`, persistent cache, 429 guard, system TTS + ElevenLabs (24h catalog cache) + Fish Audio + custom Piper URL.
- **Slim repo footprint:** `duckwatch/` in git is **~175 KB of pure text** (zero binaries) — QuickJS `2026-06-04` and Maven jars (`okhttp`, `okio`, `jsr305`) are fetched with pinned SHA-256 by `setup-toolchain.sh`, and Java compiles with standard JDK `javac`.

Download the latest build from **[Releases (`duckwatch-v0.14`)](https://github.com/golaso024/headless-duckapi/releases/tag/duckwatch-v0.14)** or see [`duckwatch/README.md`](duckwatch/README.md).

## Proxy (`PROXY_URL`)

duck.ai judges traffic by IP, and datacenter ranges hit limits fastest. `PROXY_URL` routes **every** duck.ai request through a forward proxy (in `cli.js` via `--proxy`/env and `api.js` via env; Telegram traffic is untouched):

```bash
PROXY_URL=http://proxy.example.com:8080 node server/cli.js   # HTTP(S) CONNECT
PROXY_URL=socks5://127.0.0.1:40000 node server/cli.js        # Cloudflare WARP proxy mode
```

Fail-closed by design: proxy failure fails the request (no silent direct fallback), DNS resolves through the proxy, and proxy credentials are never logged.

## Configuration (`.env`)

| Variable | Required | Description |
|---|---|---|
| `BOT_TOKEN` | ✅ (bot) | Bot token from @BotFather |
| `ADMIN_IDS` | — | Comma-separated Telegram user ids allowed to run `/stats` (add yours) |
| `PORT` | — | HTTP port for `api.js` / `app.js` (default `8080`) |
| `DATA_DIR` | — | SQLite storage directory (default `./data`) |
| `PERSIST_TOKENS` | — | Set `1` in `api.js` to persist challenge tokens in `DATA_DIR/duck-api.db` |
| `STRICT_MODELS` | — | Set `1` in `api.js` to disable stale model aliases, restricted-model swaps, and effort clamping |
| `API_PORT` | — | Host port for the API container in `deploy/docker-compose.yml` (default `8081`) |
| `API_KEY` | — | Bearer token for `api.js` (`Authorization: Bearer <API_KEY>` or `x-api-key`). Empty = open server |
| `API_KEYS` | — | Comma-separated bearer keys (`k1,k2`); each gets its own rate-limit bucket |
| `RATE_LIMIT_RPM` | — | Per-key requests/min for `api.js` (default `30`, `0` disables; overflow → 429 + `Retry-After`) |
| `PROXY_URL` | — | Forward proxy for all duck.ai traffic (`http(s)://` or `socks5://`). Fail-closed |
| `PIPER_URL` | — | Local Piper TTS server URL for `/v1/audio/speech` and Duo `audio: true` (default `http://127.0.0.1:5000`) |

### Runtime overrides (config table)

Change bot settings live via CLI (or any SQLite client on `data/duck.db`):

```bash
node server/app.js config set img_enabled true      # /img on/off ('false' disables it)
node server/app.js config set img_model gpt-6-luna  # image model (default gpt-6-luna)
node server/app.js config set img_daily_limit 3     # per-user daily /img quota
node server/app.js config list                      # inspect current config
node server/app.js setup                            # re-apply description/commands/avatar
```

## How the duck.ai protocol works

[`core/duckai.js`](core/duckai.js) (~78 KB, zero dependencies) implements the client end-to-end:

1. `GET /duckchat/v1/status` returns `x-vqd-hash-1`: a base64-encoded **obfuscator.io JS challenge**.
2. The challenge fingerprints the runtime (DOM parsing, `NodeList`, `window`, HMAC probes). `headless-duckapi` executes it inside `buildBrowserMock()` — a hand-built HTML5 fragment parser, tree-walking `querySelector`, `NodeList`, `[object Window]` via `Symbol.toStringTag`, and SHA-256 hashing.
3. `GET https://duck.ai/` fetches the live frontend version (`x-fe-version`) and current entry bundle offsets for `meta.stack` (cached).
4. `POST /duckchat/v1/chat` **over HTTP/2 (ALPN)** with consent-era headers streams the answer via SSE (tools like web search and image generation ride the same stream).

Tokens, frontend metadata, and error handling (`Retry-After`, fail-fast on `401/403/404/429/451`, one-shot history drop on `HTTP 400`) keep restarts and bursts from burning through rate limits. Protocol originally ported from [aurora-develop/Duck2api](https://github.com/aurora-develop/Duck2api) (Go), then hardened and extended.

## Why HTTP/2 & VPS (no Telegram Serverless)

- **Protocol requirement:** `duck.ai` requires **HTTP/2 (ALPN)** on `/duckchat/v1/chat` — HTTP/1.1 requests fail with `HTTP 418 ERR_BN_LIMIT`.
- **Telegram Serverless (`@tgcloud/cli v0.3.0`, live-tested Dec 2026):** although outbound **`http/2` + TLS 1.3** *is* now supported there (contrary to older notes), the V8 sandbox enforces strict limits that make native `duckai.js` impossible:
  - `eval()` and `new Function()` are disabled (`eval is disabled on this platform`) — the dynamic `x-vqd-hash-1` challenge cannot run;
  - `WebAssembly.compile()` is disabled (`Wasm code generation disallowed by embedder`) — so even `quickjs.wasm` cannot run;
  - hard **`1000 ms` CPU** and **`3000 ms` wall** timers on `handlers/`, `endpoints/`, and `tasks/` alike (no `setTimeout`/`setInterval`, frozen `Date.now()`);
  - outbound traffic leaves from Telegram's datacenter range (`91.108.58.81`, NL/AMS).

Run `headless-duckapi` on a regular VPS / Docker container (Node.js ≥ 22.5), or directly on Android / Wear OS with **[`duckwatch/`](duckwatch/README.md)**.

## Troubleshooting

| Symptom | Meaning / fix |
|---|---|
| `getUpdates conflict: another getUpdates/webhook instance is running` | Another instance is polling the same bot token. Stop one of them. |
| `Telegram auth failed: Unauthorized` | Wrong `BOT_TOKEN` — re-check @BotFather. |
| `418` / `429` errors | `duck.ai` challenge mismatch or IP rate limit. Wait out `Retry-After` or route via `PROXY_URL`. |
| `451 no x-vqd-hash-1 header` | Geo-restriction on the outgoing IP (`duck.ai` blocks certain regions). |
| `400 invalid_request_error` from API | Unknown model id or unsupported `reasoning_effort`. Check `GET /v1/models`. |
| `headless-duckapi needs SQLite…` at boot | Node lacks `node:sqlite` (needs ≥ 22.5; on 22.x pass `--experimental-sqlite`). Upgrade Node or `npm install better-sqlite3`. |
| Bot is silent in groups | By design: privacy mode + group messages answer commands only. |

## Credits & license

- Protocol basis: [aurora-develop/Duck2api](https://github.com/aurora-develop/Duck2api)
- VPS port, HTTP/2 transport, challenge hardening, image generation, OpenAI API, CLI, and DuckWatch
- Community fork contributions credited in v1.4.0: [@BenjiThatFoxGuy](https://github.com/BenjiThatFoxGuy), [@if1y](https://github.com/if1y), and [@francyfox](https://github.com/francyfox)
- MIT — see [LICENSE](LICENSE)
