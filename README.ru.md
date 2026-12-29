<p align="center"><img src="assets/banner.svg" alt="headless-duckapi" width="100%"></p>

<h1 align="center">headless-duckapi</h1>

<p align="center"><b>OpenAI-совместимый API, Telegram-бот, CLI и Wear OS-приложение на бесплатных моделях duck.ai.<br>
Живой стриминг · GPT / Claude / Mistral / Gemma · генерация картинок · понимание фото · без API-ключей</b></p>

<p align="center">
  <a href="README.md">🇬🇧 English README</a>&nbsp;·&nbsp;
  <a href="#openai-совместимый-api-без-токен-бота">🔌 OpenAI-совместимый API</a>&nbsp;·&nbsp;
  <a href="duckwatch/README.ru.md">⌚ DuckWatch (Wear OS)</a>&nbsp;·&nbsp;
  <a href="https://habr.com/ru/articles/1097568/">📖 Разбор на Хабре</a>&nbsp;·&nbsp;
  <a href="LICENSE">MIT</a>
</p>

> **headless-duckapi** превращает [duck.ai](https://duck.ai) (бесплатные модели DuckDuckGo — без API-ключей и регистрации) в **OpenAI-совместимый API**, **Telegram-бота**, **терминальный CLI** и **APK на ~1.15 MiB для Wear OS / Android**. Внутри — **чисто JavaScript-реализация протокола duck.ai** ([`core/duckai.js`](core/duckai.js), ~68 КБ, ноль зависимостей), включая солвер антибот-челленджа в самодельном моке браузера. Никаких ключей OpenAI, никаких GPU и headless-браузеров.

> 📖 **Как это устроено под капотом:** на Хабре вышел разбор [**«Headless-браузер без браузера: 5 408 байт»**](https://habr.com/ru/articles/1097568/) — реверс-инжиниринг антибот-защиты duck.ai, солвер `x-vqd-hash-1` и самописный DOM-эмулятор.

---

## Четыре интерфейса поверх одного ядра (`core/duckai.js`)

| Интерфейс | Точка входа | Нужен Telegram? | Особенности |
|---|---|---|---|
| **OpenAI-совместимый API** | `node server/api.js` | Нет | `/v1/chat/completions`, `/v1/models`, `/v1/audio/speech`, Duo Piper TTS, лимиты по ключам |
| **Telegram-бот** | `node server/app.js` | Да (`BOT_TOKEN`) | Живой стриминг, `/img`, фото-vision, веб-поиск, reasoning effort, `/stats`, память в SQLite |
| **CLI в терминале** | `node server/cli.js` | Нет | Стриминг, `/duo` (два семейства моделей разом), `/img`, прерывание по `Esc`, очередь, `--proxy` |
| **Wear OS и Android** | [`duckwatch/`](duckwatch/README.ru.md) | Нет | Подписанный APK ~1.15 MiB, **QuickJS `2026-06-04`** + **OkHttp HTTP/2** на устройстве, RU/EN, TTS |

## Что умеет бот

| | |
|---|---|
| 💬 **Стриминг** | Ответ печатается в одно сообщение вживую, токен за токеном (троттлинг правок, перенос длинных текстов) |
| 🤖 **Модели** | GPT-5.4 mini, GPT-6 Luna, Claude Haiku 5.5, Mistral Small, GPT-OSS 120B, Gemma 4… — список тянется живьём с duck.ai со статическим фоллбеком |
| 🎨 **`/img` — картинки** | Инструмент GenerateImage: сначала превью-черновик, потом финальная картинка как фото; дневная квота на пользователя |
| 📸 **Фото-vision** | Кидай фото (JPEG сам перекодируется в PNG на чистом JS) и спрашивай |
| 🌐 **Веб-поиск** | Инструмент WebSearch duck.ai, переключается на чат |
| 🧠 **Размышления** | `none` / `low` / `medium`, настраивается на чат |
| 📊 **`/stats`** | Пользователи, источники (в т.ч. реферальные ссылки и группы), активность по дням, топ моделей, здоровье протокола duck.ai |
| 💾 **Память** | История диалога на чат в SQLite, автоочистка |
| 🦆 **Антибот-стойкость** | Токены челленджа, версии фронтенда и решённые пруфы кэшируются в базе / памяти — меньше лишних запросов и 418/429 |

**Команды:** `/start` `/help` `/img` `/models` `/model` `/effort` `/web` `/reset` `/settings` `/stats` — плюс постоянное меню-клавиатура. При первом старте бот сам задаёт описание, список команд и аватар.

## Архитектура

```text
                        Telegram                       duck.ai
                 (Bot API, long polling)     (недокументированный HTTP/2 API)
                          │                              │
                 ┌────────▼─────────┐          ┌─────────▼──────────┐
                 │  server/app.js   │          │ core/duckai.js  │
                 │  цикл polling    │◄────────►│  клиент протокола  │
                 │  + bot/handlers  │          │  солвер челленджа  │
                 ├──────────────────┤          │  (чистый JS, 0 dep)│
                 │ platform/sdk/    │          │  SSE-стриминг      │
                 │  api → Bot API   │          └─────────▲──────────┘
                 │  db  → SQLite    │                    │
                 └──────────────────┘       ┌────────────┼────────────┐
                                            │            │            │
                                         api.js       cli.js     duckwatch/
                                       (OpenAI API) (терминал) (QuickJS + OkHttp h2)
```

- **`core/duckai.js`** — единый источник правды для протокола (~78 КБ, ноль зависимостей). Используется в `app.js`, `api.js`, `cli.js` и автоматически копируется в `duckwatch/` при сборке APK.
- **`server/platform/sdk/`** — тонкий слой-адаптер: `api` → Bot API по HTTPS (с multipart-загрузкой файлов), `db` → SQLite через встроенный `node:sqlite`, `fetch` → глобальный fetch (HTTP/2 через `core/duckai.js`).
- **`api.js`** — вход без Telegram: OpenAI-совместимый HTTP-сервер (`/v1/chat/completions`, `/v1/models`, `/v1/audio/speech`, `/health`).
- **`duckwatch/`** — лёгкий клиент под Wear OS и Android (~175 КБ чистого текста в git; QuickJS `2026-06-04` и jar-библиотеки подтягиваются по SHA-256 на этапе сборки).

## Быстрый старт (Docker)

```bash
git clone https://github.com/golaso024/headless-duckapi.git && cd headless-duckapi
cp .env.example .env          # впиши BOT_TOKEN (и/или API_KEY) в .env
docker compose -f deploy/docker-compose.yml up -d --build
```

Готовый образ в GHCR (собирается GitHub Actions на `main` и тегах `v*`; `duckwatch/` исключён через `.dockerignore`):

```bash
# API-режим без токен-бота:
docker run -d -p 8081:8080 -e API_KEY=secret ghcr.io/golaso024/headless-duckapi:latest node server/api.js
# или Telegram-бот:
docker run -d -e BOT_TOKEN=123:ABC ghcr.io/golaso024/headless-duckapi:latest
```

## Быстрый старт (нативно)

Node.js **≥ 22.5** (рекомендуется 24 — SQLite встроена, `npm install` ставит ноль runtime-зависимостей):

```bash
git clone https://github.com/golaso024/headless-duckapi.git && cd headless-duckapi
npm install
cp .env.example .env          # впиши токен бота в .env
node server/app.js
```

Как systemd-сервис:

```bash
sudo cp deploy/systemd/duckai.service /etc/systemd/system/
# поправь User=/WorkingDirectory=/EnvironmentFile= под свою установку
sudo systemctl daemon-reload && sudo systemctl enable --now duckai
journalctl -u duckai -f
```

> Токен — в **@BotFather → твой бот → API Token**. Не запускай две копии polling на одном токене одновременно.

## OpenAI-совместимый API (без токен-бота)

Не нужны ни `BOT_TOKEN`, ни `.env`, ни БД (токены челленджа кэшируются в памяти, либо сохраняются в `DATA_DIR/duck-api.db` при `PERSIST_TOKENS=1`):

```bash
# Docker — только API:
docker compose -f deploy/docker-compose.yml --profile api up -d --build headless-duckapi-api
# → http://localhost:8081/v1/chat/completions

# Нативно:
node server/api.js                   # или: PORT=8080 API_KEY=secret node server/api.js
node server/api.js models            # вывести живой список моделей и выйти
```

Проверка:

```bash
curl http://localhost:8081/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-5.4-mini","messages":[{"role":"user","content":"Привет!"}],"stream":true}'
```

| Эндпоинт | Что делает |
|---|---|
| `GET /v1/models` | Живой список бесплатных моделей duck.ai (`free: false` отфильтрованы; статический фолбэк) |
| `GET /v1/models/:id` | Метаданные конкретной модели (`404 model_not_found`, если нет) |
| `POST /v1/chat/completions` | Chat completion, `stream: true/false` — SSE-чанки в формате OpenAI |
| `POST /v1/audio/speech` | Опциональный прокси синтеза речи через локальный Piper (`PIPER_URL`, по умолч. `http://127.0.0.1:5000`); отдаёт `audio/wav` |
| `GET /health` | Проба живости (её же использует Docker healthcheck) |

Совместимость с OpenAI-клиентами (`baseURL = http://localhost:8081/v1`, `apiKey` — любой, если не задан `API_KEY`):

- устаревшие id моделей (`gpt-4o-mini`, `claude-3-haiku`, …) маппятся на ближайшую актуальную модель duck.ai — истина в `GET /v1/models`;
- `content` может быть массивом частей `{type:"text"}` и `{type:"image_url"}` (`data:` или `http(s)`; JPEG перекодируется в PNG на чистом JS);
- `system` и `role: "developer"` склеиваются с первым user-сообщением (иначе duck.ai возвращает HTTP 400);
- `temperature`, `max_tokens` и т.п. принимаются и игнорируются.

Опциональные расширения:

| Поле | Что делает |
|---|---|
| `reasoning_effort` | Уровень размышлений duck.ai (`none`/`low`/`medium`). Неподдерживаемые значения зажимаются к `model.efforts` (`STRICT_MODELS=1` включает строгий `400`). Без поля — дефолт модели |
| `web_search: true` | Тул WebSearch duck.ai |
| `image: true` | Тул GenerateImage duck.ai — возвращает `message.images: ["data:image/…;base64,…"]` (дефолт `/img` у бота — `gpt-6-luna`) |
| `audio: true` | Duo-режим (non-stream): озвучивает ответ через локальный Piper (`PIPER_URL`) и возвращает `audio_b64` + `audio_format: "wav"` в том же JSON-ответе (1 HTTP-запрос для Wear OS и мобильных клиентов) |

Авторизация и лимиты: задай `API_KEY` (или несколько через `API_KEYS=k1,k2,k3` — у каждого свой бакет `RATE_LIMIT_RPM`, по умолч. 30/мин → HTTP 429 + `Retry-After`). Поддерживаются заголовки `Authorization: Bearer <KEY>` и `x-api-key`. `PERSIST_TOKENS=1` (или `DATA_DIR`) включает кэш токенов в `DATA_DIR/duck-api.db`, а `STRICT_MODELS=1` отключает алиасы и автоподмену моделей.

## CLI в терминале (`cli.js`)

Интерактивный чат прямо в терминале — те же модели, стриминг и солвер антибота без Telegram и HTTP-сервера:

```bash
node server/cli.js                       # модель по умолчанию
node server/cli.js --model haiku         # старт с другой моделью (алиас или id)
node server/cli.js --web                 # включить веб-поиск duck.ai
node server/cli.js --proxy socks5://127.0.0.1:40000
```

Команды: `/model` (↑/↓ + Enter или `/model 2`), `/web [on|off]`, `/effort`, `/img <prompt>` (сохраняет в `./out`), `/duo <вопрос>`, `/duomodel [id|auto]`, `/reset`, `/help`, `/exit`.

Фишки: `Esc` прерывает текущий ответ (частичный текст остаётся), введённые во время стрима строки встают в очередь, а `/duo` опрашивает два семейства моделей сразу (GPT ↔ Claude) на одном решении челленджа.

## Wear OS и Android (`duckwatch/`)

Лёгкий (~1.15 MiB подписанный APK, **без Gradle и без браузера**) голосовой AI-клиент для Wear OS и Android:

- **`МИК: ЧАСЫ`** — выполняет общее ядро `core/duckai.js` прямо на устройстве внутри встроенного **QuickJS `2026-06-04`** (`libduckjs.so`, `arm64-v8a` + `armeabi-v7a`, `-lm`, 16-КБ выравнивание ELF, `llvm-strip`) поверх **OkHttp HTTP/2 (ALPN)**.
- **`МИК: СЕРВЕР`** — подключается к любому OpenAI-совместимому серверу (`headless-duckapi` `api.js`, Ollama, LM Studio, OpenRouter), включая **Duo Piper TTS** (текст + WAV за 1 HTTP-запрос).
- **RU / EN интерфейс**, выбор моделей + `FAST`/`THINK`, персистентный кэш, защита от 429, системный TTS + ElevenLabs (24-ч кэш каталога) + Fish Audio + свой Piper URL.
- **Минимальный вес:** папка `duckwatch/` в git весит **~175 КБ чистого текста** (ноль бинарников) — QuickJS `2026-06-04` и jar с Maven (`okhttp`, `okio`, `jsr305`) скачиваются по SHA-256 через `setup-toolchain.sh`, а Java компилируется стандартным JDK `javac`.

Готовый APK — в **[Releases (`duckwatch-v0.14`)](https://github.com/golaso024/headless-duckapi/releases/tag/duckwatch-v0.14)**; подробности в [`duckwatch/README.ru.md`](duckwatch/README.ru.md).

## Прокси (`PROXY_URL`)

duck.ai оценивает запросы по IP, и датацентровые диапазоны быстрее ловят лимиты. `PROXY_URL` заворачивает **весь** трафик к duck.ai через форвард-прокси (`cli.js` через `--proxy`/env, `api.js` через env; трафик Telegram-бота не трогается):

```bash
PROXY_URL=http://proxy.example.com:8080 node server/cli.js   # HTTP(S) CONNECT
PROXY_URL=socks5://127.0.0.1:40000 node server/cli.js        # Cloudflare WARP в режиме прокси
```

Fail-closed по дизайну: сбой прокси валит запрос (молчаливого фолбэка на прямое соединение нет), DNS резолвит прокси, креды в логи не пишутся.

## Конфигурация (`.env`)

| Переменная | Нужна | Что делает |
|---|---|---|
| `BOT_TOKEN` | ✅ (бот) | Токен бота из @BotFather |
| `ADMIN_IDS` | — | Telegram id через запятую, кому доступен `/stats` (добавь свой id) |
| `PORT` | — | HTTP-порт `api.js` / `app.js` (по умолч. `8080`) |
| `DATA_DIR` | — | Папка SQLite-хранилища (по умолч. `./data`) |
| `PERSIST_TOKENS` | — | `1` в `api.js` — кэшировать токены челленджа в `DATA_DIR/duck-api.db` |
| `STRICT_MODELS` | — | `1` в `api.js` — отключить алиасы, автоподмену моделей и зажим `reasoning_effort` |
| `API_PORT` | — | Хост-порт контейнера API в `deploy/docker-compose.yml` (по умолч. `8081`) |
| `API_KEY` | — | Bearer-токен для `api.js` (`Authorization: Bearer <API_KEY>` или `x-api-key`). Пусто = открытый сервер |
| `API_KEYS` | — | Несколько ключей через запятую (`k1,k2`); у каждого свой бакет лимита |
| `RATE_LIMIT_RPM` | — | Запросов/мин на ключ в `api.js` (по умолч. `30`, `0` выключает; превышение → 429 + `Retry-After`) |
| `PROXY_URL` | — | Форвард-прокси для всего трафика к duck.ai (`http(s)://` или `socks5://`). Fail-closed |
| `PIPER_URL` | — | Локальный сервер Piper TTS для `/v1/audio/speech` и Duo `audio: true` (по умолч. `http://127.0.0.1:5000`) |

### Оверрайды на живую (таблица config)

Настройка бота без правки кода через CLI (или любой SQLite-клиент на `data/duck.db`):

```bash
node server/app.js config set img_enabled true      # вкл/выкл /img ('false' выключает)
node server/app.js config set img_model gpt-6-luna  # модель картинок (по умолч. gpt-6-luna)
node server/app.js config set img_daily_limit 3     # дневная квота /img на пользователя
node server/app.js config list                      # что задано
node server/app.js setup                            # переприменить описание/команды/аватар
```

## Как устроен протокол duck.ai

[`core/duckai.js`](core/duckai.js) (~78 КБ, ноль зависимостей) полностью реализует клиентский протокол:

1. `GET /duckchat/v1/status` отдаёт `x-vqd-hash-1` — **JS-челлендж (`obfuscator.io`)** в base64.
2. Челлендж проверяет окружение (парсинг DOM, `NodeList`, `window`, HMAC-пробы). `headless-duckapi` выполняет его в `buildBrowserMock()` — самодельном HTML5-фрагментпарсере с обходом дерева в `querySelector`, классом `NodeList`, `[object Window]` через `Symbol.toStringTag` и SHA-256.
3. `GET https://duck.ai/` забирает живую версию фронтенда (`x-fe-version`) и актуальные офсеты бандла для `meta.stack` (кэшируется).
4. `POST /duckchat/v1/chat` **по HTTP/2 (ALPN)** с заголовками consent-эры стримит ответ SSE-потоком (веб-поиск и генерация картинок едут там же).

Кэш токенов и метаданных плюс аккуратная обработка ошибок (`Retry-After`, fail-fast на `401/403/404/429/451`, авто-сброс истории на `HTTP 400`) не дают рестартам жечь лимиты. Изначально портировано из [aurora-develop/Duck2api](https://github.com/aurora-develop/Duck2api) (Go), затем усилено и расширено.

## Почему нужен HTTP/2 и VPS (без Telegram Serverless)

- **Требование протокола:** `duck.ai` принимает `/duckchat/v1/chat` только по **HTTP/2 (ALPN)** — HTTP/1.1-клиенты получают `HTTP 418 ERR_BN_LIMIT`.
- **Telegram Serverless (`@tgcloud/cli v0.3.0`, живой тест декабрь 2026):** хотя исходящий **`http/2` + TLS 1.3** там *уже появился* (вопреки старым заметкам), ограничения V8-песочницы делают нативный запуск `duckai.js` невозможным:
  - `eval()` и `new Function()` отключены (`eval is disabled on this platform`) — динамический челлендж `x-vqd-hash-1` не выполняется;
  - `WebAssembly.compile()` отключён (`Wasm code generation disallowed by embedder`) — даже `quickjs.wasm` не запустится;
  - жёсткие таймеры **`1000 мс` CPU** и **`3000 мс` wall** на `handlers/`, `endpoints/` и `tasks/` (без `setTimeout`/`setInterval`, с замороженным `Date.now()`);
  - исходящие запросы идут с датацентрового IP Telegram (`91.108.58.81`, NL/AMS).

Запускай `headless-duckapi` на обычном VPS / в Docker (Node.js ≥ 22.5) либо напрямую на Android / Wear OS через **[`duckwatch/`](duckwatch/README.ru.md)**.

## Если что-то не так

| Симптом | Что это / что делать |
|---|---|
| `getUpdates conflict: another getUpdates/webhook instance is running` | Другая копия бота опрашивает тот же токен. Останови одну из них. |
| `Telegram auth failed: Unauthorized` | Неверный `BOT_TOKEN` — сверься с @BotFather. |
| Ошибки `418` / `429` | Отклонён челлендж или рейт-лимит по IP. Подожди `Retry-After` или пусти трафик через `PROXY_URL`. |
| `451 no x-vqd-hash-1 header` | Гео-ограничение на исходящем IP (`duck.ai` режет часть регионов). |
| `400 invalid_request_error` от API | Неизвестный id модели или неподдерживаемый `reasoning_effort`. Сверься с `GET /v1/models`. |
| `headless-duckapi needs SQLite…` на старте | В Node нет `node:sqlite` (нужен ≥ 22.5; на 22.x добавь `--experimental-sqlite`). Обнови Node или поставь `better-sqlite3`. |
| Бот молчит в группах | Так задумано: privacy mode + в группах отвечают только команды. |

## Кредиты и лицензия

- Основа протокола: [aurora-develop/Duck2api](https://github.com/aurora-develop/Duck2api)
- VPS-порт, HTTP/2-транспорт, хардненинг челленджа, генерация картинок, OpenAI API, CLI и DuckWatch
- Вклад и идеи из форков в v1.4.0: [@BenjiThatFoxGuy](https://github.com/BenjiThatFoxGuy), [@if1y](https://github.com/if1y), [@francyfox](https://github.com/francyfox)
- MIT — см. [LICENSE](LICENSE)
