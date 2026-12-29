# DuckWatch — duck.ai на Wear OS и Android (~1.1 МБ APK, без браузера)

<p>
  <a href="README.md">🇬🇧 English README</a>
</p>

Лёгкий голосовой AI-клиент для **Wear OS** и **Android** с дизайном в духе **Material 3 Expressive** (пилюли + мягкие 6-гранные кнопки + адаптация под круглый экран часов).

Собирается **без Gradle и без Android Studio** — итоговый APK весит всего **~1.1 МБ** (вместе с OkHttp и обеими архитектурами `arm64-v8a` / `armeabi-v7a`).

## Два режима работы

1. **`МИК: ЧАСЫ` (локально, без сервера и API-ключей)**
   - Используется общее ядро [`../core/duckai.js`](../core/duckai.js), выполняемое прямо на устройстве внутри встроенного **QuickJS `2026-06-04`** (`libduckjs.so`).
   - **Транспорт Chromium HTTP/2 + TLS (`v0.17+`):** `duck.ai` требует HTTP/2 и начал отсекать отпечаток старого `OkHttp 3.14.9` ошибкой `418 ERR_BN_LIMIT`. Челлендж по-прежнему решает QuickJS, а запросы к `https://duck.ai/*` идут через:
     - **`CronetTransport`** (`DuckWatch-cronet.apk`) — автономный Chromium 143 `cronet-embedded` (без WebView, без Play Services, HTTP/2 + HTTP/3 QUIC).
     - **`WebViewTransport`** (`DuckWatch.apk`) — ленивый скрытый `1×1` системный `WebView` на `https://duck.ai/` (поднимается только при первом нажатии `МИК: ЧАСЫ`; в режиме `МИК: СЕРВЕР` — **0 МБ RAM**).
     - **`OkHttp 3.14.9`** — авто-откат, если недоступны ни Cronet, ни WebView (а также для `МИК: СЕРВЕР`, TTS и OTA).
   - Генерируется свежий **RSA-2048 JWK** (`KeyPairGenerator`) и `SecureRandom` ID вместо публичного `FALLBACK_JWK`.
   - Персистентный кэш метаданных и токена в `SharedPreferences` (на тёплом кэше улетает **1 запрос вместо 4**). Кнопка `СБРОС` также чистит `duckai_token`, `duckai_fe_meta` и паузу `429`.

### Две сборки — забавный парадокс «вес vs оперативка» (`v0.17+`)

| APK | Вес на диске | Расход RAM (`МИК: ЧАСЫ`) | Транспорт | Для чего лучше |
| --- | --- | --- | --- | --- |
| **`DuckWatch.apk`** | **`~1.18 МиБ`** | **~25–60 МБ** (лениво!) | Системный `WebView` (Blink + V8 + DOM уже внутри Android) | Телефоны и Full Android-часы (SL8541E) |
| **`DuckWatch-cronet.apk`** | **`~7.25 МиБ`** | **~5–15 МБ** | Встроенный **Chromium 143 `cronet-embedded`** (только сеть, без WebView и GMS) | **Чистый Wear OS 3–6** (где WebView часто вырезан) и часы с малым ОЗУ |

> Маленький APK ест **больше** оперативки (система поднимает целый браузерный движок), а большой APK ест **меньше** оперативки (несёт только лёгкий сетевой стек Chromium без рендерера!). Подписаны одним ключом — можно ставить друг поверх друга.

2. **`МИК: СЕРВЕР` (любой OpenAI-совместимый API)**
   - Никаких захардкоженных адресов и ключей — всё задаётся в диалоге **`⚙`**.
   - Работает с [`headless-duckapi`](https://github.com/golaso024/headless-duckapi) (`api.js`), а также с любым OpenAI-совместимым эндпоинтом (Ollama, LM Studio, OpenRouter, свой VPS).
   - По умолчанию используется `https://`; при вводе небезопасного `http://` приложение показывает предупреждение и требует явного подтверждения.

## Возможности

- **RU / EN локализация** — интерфейс, диалоги, системный промпт, голосовой ввод и TTS автоматически подстраиваются под язык устройства (`Locale.getDefault()`).
- **Выбор моделей и `FAST` / `THINK`** — актуальный список грузится с `/duckchat/v1/models` (кэш 24 ч); переключатель `THINK` включается автоматически только для моделей с поддержкой `reasoningEffort`.
- **Гибкая озвучка (TTS):**
  - **Системный TTS** (оффлайн, настройка `Pitch`, `Rate` и выбор голоса).
  - **Сервер / Duo (Kokoro / Piper)** — в режиме `МИК: СЕРВЕР` отправляет `"audio": true` (и опциональный `"audio_voice"`) в `/v1/chat/completions` и получает текст + WAV-аудио за **1 HTTP-запрос**; в режиме `МИК: ЧАСЫ` обращается к `/v1/audio/speech`. Автоматически подтягивает список голосов с `/v1/audio/voices` (кэш 24 ч, переключение долгим тапом по `🔊`).
  - **ElevenLabs** — встроенная загрузка и 24-часовой кэш голосов (`/v1/voices`) и TTS-моделей (`/v1/models` с фильтром `can_do_text_to_speech`).
  - **Fish Audio** (`/v1/tts`, опциональный `reference_id`).
  - **Piper / Custom URL** (поддерживает и простой `{"text": ...}`, и OpenAI `/v1/audio/speech`).
  - **Отдельные слоты ключей под каждый провайдер** — переключение ничего не затирает.
- **Настройка с телефона / ПК по QR (без ввода на часах!):** кнопка **«Настроить с телефона (QR)»** в `⚙` поднимает временный локальный HTTP-сервер с одноразовым 4-значным PIN и рисует QR-код прямо на экране часов. Можно за раз заполнить сервер и **сразу несколько TTS-провайдеров**; авто-стоп после сохранения, закрытия окна или через 3 мин.
- **Быстрое переключение TTS:** долгий тап по кнопке динамика **`🔊`** открывает выбор всех настроенных провайдеров и голосов VPS в 1 тап.
- **Опциональное подписанное OTA-обновление `duckai.js` (`v0.16+`):** выключено по умолчанию (`ВЫКЛ`). Если включить в `⚙`, раз в 24 ч (или вручную по кнопке) проверяет релиз [`duckai-core`](https://github.com/golaso024/headless-duckapi/releases/tag/duckai-core) на GitHub, проверяет `SHA-256` и подпись `SHA256withRSA` сертификатом самого APK, прогоняет smoke-test загрузки в QuickJS, атомарно обновляет ядро без переустановки APK и поддерживает ручной/автоматический откат на встроенное.
- **Чистый вывод под маленький экран** — строгий системный промпт (1–3 предложения без таблиц/markdown/LaTeX) + очистка `<citation>` и LaTeX-разметки.

## Структура проекта

```text
duckjs.c                         мост QuickJS <-> JNI (libduckjs.so) / CLI (libcurl h2)
res/                             адаптивная иконка-утка (XML-вектор)
AndroidManifest.xml              манифест (minSdk 26, targetSdk 28)
src/com/golaso/duckwatch/
  MainActivity.java              M3 Expressive UI, голос, настройки, QR, OTA и быстрый выбор TTS
  DuckJS.java                    JNI-мост, роутер транспорта (Cronet -> WebView -> OkHttp), свежий RSA JWK
  WebViewTransport.java          ленивый скрытый 1x1 WebView (Chromium TLS/H2, +4 КБ APK, 0 МБ в режиме СЕРВЕР)
  CoreUpdater.java               опциональный подписанный OTA-апдейтер core/duckai.js (SHA-256 + cert APK)
  Prefs.java                     SharedPreferences (сервер, раздельные слоты TTS, HTTP confirm, OTA)
  TtsClient.java                 внешний TTS + кэш ElevenLabs и голосов VPS (24 ч)
  QrLite.java                    QR-энкодер без зависимостей (Byte mode, EC-L, v1–v4)
  SetupServer.java               временный локальный HTTP-сервер с PIN и мульти-TTS формой
  L.java                         автолокализация RU / EN (Locale.getDefault())
src_cronet/com/golaso/duckwatch/
  CronetTransport.java           автономный Chromium 143 cronet-embedded транспорт (без WebView/GMS)
scripts/                         build_duckjs.sh, build_duckwatch.sh, build_duckwatch_cronet.sh, setup-toolchain.sh, setup-cronet.sh
```

> И `quickjs-2026-06-04/` (минимальный набор исходников), и `jars/` (`okhttp-3.14.9.jar`, `okio-1.17.6.jar`, `jsr305-3.0.2.jar`) скачиваются с проверкой SHA-256 через `scripts/setup-toolchain.sh`; `duckai.js` копируется из `../core/duckai.js` в `build/assets/duckai.js` при сборке.

## Сборка (Linux x86_64)

Требования: JDK 17+ (`javac`), `gcc`, `libcurl-dev`, `xz-utils`, `unzip`, `curl`, `zip`.

```bash
bash scripts/setup-toolchain.sh      # скачивает build-tools r34, android-34, NDK r27c, QuickJS 2026-06-04 и jar с Maven (SHA-256)
bash scripts/build_duckjs.sh         # собирает libduckjs.so (arm64-v8a + armeabi-v7a, -lm, 16-КБ align)
bash scripts/build_duckwatch.sh      # копирует ../core/duckai.js, собирает тонкий out/DuckWatch.apk (~1.18 МиБ)
bash scripts/setup-cronet.sh         # опционально: скачивает и проверяет по SHA-256 Chromium 143 cronet-embedded
bash scripts/build_duckwatch_cronet.sh # собирает out/DuckWatch-cronet.apk (~7.25 МиБ, без WebView и GMS)
```

> Важно: обе Android-сборки в `scripts/build_duckjs.sh` используют `-lm` (QuickJS требует `libm.so`) и `-Wl,-z,max-page-size=16384` (поддержка устройств с 16-КБ страницами памяти Android 15+).

## Безопасность (осознанные компромиссы)

- **Хранение ключей:** Server URL и API-ключи (для `МИК: СЕРВЕР`, ElevenLabs и Fish Audio) лежат в `SharedPreferences` с флагом `MODE_PRIVATE`, без Android Keystore — разумный компромисс для лёгкого личного APK на обычном нерутованном устройстве.
- **`usesCleartextTraffic="true"`:** Включён глобально в `AndroidManifest.xml`, чтобы работали локальные `http://`-серверы в домашней сети (Ollama, LM Studio, Piper). По умолчанию адреса дополняются до `https://`, а ввод `http://` включает заметное предупреждение и требует явного подтверждения перед сохранением и отправкой.
- **OkHttp `3.14.9` (`CVE-2021-0341`):** Оставлен осознанно как последний чисто Java-релиз, чтобы не тащить `kotlin-stdlib` (~1.2 МБ) в APK весом ~1 МБ. `okio` обновлён до `1.17.6` (`CVE-2023-3635` закрыт).

## Установка

Скачай готовый `DuckWatch.apk` со страницы **Releases** (или собери сам) и установи как APK из неизвестных источников (`minSdk 26`, Android 8+ / Wear OS).

## Лицензии

- Код DuckWatch: MIT
- QuickJS (`2026-06-04`, скачивается `setup-toolchain.sh`): MIT
- OkHttp / Okio / JSR-305: Apache-2.0
