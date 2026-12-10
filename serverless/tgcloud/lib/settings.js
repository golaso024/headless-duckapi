// settings.js — per-chat settings shared by handlers/message, the settings
// card and the Mini App endpoints, so every surface shows and changes
// settings the same way.
//
// The card: ONE rich message per chat — статусы + кнопки-переключатели
// (модели, размышления, поиск, сброс истории). Текстовые фразы в чате
// ("claude", "поиск выкл", "очистить историю") работают как альтернатива,
// совпадение — только по целому сообщению. После смены карточка
// перерисовывается на месте (editOrResend, rich с фолбэком).
import { db, fetch as sdkFetch } from 'sdk';
import { eq, and } from 'sdk/db';
import { chats, messages, config } from '../schema.js';
import { getModels } from './duckai.js';
import { escHtml } from './reply.js';
import { editOrResend } from './rich.js';
import { cardMedia } from './cards.js';

export const DEFAULT_MODEL = 'gpt-5.4-mini';
export const EFFORTS = ['none', 'low', 'medium'];
export const EFFORT_LABELS = { none: 'Выкл', low: 'Низкий', medium: 'Средний' };

// Display names when the live duck.ai model list is unreachable.
// Живой список сверён с API 2026-12-11. Restricted-модели (terra/sol/sonnet/opus)
// API помечает free=false — видны, но закрыты (404 ERR_MODEL_RESTRICTED).
// Старые имена (gpt-5.6-terra/gpt-5.6-sol, claude-haiku-4-5) оставлены только для
// отображения старых сообщений и статистики — сняты с API, см. LEGACY_MODEL_MAP.
export const MODEL_NAMES = {
  'gpt-6.1-terra': 'GPT-6.1 Terra',
  'gpt-5.6-terra': 'GPT-5.6 Terra (стар.)',
  'gpt-6-luna': 'GPT-6 Luna',
  'gpt-5.4-mini': 'GPT-5.4 mini',
  'gpt-6.2-sol': 'GPT-6.2 Sol',
  'gpt-5.6-sol': 'GPT-5.6 Sol (стар.)',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'claude-haiku-4-5': 'Claude Haiku 4.5 (стар.)',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'mistral-small-2603': 'Mistral Small 4',
  'tinfoil/gpt-oss-120b': 'gpt-oss 120B',
  'tinfoil/gemma4-31b': 'Gemma 4 31B',
};
// Статический снапшот живого списка (проверен 2026-12-11) — показывается,
// только когда duck.ai недоступен И в кеше нет ни одной успешной загрузки.
const FALLBACK_LIST = [
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', free: true },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', free: true },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', free: true },
  { id: 'mistral-small-2603', name: 'Mistral Small 4', free: true },
  { id: 'tinfoil/gpt-oss-120b', name: 'gpt-oss 120B', free: true },
  { id: 'tinfoil/gemma4-31b', name: 'Gemma 4 31B', free: true },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', free: false },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', free: false },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', free: false },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', free: false },
];
export const FALLBACK_MODELS = FALLBACK_LIST.map((m) => ({ id: m.id, name: m.name, free: m.free }));

// Модели, снятые duck.ai: чаты с ними в настройках тихо переезжают на преемника.
// gpt-5.6-terra/gpt-5.6-sol переименованы duck.ai в gpt-6.1-terra/gpt-6.2-sol
// (декабрь 2026, живой список /duckchat/v1/models).
export const LEGACY_MODEL_MAP = {
  'claude-haiku-4-5': 'claude-haiku-5-5',
  'gpt-5.6-terra': 'gpt-6.1-terra',
  'gpt-5.6-sol': 'gpt-6.2-sol',
};

export const WEBAPP_URL = 'https://app8921701796.tgcloud.ai/'; // Mini App (web/ static folder)

// Short aliases for the model switcher (also accepted: any full model id).
// English aliases first — they become the canonical hints on the card;
// Russian ones are extra convenience ("клод" → Claude), never advertised.
export const ALIASES = {
  terra: 'gpt-6.1-terra',
  sol: 'gpt-6.2-sol',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
  gpt: 'gpt-6-luna', gpt6: 'gpt-6-luna', luna: 'gpt-6-luna',
  mini: 'gpt-5.4-mini', gptmini: 'gpt-5.4-mini', '5.4': 'gpt-5.4-mini',
  claude: 'claude-haiku-5-5', haiku: 'claude-haiku-5-5',
  mistral: 'mistral-small-2603',
  oss: 'tinfoil/gpt-oss-120b',
  gemma: 'tinfoil/gemma4-31b',
  // Russian extras (matched case-insensitively, exact word only)
  'гпт': 'gpt-6-luna', 'луна': 'gpt-6-luna',
  'мини': 'gpt-5.4-mini',
  'клод': 'claude-haiku-5-5',
  'мистраль': 'mistral-small-2603',
  'гемма': 'tinfoil/gemma4-31b',
  'терра': 'gpt-6.1-terra',
  'сонет': 'claude-sonnet-5-5',
  'опус': 'claude-opus-5-5',
};
// One canonical alias per known id (first defined wins) for the card hints.
const CANONICAL_ALIAS = {};
for (const [alias, id] of Object.entries(ALIASES)) {
  if (!(id in CANONICAL_ALIAS)) CANONICAL_ALIAS[id] = alias;
}

export async function getChatRow(chatId) {
  let row = await db.select().from(chats).where(eq(chats.chatId, chatId)).get();
  if (row && LEGACY_MODEL_MAP[row.model]) {
    const next = LEGACY_MODEL_MAP[row.model];
    try { await db.update(chats).set({ model: next }).where(eq(chats.chatId, chatId)).run(); } catch (e) {}
    row.model = next;
  }
  if (!row) {
    await db.insert(chats).values({ chatId, model: DEFAULT_MODEL }).onConflictDoNothing().run();
    row = await db.select().from(chats).where(eq(chats.chatId, chatId)).get();
  }
  return row;
}

export async function historyCount(chatId) {
  const rows = await db.select({ id: messages.id }).from(messages).where(eq(messages.chatId, chatId)).all();
  return rows.length;
}

// Живой список моделей, cache-first: свежий кеш (≤1 ч) отдаётся МГНОВЕННО
// без сети; раз в час один поход в API обновляет кеш; при сбое —
// last-known-good (любого возраста), потом статический снапшот.
// fetchFn опционален — по умолчанию sdk-шный fetch (глобального fetch нет).
const MODELS_KEY = 'duckai_models_v1';
const MODELS_TTL = 60 * 60 * 1000;

export async function listModels(fetchFn) {
  const f = fetchFn || sdkFetch;
  // 1) свежий кеш → мгновенно, без сети (открытие настроек и тап по модели не ждут API)
  try {
    const r = await db.select().from(config).where(eq(config.key, MODELS_KEY)).get();
    if (r && r.value) {
      const obj = JSON.parse(r.value);
      if (obj && Array.isArray(obj.v) && obj.v.length > 0 && Date.now() - obj.ts < MODELS_TTL) return obj.v;
    }
  } catch (e) {}
  // 2) протух/нет → одна живая попытка (с ретраями внутри getModels), успех обновляет кеш
  try {
    const models = await getModels(f);
    if (models && models.length > 0) {
      try {
        await db.delete(config).where(eq(config.key, MODELS_KEY)).run();
        await db.insert(config).values({ key: MODELS_KEY, value: JSON.stringify({ v: models, ts: Date.now() }) }).run();
      } catch (e) { /* кеш — best-effort */ }
      return models;
    }
  } catch (e) { /* оффлайн/флейк — ниже кеш или снапшот */ }
  // 3) last-known-good любого возраста → 4) статический снапшот
  try {
    const r = await db.select().from(config).where(eq(config.key, MODELS_KEY)).get();
    if (r && r.value) {
      const obj = JSON.parse(r.value);
      if (obj && Array.isArray(obj.v) && obj.v.length > 0) return obj.v;
    }
  } catch (e) {}
  return FALLBACK_MODELS.slice();
}

export function modelName(id, models) {
  if (models) {
    const m = models.find((x) => x.id === id);
    if (m) return m.name;
  }
  return MODEL_NAMES[id] || id;
}

export function webLabel(b) { return b ? 'вкл' : 'выкл'; }

// Resolve "claude", "gpt-6-luna", "gemma4-31b" etc. to a model id.
export function resolveModel(raw, models) {
  const key = String(raw || '').trim().toLowerCase().replace(/^tinfoil\//, '');
  if (!key) return null;
  if (ALIASES[key]) return ALIASES[key];
  if (models && models.length > 0) {
    const found = models.find((m) =>
      m.id.toLowerCase() === key || m.id.toLowerCase().endsWith('/' + key));
    if (found) return found.id;
  }
  return null;
}

function aliasHint(id) {
  return CANONICAL_ALIAS[id] || id.replace(/^tinfoil\//, '');
}

// Russian plural for "N сообщений".
function pluralMsg(n) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return 'сообщений';
  if (b > 1 && b < 5) return 'сообщения';
  if (b === 1) return 'сообщение';
  return 'сообщений';
}

// ---------------------------------------------------------------------------
// The settings card — Rich Messages: статусы + кнопки-переключатели,
// текстовые фразы остаются как альтернатива (в expandable-цитате).
// ---------------------------------------------------------------------------
export async function settingsHtml(chatId, fetchFn) {
  const row = await getChatRow(chatId);
  const n = await historyCount(chatId);
  const models = await listModels(fetchFn); // живой список → кеш → снапшот, не бросает

  const eff = EFFORT_LABELS[row.effort] || row.effort;
  // псевдо-слайдер: сегментный индикатор положения
  const bars = { none: '▱▱▱', low: '▰▱▱', medium: '▰▰▰' };
  // статус-панель «как в методичке»: таблица-спека + разделитель перед контролами
  const html =
    '<h3>⚙️ Настройки</h3>' +
    '<table>' +
    '<tr><td>🤖 Модель</td><td><b>' + escHtml(modelName(row.model, models)) + '</b></td></tr>' +
    '<tr><td>🧠 Размышления ' + (bars[row.effort] || '') + '</td><td><b>' + escHtml(eff) + '</b></td></tr>' +
    '<tr><td>🌐 Веб-поиск</td><td><b>' + webLabel(row.webSearch) + '</b></td></tr>' +
    '<tr><td>📰 Новости · ⛅ Погода</td><td><b>' + webLabel(row.newsSearch) + ' · ' + webLabel(row.weatherSearch) + '</b></td></tr>' +
    '<tr><td>💬 Память</td><td><b>' + n + '</b> ' + pluralMsg(n) + '</td></tr>' +
    '</table><hr>';

  // «Слайдер» размышлений: сегментный ряд — тапнул позицию, активная зелёная
  const effBtn = (v) => ({
    text: (row.effort === v ? '✅ ' : '') + EFFORT_LABELS[v],
    callback: 'set:effort:' + v,
    ...(row.effort === v ? { style: 'success' } : {}),
  });

  // модели — по 2 в ряду (шире; лимит платформы — 8, но 2 = красиво).
  // Restricted-модели (free === false) не показываем: закрыты на стороне duck.ai.
  const accessible = models.filter((m) => m.free !== false);
  const shown = accessible.slice(0, 8);
  const modelBtns = shown.map((m) => ({
    text: (m.id === row.model ? '✅ ' : '') + String(m.name || m.id).slice(0, 22),
    callback: 'set:model:' + m.id,
    ...(m.id === row.model ? { style: 'success' } : {}),
  }));
  const rows = [
    [effBtn('none'), effBtn('low'), effBtn('medium')],               // сегменты «слайдера»
    [{ text: '🌐 Веб-поиск: ' + webLabel(row.webSearch), callback: 'set:web' }], // во всю ширину
    [
      { text: '📰 Новости: ' + webLabel(row.newsSearch), callback: 'set:news' },
      { text: '⛅ Погода: ' + webLabel(row.weatherSearch), callback: 'set:weather' },
    ],
  ];
  for (let i = 0; i < modelBtns.length; i += 2) rows.push(modelBtns.slice(i, i + 2));
  rows.push([{ text: '🧹 Очистить историю', callback: 'set:reset' }]);
  rows.push([{ text: '⬅️ В меню', callback: 'nav:home' }]);
  return { html, rows, media: cardMedia(), row, models };
}

// Обновить карточку настроек на месте (после смены настройки).
export async function refreshCardSilently(chatId, fetchFn) {
  try {
    const s = await settingsHtml(chatId, fetchFn);
    await editOrResend(chatId, s.html, s.rows);
    return true;
  } catch (e) { return false; }
}

// ---------------------------------------------------------------------------
// Plain-text settings — short phrases, matched EXACTLY (whole message),
// so normal conversation never triggers them. Available in private chats.
// ---------------------------------------------------------------------------
function normEffort(v) {
  v = String(v || '').toLowerCase();
  if (/^(выкл|нет|none|0)/.test(v)) return 'none';
  if (/^(низк|low|1)/.test(v)) return 'low';
  if (/^(средн|medium|med|2)/.test(v)) return 'medium';
  return null;
}

function nextEffort(cur) {
  const i = EFFORTS.indexOf(cur);
  return EFFORTS[(i + 1) % EFFORTS.length] || 'low';
}

// Returns { sub, arg } compatible with setSetting, or null.
export function matchTextCommand(raw) {
  const t = String(raw || '').trim().toLowerCase();
  if (!t || t.startsWith('/')) return null;

  // Forget the dialog.
  if (/^(очистить (историю|память|диалог)|сброс(ить историю)?|забудь (всё|все))$/.test(t)) {
    return { sub: 'reset', arg: '' };
  }

  // Reasoning effort: "размышления низкий" | "effort low" | bare = cycle.
  let m = t.match(/^(?:размышления|мышление|effort)\s+(.+)$/);
  if (m) {
    const e = normEffort(m[1]);
    return e ? { sub: 'effort', arg: e } : null;
  }
  if (/^(размышления|мышление)$/.test(t)) return { sub: 'effort', arg: '__cycle__' };

  // Web search: "поиск вкл/выкл" | "web on/off" | bare = toggle.
  m = t.match(/^(?:веб-?поиск|поиск|web)(?:\s+(.+))?$/);
  if (m) {
    const v = (m[1] || '').trim();
    if (!v) return { sub: 'web', arg: '' };
    if (/^(вкл|включить|on|да|true|1)/.test(v)) return { sub: 'web', arg: 'on' };
    if (/^(выкл|выключить|off|нет|false|0)/.test(v)) return { sub: 'web', arg: 'off' };
    return null;
  }

  // News/weather flags: ТОЛЬКО с явным вкл/выкл — голое «погода» это вопрос,
  // он уходит в обычный чат (ниже strict-вариант без toggle).
  for (const [re, sub] of [
    [/^(?:новости|news)\s+(.+)$/, 'news'],
    [/^(?:погод\w*|weather)\s+(.+)$/, 'weather'],
  ]) {
    m = t.match(re);
    if (m) {
      const v = (m[1] || '').trim();
      if (/^(вкл|включить|on|да|true|1)$/i.test(v)) return { sub, arg: 'on' };
      if (/^(выкл|выключить|off|нет|false|0)$/i.test(v)) return { sub, arg: 'off' };
      return null; // «погода в москве» — не настройка
    }
  }

  // Model by id/alias: "модель claude" | "model oss".
  m = t.match(/^(?:модель|model)\s+(.+)$/);
  if (m) return { sub: 'model', arg: m[1].trim() };

  // Bare alias ("claude", "gpt", "клод", …) — exact word only.
  if (ALIASES[t]) return { sub: 'model', arg: t };

  return null;
}

// Match a message against the plain-text grammar and apply it.
// Returns null when the message is not a settings phrase, otherwise
// { sub, res } where res is setSetting's { ok, error?, note? }.
export async function applyTextSetting(chatId, row, raw, fetchFn) {
  const hit = matchTextCommand(raw);
  if (!hit) return null;
  if (hit.sub === 'effort' && hit.arg === '__cycle__') hit.arg = nextEffort(row.effort);
  const res = await setSetting(chatId, row, hit.sub, hit.arg, fetchFn);
  return { sub: hit.sub, res };
}

// ---------------------------------------------------------------------------
// /settings <sub> [arg] — apply one setting (quiet slash fallback).
// Returns { ok, error?, note? }.
// ---------------------------------------------------------------------------
export async function setSetting(chatId, row, sub, arg, fetchFn) {
  const a = String(arg || '').trim();

  if (sub === 'model' || sub === 'модель') {
    if (!a) return { ok: false, error: 'Укажи алиас модели — список в карточке: <code>/settings</code>' };
    let models = null;
    try { models = await listModels(fetchFn); } catch (e) { /* fallback inside */ }
    const id = resolveModel(a, models);
    if (!id) return { ok: false, error: 'Не знаю модель «' + escHtml(a) + '» — глянь список: <code>/settings</code>' };
    const found = (models || []).find((m) => m.id === id);
    if (found && found.free === false) {
      return { ok: false, error: '🔒 ' + modelName(id, models) + ' закрыта на стороне duck.ai — выбери бесплатную' };
    }
    await db.update(chats).set({ model: id }).where(eq(chats.chatId, chatId)).run();
    return { ok: true, note: 'Модель: ' + modelName(id, models) };
  }

  if (sub === 'effort' || sub === 'размышления') {
    const v = a.toLowerCase();
    if (!EFFORTS.includes(v)) {
      return { ok: false, error: 'Размышления: <code>размышления none|low|medium</code>' };
    }
    await db.update(chats).set({ effort: v }).where(eq(chats.chatId, chatId)).run();
    return { ok: true, note: 'Размышления: ' + (EFFORT_LABELS[v] || v) };
  }

  if (sub === 'web' || sub === 'поиск') {
    let next;
    if (!a) next = !row.webSearch;
    else if (/^(on|вкл|включить|true|1)$/i.test(a)) next = true;
    else if (/^(off|выкл|выключить|false|0)$/i.test(a)) next = false;
    else return { ok: false, error: 'Веб-поиск: <code>поиск вкл</code> / <code>поиск выкл</code> (без аргумента — переключить)' };
    await db.update(chats).set({ webSearch: next }).where(eq(chats.chatId, chatId)).run();
    return { ok: true, note: 'Веб-поиск: ' + webLabel(next) };
  }

  // Флаги новостей/погоды: те же нативные тула duck.ai, переключаются
  // кнопкой карточки или фразой «новости вкл» / «погода выкл».
  if (sub === 'news' || sub === 'новости') {
    let next;
    if (!a) next = !row.newsSearch;
    else if (/^(on|вкл|включить|true|1)$/i.test(a)) next = true;
    else if (/^(off|выкл|выключить|false|0)$/i.test(a)) next = false;
    else return { ok: false, error: 'Новости: <code>новости вкл</code> / <code>новости выкл</code>' };
    await db.update(chats).set({ newsSearch: next }).where(eq(chats.chatId, chatId)).run();
    return { ok: true, note: '📰 Новости: ' + webLabel(next) };
  }

  if (sub === 'weather' || sub === 'погода') {
    let next;
    if (!a) next = !row.weatherSearch;
    else if (/^(on|вкл|включить|true|1)$/i.test(a)) next = true;
    else if (/^(off|выкл|выключить|false|0)$/i.test(a)) next = false;
    else return { ok: false, error: 'Погода: <code>погода вкл</code> / <code>погода выкл</code>' };
    await db.update(chats).set({ weatherSearch: next }).where(eq(chats.chatId, chatId)).run();
    return { ok: true, note: '⛅ Погода: ' + webLabel(next) };
  }

  if (sub === 'reset' || sub === 'сброс') {
    // сброс — вся история чата, все топики (нативные топики не удаляем)
    await db.delete(messages).where(eq(messages.chatId, chatId)).run();
    return { ok: true, note: '🧹 История очищена (во всех топиках)' };
  }

  return { ok: false, error: 'Не понимаю <code>/settings ' + escHtml(sub) + '</code>. Умею: model, effort, web, news, weather, reset' };
}
