// scheduler.js — задачи-скиллы: ежедневные дайджесты и отложенные сообщения.
// Изолят живёт один апдейт, таймеров на платформе нет — бот будится внешним
// /tick (cron на VPS шлёт сообщение владельца; пропущенные запуски догоняются
// при следующем тике, catch-up). Один запуск задачи = 1 вызов duck.ai,
// поэтому лимиты: 2 задачи на чат, 40 на бота, максимум 3 задач за один тик.
import { db, fetch as sdkFetch } from 'sdk';
import { eq, and } from 'sdk/db';
import { tasks, config as configTable } from '../schema.js';
import { chat as duckChat } from './duckai.js';
import { mdToRich, escHtml } from './reply.js';
import { sendCard } from './rich.js';
import { getChatRow } from './settings.js';
import { makeDuckStats } from './metrics.js';

// L2-стор токена duck.ai (тот же, что в handlers/message.js, копия ради
// отсутствия цикла импортов): решённый челлендж переживает рестарты изолята.
const duckStore = {
  async get(key) {
    const row = await db.select().from(configTable).where(eq(configTable.key, key)).get();
    return row ? row.value : null;
  },
  async set(key, value) {
    await db.delete(configTable).where(eq(configTable.key, key)).run();
    if (value != null) await db.insert(configTable).values({ key, value }).run();
  },
};

export const MAX_TASKS_PER_CHAT = 2;
export const MAX_TASKS_GLOBAL = 40;
const MAX_PER_TICK = 3;
const MSK = 3 * 3600 * 1000;

function nowUnix() { return Math.floor(Date.now() / 1000); }
function todayStr() { return new Date().toISOString().slice(0, 10); }

// Следующий запуск ежедневной задачи: hour по МСК → unix-секунды.
export function nextDailyAt(hour) {
  const h = Math.max(0, Math.min(23, Number(hour) || 0));
  const msk = new Date(Date.now() + MSK);
  const base = Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(), h) - MSK;
  const at = base > Date.now() ? base : base + 86400000;
  return Math.floor(at / 1000);
}

// Парсер «когда»: 'daily 7' / 'ежедневно 21' → {schedule:'daily',hour};
// '2026-11-25 09:00' / '25.11 09:00' (МСК) → {schedule:'once',nextRunAt}.
// null — не поняли. Даты в прошлом → на следующий год для 'DD.MM'.
export function parseWhen(s) {
  const t = String(s || '').trim().toLowerCase();
  let m = t.match(/^(?:daily|ежедневн\w*|каждый день)\s+(\d{1,2})(?::(\d{2}))?$/);
  if (m) {
    const h = Number(m[1]);
    if (h > 23 || (m[2] && Number(m[2]) !== 0)) return null;
    return { schedule: 'daily', hour: h };
  }
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{1,2}):(\d{2}))?$/);
  if (m) {
    const at = Math.floor((Date.UTC(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 9, m[5] ? +m[5] : 0) - MSK) / 1000);
    if (!isFinite(at) || at <= nowUnix()) return null;
    return { schedule: 'once', nextRunAt: at };
  }
  m = t.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (m) {
    const now = new Date();
    let y = m[3] ? Number(m[3]) : now.getUTCFullYear();
    if (y < 100) y += 2000;
    const at = Math.floor((Date.UTC(y, +m[2] - 1, +m[1], m[4] ? +m[4] : 9, m[5] ? +m[5] : 0) - MSK) / 1000);
    if (!isFinite(at)) return null;
    if (at <= nowUnix() && !m[3]) {
      const next = Math.floor((Date.UTC(y + 1, +m[2] - 1, +m[1], m[4] ? +m[4] : 9, m[5] ? +m[5] : 0) - MSK) / 1000);
      return { schedule: 'once', nextRunAt: next };
    }
    if (at <= nowUnix()) return null;
    return { schedule: 'once', nextRunAt: at };
  }
  return null;
}

// Готовые пресеты (кнопки на карточке Скиллов): {key, emoji, title, prompt, hour, flags}
export const PRESETS = {
  digest: {
    emoji: '🌅', title: 'Утренний дайджест', hour: 7,
    prompt: 'Составь короткий утренний дайджест: погода в Москве на день и топ-новости за сутки по технологиям и ИИ. Кратко и по делу, для каждой новости — источник.',
    flags: { webSearch: true, newsSearch: true, weatherSearch: true },
  },
  news: {
    emoji: '📰', title: 'Новости утра', hour: 8,
    prompt: 'Собери топ-5 новостей за сутки по технологиям, ИИ и разработке. Одна строка на новость, в конце источники.',
    flags: { webSearch: true, newsSearch: true, weatherSearch: false },
  },
};

export function humanWhen(t) {
  if (t.schedule === 'daily') {
    return 'ежедневно в ' + String(t.hour != null ? t.hour : 7).padStart(2, '0') + ':00 МСК';
  }
  const d = new Date((t.nextRunAt || 0) * 1000 + MSK);
  return 'однократно ' + d.toISOString().slice(0, 10).replace(/^0/, '') + ' ' + d.toISOString().slice(11, 16) + ' МСК';
}

export async function listTasks(chatId) {
  return (await db.select().from(tasks).where(eq(tasks.chatId, chatId)).all())
    .sort((a, b) => (a.nextRunAt || 0) - (b.nextRunAt || 0));
}

export async function createTask(chatId, spec) {
  const s = spec || {};
  if (!s.title || !String(s.title).trim()) return { ok: false, error: 'нужно название задачи' };
  if (!s.prompt || !String(s.prompt).trim()) return { ok: false, error: 'нужно описание, что присылать' };
  const mine = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.chatId, chatId)).all();
  if (mine.length >= MAX_TASKS_PER_CHAT) {
    return { ok: false, error: 'лимит — ' + MAX_TASKS_PER_CHAT + ' задачи на чат. Удали старую в 🧩 Скиллах' };
  }
  const all = await db.select({ id: tasks.id }).from(tasks).all();
  if (all.length >= MAX_TASKS_GLOBAL) {
    return { ok: false, error: 'лимит задач бота исчерпан — попробуй позже' };
  }
  const row = {
    chatId,
    emoji: String(s.emoji || '🌅').slice(0, 4),
    title: String(s.title).trim().slice(0, 60),
    prompt: String(s.prompt).trim().slice(0, 600),
    schedule: s.schedule === 'once' ? 'once' : 'daily',
    hour: s.schedule === 'once' ? null : Math.max(0, Math.min(23, Number(s.hour) || 7)),
    nextRunAt: s.schedule === 'once' ? Number(s.nextRunAt) || nowUnix() + 60 : nextDailyAt(s.hour),
    enabled: true,
    webSearch: !!(s.flags && s.flags.webSearch) || !!s.webSearch,
    newsSearch: !!(s.flags && s.flags.newsSearch) || !!s.newsSearch,
    weatherSearch: !!(s.flags && s.flags.weatherSearch) || !!s.weatherSearch,
  };
  const res = await db.insert(tasks).values(row).run();
  return { ok: true };
}

export async function setTaskEnabled(chatId, id, enabled) {
  await db.update(tasks).set({ enabled: !!enabled }).where(and(eq(tasks.chatId, chatId), eq(tasks.id, id))).run();
}

export async function deleteTask(chatId, id) {
  await db.delete(tasks).where(and(eq(tasks.chatId, chatId), eq(tasks.id, id))).run();
}

// ── выполнение ──────────────────────────────────────────────────────────────

// Один запуск: 1 вызов duck.ai (с флажками тулов задачи) → rich-карточка.
// Без истории и без ReAct-тулов: чистый композ дайджеста.
// Экспорт: ручной пуск по кнопке «🔄 Сейчас» (расписание задачи не трогаем).
export async function runTask(t, opts = {}) {
  const row = await getChatRow(t.chatId);
  const sys = {
    role: 'user',
    content: 'You are the digest composer inside a Telegram bot (DuckAI). Today is ' + todayStr() + '. ' +
      'Write the requested digest in Russian for a Telegram rich message. Markdown is fully rendered: ' +
      'h3 heading with an emoji, short lines, compact lists; use TABLES for data. ' +
      'When you used web/news search, append source footnotes: mark facts [^1] and define them as [^1]: Site — https://... ' +
      'Keep it under 1500 characters. No preamble («Конечно», «Вот») — сразу заголовок.',
  };
  const usr = { role: 'user', content: 'Задача «' + t.title + '»: ' + t.prompt };
  let text;
  try {
    const out = await duckChat({
      model: row.model, effort: 'none',
      webSearch: !!t.webSearch, newsSearch: !!t.newsSearch, weatherSearch: !!t.weatherSearch,
      messages: [sys, usr], fetchFn: sdkFetch, store: duckStore, stats: makeDuckStats(),
    });
    text = typeof out === 'string' ? out : (out && out.text) || '';
  } catch (e) {
    text = '';
    console.warn('[task] compose failed:', e && e.message ? e.message : e);
  }
  if (!text.trim()) text = '⚠️ Не удалось составить дайджест (duck.ai не ответил). Попробую в следующий раз.';
  const html = mdToRich(text.trim()) +
    '<tg-footer>' + escHtml(t.emoji + ' ' + t.title + ' · ' + humanWhen(t)) + '</tg-footer>';
  const rows = [[
    { text: '⏸ Выключить', callback: 'task:off:' + t.id },
    { text: '🧩 Скиллы', callback: 'sk:new' },
  ]];
  // noRef: дайджест — отдельное сообщение и НЕ перехватывает роль «живой
  // карточки» чата, иначе «В меню» со старой карточки затирает дайджест.
  await sendCard(t.chatId, html, rows, { noRef: true });
}

// Выполнить созревшие задачи. chatId задан → только этот чат (пинок от юзера);
// chatId не задан → глобальный обход, максимум MAX_PER_TICK за раз (догонят
// следующие тики). Возвращает {ran, left}.
export async function runDueTasks(chatId) {
  const now = nowUnix();
  const dueBase = chatId
    ? await db.select().from(tasks).where(and(eq(tasks.chatId, chatId), eq(tasks.enabled, true))).all()
    : await db.select().from(tasks).where(eq(tasks.enabled, true)).all();
  const due = dueBase.filter((t) => t.nextRunAt && t.nextRunAt <= now).slice(0, chatId ? dueBase.length : MAX_PER_TICK);
  for (const t of due) {
    try {
      await runTask(t);
    } catch (e) {
      console.warn('[task] run failed #' + t.id + ':', e && e.message ? e.message : e);
    }
    if (t.schedule === 'daily') {
      await db.update(tasks).set({ nextRunAt: nextDailyAt(t.hour || 7), lastRunAt: now }).where(eq(tasks.id, t.id)).run();
    } else {
      await db.update(tasks).set({ enabled: false, lastRunAt: now }).where(eq(tasks.id, t.id)).run();
    }
  }
  const left = chatId ? 0 : Math.max(0, dueBase.filter((t) => t.nextRunAt && t.nextRunAt <= now).length - due.length);
  return { ran: due.length, left };
}
