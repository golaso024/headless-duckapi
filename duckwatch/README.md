# DuckWatch — duck.ai on Wear OS & Android (~1.1 MB APK, zero browser)

<p>
  <a href="README.ru.md">🇷🇺 README на русском</a>
</p>

A lightweight voice AI client for **Wear OS** and **Android** with a **Material 3 Expressive** UI (full-pill buttons, soft 6-sided expressive icon buttons, and round-screen adaptation).

Built **without Gradle or Android Studio** — the final signed APK is only **~1.1 MB** (including OkHttp and both `arm64-v8a` / `armeabi-v7a` native libraries).

## Two Modes

1. **`MIC: LOCAL` (on-device, no server or API keys required)**
   - Runs the shared [`../core/duckai.js`](../core/duckai.js) core directly on the watch/phone inside embedded **QuickJS `2026-06-04`** (`libduckjs.so`).
   - **Chromium HTTP/2 + TLS transport (`v0.17+`):** `duck.ai` now enforces HTTP/2 *and* rejects legacy `OkHttp 3.14.9` TLS/HTTP/2 fingerprints with `418 ERR_BN_LIMIT`. `DuckWatch` keeps QuickJS for challenge solving while routing `https://duck.ai/*` requests through:
     - **`CronetTransport`** (`DuckWatch-cronet.apk`) — standalone Chromium 143 `cronet-embedded` (no WebView, no Play Services, HTTP/2 + HTTP/3 QUIC).
     - **`WebViewTransport`** (`DuckWatch.apk`) — lazy hidden `1×1` system `WebView` on `https://duck.ai/` (starts only on first `MIC: LOCAL` tap; 0 MB RAM in `MIC: SERVER` mode).
     - **`OkHttp 3.14.9`** — automatic fallback if neither Cronet nor WebView is available (also used for `MIC: SERVER`, TTS, and OTA).
   - Generates a fresh **RSA-2048 JWK** (`KeyPairGenerator`) and `SecureRandom` request IDs per session instead of using the public `FALLBACK_JWK`.
   - Persistent `SharedPreferences` cache for frontend metadata (25m) and solved challenge tokens (9m) — warm follow-ups send **1 request instead of 4**. `CLEAR` resets both chat history and cached `duck.ai` tokens/cooldown.

### Two APK Builds — The Funny Disk-vs-RAM Paradox (`v0.17+`)

| APK | Size on disk | RAM overhead (`MIC: LOCAL`) | Engine | Best for |
| --- | --- | --- | --- | --- |
| **`DuckWatch.apk`** | **`~1.18 MiB`** | **~25–60 MB** (lazy!) | System `WebView` (Blink + V8 + DOM already inside Android) | Phones & Full Android watches (SL8541E) |
| **`DuckWatch-cronet.apk`** | **`~7.25 MiB`** | **~5–15 MB** | Embedded **Chromium 143 `cronet-embedded`** (network-only, no WebView, no GMS) | **Real Wear OS 3–6 watches** (where WebView is often stripped) & low-RAM watches |

> Smaller APK uses **more** RAM (Android has to spin up the full browser engine); bigger APK uses **less** RAM (bundles only Chromium's tiny network stack!). Both use the exact same signing key and can be upgraded over each other.

2. **`MIC: SERVER` (any OpenAI-compatible API)**
   - Zero hardcoded URLs or keys — configure everything in the **`⚙`** Settings dialog.
   - Works with [`headless-duckapi`](https://github.com/golaso024/headless-duckapi) (`api.js`), or any OpenAI-compatible endpoint (Ollama, LM Studio, OpenRouter, self-hosted VPS).
   - Defaults to `https://`; entering insecure `http://` shows a prominent warning and requires explicit confirmation.

## Features

- **Automatic EN / RU localization** — UI, dialogs, system prompt, speech recognition (`en-US` / `ru-RU`), and system TTS adapt automatically to `Locale.getDefault()`.
- **Model switcher & `FAST` / `THINK`** — live model list fetched from `/duckchat/v1/models` (24h cache); `THINK` toggle activates automatically only for models advertising `reasoningEffort`.
- **Flexible Voice Output (TTS):**
  - **System TTS** (offline, `Pitch` & `Rate` sliders, system voice picker).
  - **Server / Duo (Kokoro / Piper)** — in `MIC: SERVER`, passes `"audio": true` (and optional `"audio_voice"`) to `/v1/chat/completions` and receives text + WAV audio in a **single HTTP round-trip**; in `MIC: LOCAL`, calls `/v1/audio/speech`. Automatically syncs available voices from `/v1/audio/voices` (24h cache, long-press `🔊` to switch in 1 tap).
  - **ElevenLabs** — built-in 24h cached picker for your account voices (`/v1/voices`) and TTS models (`/v1/models` filtered by `can_do_text_to_speech`).
  - **Fish Audio** (`/v1/tts`, optional `reference_id`).
  - **Piper / Custom URL** (supports both simple `{"text": ...}` and OpenAI `/v1/audio/speech`).
  - **Separate per-provider credential slots** — switching providers keeps every saved key intact.
- **Phone / PC QR Setup (no watch typing!):** tap **`Setup from phone (QR)`** in `⚙` to spin up a temporary PIN-protected local HTTP server (`ServerSocket` on your Wi-Fi) with an on-watch QR code. Configure your server URL/key and **multiple TTS providers at once** in a mobile-friendly web form; auto-stops on save, close, or after 3 minutes.
- **Quick TTS switcher:** long-press the **`🔊`** icon button for 1-tap switching across all configured TTS providers and synced VPS voices.
- **Opt-in signed OTA `duckai.js` updates (`v0.16+`):** disabled by default (`OFF`). When enabled in `⚙`, checks the rolling [`duckai-core`](https://github.com/golaso024/headless-duckapi/releases/tag/duckai-core) GitHub Release every 24h (or manually on demand), verifies `SHA-256` and `SHA256withRSA` signature against the APK's own signing certificate, runs a QuickJS load smoke-test, atomically replaces `duckai.js` without reinstalling the APK, and supports manual + automatic rollback to the bundled core.
- **Tiny-screen friendly formatting** — concise 1–3 sentence plain-text prompt + automatic stripping of `<citation>` tags, markdown, and LaTeX delimiters.

## Project Structure

```text
duckjs.c                         QuickJS <-> JNI bridge (libduckjs.so) / CLI (libcurl h2)
res/                             adaptive pixel-duck launcher icon (XML vectors)
AndroidManifest.xml              manifest (minSdk 26, targetSdk 28)
src/com/golaso/duckwatch/
  MainActivity.java              M3 Expressive UI, voice input, Settings, QR, OTA & quick TTS dialogs
  DuckJS.java                    JNI bridge, transport router (Cronet -> WebView -> OkHttp), fresh RSA JWK
  WebViewTransport.java          lazy hidden 1x1 WebView (Chromium TLS/H2, +4 KB APK, 0 MB in SERVER mode)
  CoreUpdater.java               opt-in signed OTA updater for core/duckai.js (SHA-256 + APK cert)
  Prefs.java                     SharedPreferences (server, per-provider TTS slots, HTTP confirm, OTA)
  TtsClient.java                 external TTS client + ElevenLabs & VPS voices 24h cache
  QrLite.java                    zero-dependency QR encoder (Byte mode, EC-L, v1–v4)
  SetupServer.java               temporary PIN-protected local HTTP setup server (multi-TTS UI)
  L.java                         EN / RU auto-localization (Locale.getDefault())
src_cronet/com/golaso/duckwatch/
  CronetTransport.java           standalone Chromium 143 cronet-embedded transport (zero WebView/GMS)
scripts/                         build_duckjs.sh, build_duckwatch.sh, build_duckwatch_cronet.sh, setup-toolchain.sh, setup-cronet.sh
```

> Both `quickjs-2026-06-04/` (minimal C/header extract) and `jars/` (`okhttp-3.14.9.jar`, `okio-1.17.6.jar`, `jsr305-3.0.2.jar`) are downloaded and SHA-256 verified by `scripts/setup-toolchain.sh`; `duckai.js` is staged from `../core/duckai.js` into `build/assets/duckai.js` at build time.

## Build (Linux x86_64)

Requirements: JDK 17+ (`javac`), `gcc`, `libcurl-dev`, `xz-utils`, `unzip`, `curl`, `zip`.

```bash
bash scripts/setup-toolchain.sh      # downloads build-tools r34, android-34, NDK r27c, QuickJS 2026-06-04 & Maven jars (SHA-256 verified)
bash scripts/build_duckjs.sh         # builds libduckjs.so (arm64-v8a + armeabi-v7a, -lm, 16KB align)
bash scripts/build_duckwatch.sh      # stages ../core/duckai.js, builds slim out/DuckWatch.apk (~1.18 MiB)
bash scripts/setup-cronet.sh         # optional: downloads & SHA-256 verifies Chromium 143 cronet-embedded
bash scripts/build_duckwatch_cronet.sh # builds out/DuckWatch-cronet.apk (~7.25 MiB, zero WebView/GMS)
```

> Note: both Android targets in `scripts/build_duckjs.sh` link `-lm` (QuickJS uses `libm.so`) and pass `-Wl,-z,max-page-size=16384` for 16 KB page-size Android 15+ devices.

## Security Notes (conscious trade-offs)

- **Credentials storage:** Server URL and API keys (for `MIC: SERVER` and ElevenLabs/Fish Audio TTS) are stored in `MODE_PRIVATE` `SharedPreferences`, not Android Keystore. Practical for a lightweight, sideloaded personal APK on non-rooted devices.
- **`usesCleartextTraffic="true"`:** Declared globally in `AndroidManifest.xml` so self-hosted LAN `http://` servers (Ollama, LM Studio, Piper) can connect. By default URLs normalize to `https://`, and entering `http://` triggers a prominent warning banner plus an explicit confirmation dialog before saving or sending.
- **OkHttp `3.14.9` (`CVE-2021-0341`):** Intentionally kept as the last pure-Java release to avoid pulling `kotlin-stdlib` (~1.2 MB) into a ~1 MB APK. `okio` is bumped to `1.17.6` (`CVE-2023-3635` fixed).

## Install

Download `DuckWatch.apk` from **Releases** (or build from source) and sideload on Android 8+ / Wear OS (`minSdk 26`).

## Licenses

- DuckWatch source: MIT
- QuickJS (`2026-06-04`, fetched by `setup-toolchain.sh`): MIT
- OkHttp / Okio / JSR-305: Apache-2.0
