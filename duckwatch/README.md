# DuckWatch — duck.ai on Wear OS & Android (~1.1 MB APK, zero browser)

<p>
  <a href="README.ru.md">🇷🇺 README на русском</a>
</p>

A lightweight voice AI client for **Wear OS** and **Android** with a **Material 3 Expressive** UI (full-pill buttons, soft 6-sided expressive icon buttons, and round-screen adaptation).

Built **without Gradle or Android Studio** — the final signed APK is only **~1.1 MB** (including OkHttp and both `arm64-v8a` / `armeabi-v7a` native libraries).

## Two Modes

1. **`MIC: LOCAL` (on-device, no server or API keys required)**
   - Runs the shared [`../core/duckai.js`](../core/duckai.js) core directly on the watch/phone inside embedded **QuickJS `2026-06-04`** (`libduckjs.so`).
   - All network calls go through **OkHttp (HTTP/2 ALPN)** — required by `duck.ai` (HTTP/1.1 clients get `418 ERR_BN_LIMIT`).
   - Persistent `SharedPreferences` cache for frontend metadata (25m) and solved challenge tokens (9m) — warm follow-ups send **1 request instead of 4**.
   - Smart `HTTP 429` cooldown (`Retry-After` / exponential backoff), fail-fast on `401/403/404/429/451`, 3s minimum request interval, and automatic retry without history on `HTTP 400`.
   - Bounded conversation history (up to 6 messages / 1,200 chars) with strict `user`/`assistant` alternation.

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
  DuckJS.java                    JNI bridge, OkHttp HTTP/2, cache, 429 guard, history, OTA fallback
  CoreUpdater.java               opt-in signed OTA updater for core/duckai.js (SHA-256 + APK cert)
  Prefs.java                     SharedPreferences (server, per-provider TTS slots, HTTP confirm, OTA)
  TtsClient.java                 external TTS client + ElevenLabs & VPS voices 24h cache
  QrLite.java                    zero-dependency QR encoder (Byte mode, EC-L, v1–v4)
  SetupServer.java               temporary PIN-protected local HTTP setup server (multi-TTS UI)
  L.java                         EN / RU auto-localization (Locale.getDefault())
scripts/                         build_duckjs.sh, build_duckwatch.sh, setup-toolchain.sh
```

> Both `quickjs-2026-06-04/` (minimal C/header extract) and `jars/` (`okhttp-3.14.9.jar`, `okio-1.17.6.jar`, `jsr305-3.0.2.jar`) are downloaded and SHA-256 verified by `scripts/setup-toolchain.sh`; `duckai.js` is staged from `../core/duckai.js` into `build/assets/duckai.js` at build time.

## Build (Linux x86_64)

Requirements: JDK 17+ (`javac`), `gcc`, `libcurl-dev`, `xz-utils`, `unzip`, `curl`, `zip`.

```bash
bash scripts/setup-toolchain.sh      # downloads build-tools r34, android-34, NDK r27c, QuickJS 2026-06-04 & Maven jars (SHA-256 verified)
bash scripts/build_duckjs.sh         # builds libduckjs.so (arm64-v8a + armeabi-v7a, -lm, 16KB align)
bash scripts/build_duckwatch.sh      # stages ../core/duckai.js, builds & signs out/DuckWatch.apk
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
