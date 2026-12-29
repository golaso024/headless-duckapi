// settings.js — shared per-chat settings helpers used by handlers/message,
// handlers/callback_query and the Mini App endpoints, so every surface
// (commands, buttons, Mini App) shows and changes settings the same way.
import { api, db } from 'sdk';
import { eq, desc } from 'sdk/db';
import { chats, messages } from '../schema.js';
import { getModels } from '../../../core/duckai.js';
import { mainKeyboard, escHtml } from './reply.js';

export const DEFAULT_MODEL = 'gpt-5.4-mini';
export const EFFORTS = ['none', 'low', 'medium'];
export const EFFORT_LABELS = { none: 'Выкл', low: 'Низкий', medium: 'Средний' };

// Display names when the live duck.ai model list is unreachable.
// Живой список сверён с API 2026-12-11 (проба с VPS): gpt-6-luna вернулся в
// free-список, terras/sols переименованы duck.ai (декабрь 2026); restricted-
// модели API помечает free=false — видны, но закрыты (404 ERR_MODEL_RESTRICTED).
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
// только когда duck.ai недоступен И живой список ни разу не загрузился.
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

// Модели, снятые duck.ai: чаты с ними в настройках тихо переезжают на
// преемника (синхронизировано с облачной карточкой settings.js).
export const LEGACY_MODEL_MAP = {
  'claude-haiku-4-5': 'claude-haiku-5-5',
  'gpt-5.6-terra': 'gpt-6.1-terra',
  'gpt-5.6-sol': 'gpt-6.2-sol',
};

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

// Live model list, falling back to the static one.
export async function listModels(fetchFn) {
  try {
    const models = await getModels(fetchFn);
    if (models && models.length > 0) return models;
  } catch (e) { /* offline / rate-limited */ }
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

// ---------------------------------------------------------------------------
// Inline keyboards (radio style, like Telegram's own pickers)
// ---------------------------------------------------------------------------
export function effortInline(current) {
  const mark = (v) => (v === current ? '◉' : '○');
  return { inline_keyboard: [
    [{ text: mark('none') + ' Выкл', callback_data: 'effort:none' }],
    [{ text: mark('low') + ' Низкий', callback_data: 'effort:low' }],
    [{ text: mark('medium') + ' Средний', callback_data: 'effort:medium' }],
    [{ text: '✕ Закрыть', callback_data: 'effort:close' }],
  ] };
}

export function modelsInline(models, currentId) {
  return { inline_keyboard: models.map((m) => ([{
    text: (m.free === false ? '🔒 ' : '') + m.name + (m.id === currentId ? '  ✅' : ''),
    callback_data: 'model:' + m.id,
  }])).concat([[{ text: '✕ Закрыть', callback_data: 'model:close' }]]) };
}

export function settingsInline() {
  return { inline_keyboard: [
    [{ text: '🤖 Модель', callback_data: 'settings:models' }, { text: '🧠 Размышления', callback_data: 'settings:effort' }],
    [{ text: '🌐 Поиск', callback_data: 'settings:web' }, { text: '🧹 Очистить', callback_data: 'settings:reset' }],
    [{ text: '✕ Закрыть', callback_data: 'settings:close' }],
  ] };
}

// ---------------------------------------------------------------------------
// Settings screen (text + keyboard)
// ---------------------------------------------------------------------------
export async function renderSettings(chatId, fetchFn) {
  const row = await getChatRow(chatId);
  const n = await historyCount(chatId);
  let models = null;
  try { models = await listModels(fetchFn); } catch (e) { /* static fallback inside */ }
  const text = [
    '⚙️ <b>Настройки</b>',
    '',
    '🤖 Модель: <b>' + escHtml(modelName(row.model, models)) + '</b>',
    '🧠 Размышления: <b>' + (EFFORT_LABELS[row.effort] || row.effort) + '</b>',
    '🌐 Веб-поиск: <b>' + webLabel(row.webSearch) + '</b>',
    '💬 Сообщений в истории: <b>' + n + '</b>',
  ].join('\n');
  return { row, models, text, keyboard: settingsInline() };
}

// The persistent reply keyboard labels are live; after any change made from
// an inline message we refresh it with a send-and-delete (the keyboard stays).
export async function refreshReplyKeyboard(chatId, row) {
  let m = null;
  try {
    m = await api.sendMessage({ chat_id: chatId, text: '⠀', reply_markup: mainKeyboard(row) });
  } catch (e) { return; }
  try { await api.deleteMessage({ chat_id: chatId, message_id: m.message_id }); } catch (e) { /* keep */ }
}
