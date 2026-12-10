// tools.js — ReAct-инструменты «мини-агента»: calc / time / url / файлы.
// duck.ai не даёт кастомный tool-calling — цикл делает бот:
// тихий проход с toolsSpec → JSON {"tool":...} → runTool здесь → стрим-проход с <tool_result>.
// Whitelist-подход: исполняем только наши функции, никаких eval'ов пользовательских строк
// (в calc запрещены буквы — инъекция невозможна).

import { db } from 'sdk';
import { eq } from 'sdk/db';
import { config } from '../schema.js';
import { getMemory, setMemory } from './memory.js';
import { createTask, listTasks, parseWhen, humanWhen, nextDailyAt } from './scheduler.js';

export const TOOL_NAMES = ['calc', 'time', 'url', 'write_file', 'read_file', 'list_files', 'schedule_task', 'list_tasks'];

// Хранилище файлов чата: один kv `files:<chatId>` = JSON { имя: {content, at} }
const FILES_KEY = (chatId) => 'files:' + chatId;
const MAX_FILE = 20 * 1024;   // 20 КБ на файл
const MAX_FILES = 20;

function safeName(name) {
  const n = String(name || '').trim();
  if (!/^[\wа-яА-ЯёЁ .\-]{1,40}$/.test(n)) return null;
  return n;
}

async function filesLoad(chatId) {
  const r = await db.select().from(config).where(eq(config.key, FILES_KEY(chatId))).get();
  try { return r && r.value ? JSON.parse(r.value) : {}; } catch (e) { return {}; }
}

// Для настроек: список файлов чата (имя → {content, at})
export async function filesList(chatId) {
  return await filesLoad(chatId);
}

// Сохранить файл чата из внешнего пути (аплоад документом). memory.md → долговременная память.
export async function saveChatFile(chatId, name, content) {
  const n = safeName(name);
  if (!n) return { ok: false, error: 'имя файла — буквы/цифры/._- до 40 символов' };
  if (String(content || '').length > MAX_FILE) return { ok: false, error: 'файл больше 20 КБ' };
  if (n === 'memory.md') { await setMemory(chatId, content); return { ok: true, where: 'memory.md' }; }
  const files = await filesLoad(chatId);
  if (!(n in files) && Object.keys(files).length >= MAX_FILES) return { ok: false, error: 'больше ' + MAX_FILES + ' файлов' };
  files[n] = { content: String(content || ''), at: Math.floor(Date.now() / 1000) };
  await filesSave(chatId, files);
  return { ok: true, where: n };
}

async function filesSave(chatId, files) {
  await db.delete(config).where(eq(config.key, FILES_KEY(chatId))).run();
  await db.insert(config).values({ key: FILES_KEY(chatId), value: JSON.stringify(files) }).run();
}

// Текст для системного промпта тихого прохода
export function toolsSpec() {
  return [
    '',
    'TOOLS AVAILABLE — reply ONLY with a single JSON object when you need one:',
    '{"tool":"calc","args":{"expr":"digits and + - * / ( ) % ^ only"}} — exact arithmetic;',
    '{"tool":"time","args":{}} — current date/time;',
    '{"tool":"url","args":{"url":"https://..."}} — fetch web page text;',
    '{"tool":"write_file","args":{"name":"notes.md","content":"..."}} — save text into the bot\'s internal notes storage (a normal, allowed bot feature; nothing is written to the user\'s device). memory.md is the user\'s long-term memory — it is injected into your context every message;',
    '{"tool":"read_file","args":{"name":"notes.md"}} — read a saved file;',
    '{"tool":"list_files","args":{}} — list saved files.',
    '{"tool":"schedule_task","args":{"title":"Утренний дайджест","prompt":"что присылать","when":"daily 7"}} — schedule the bot to proactively send a message to THIS chat: when "daily H" (H = hour 0-23, MSK) repeats every day, or "YYYY-MM-DD HH:MM" (or "DD.MM HH:MM") is a ONE-TIME deferred message at that moment. Use when the user asks for reminders, daily digests/news, or deferred delivery;',
    '{"tool":"list_tasks","args":{}} — list scheduled tasks of this chat with their schedule and status.',
    'If no tool is needed, reply ONLY {"answer":true}. Never wrap the JSON in text or code fences.',
  ].join('\n');
}

// Разбор ответа тихого прохода: {tool,args} | {answer:true} | null (обычный текст)
export function parseToolCall(text) {
  let s = String(text || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let obj;
  try { obj = JSON.parse(s.slice(start, end + 1)); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (obj.answer !== undefined) return { answer: true, text: typeof obj.answer === 'string' ? obj.answer : '' };
  if (typeof obj.tool !== 'string' || !TOOL_NAMES.includes(obj.tool)) return null;
  const args = (obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)) ? obj.args : {};
  return { tool: obj.tool, args };
}

// 🧮 калькулятор: только цифры/операторы — буквы отсечены whitelist'ом
function toolCalc(expr) {
  const e = String(expr || '');
  if (!e.trim()) return 'ошибка: пустое выражение';
  if (!/^[0-9+\-*/().,%\s^]+$/.test(e)) return 'ошибка: в выражении запрещённые символы (нужны только цифры и + - * / ( ) % ^)';
  let js = e.replace(/\^/g, '**').replace(/,/g, '.').replace(/\/{2,}/g, '/');
  try {
    const val = Function('"use strict"; return (' + js + ')')();
    if (typeof val !== 'number' || !isFinite(val)) return 'ошибка: результат не конечное число';
    return String(Math.round(val * 1e10) / 1e10);
  } catch (err) {
    return 'ошибка вычисления: ' + String(err && err.message ? err.message : err).slice(0, 100);
  }
}

// 🕐 время
function toolTime() {
  const now = new Date();
  const msk = new Date(now.getTime() + 3 * 3600 * 1000);
  const fmt = (d) => d.toISOString().replace('T', ' ').slice(0, 19);
  return 'UTC: ' + fmt(now) + ' | МСК: ' + fmt(msk) + ' | unix: ' + Math.floor(now.getTime() / 1000);
}

// 🌐 URL-фетчер: страница → чистый текст для модели
async function toolUrl(args, fetchFn) {
  const u = String((args && args.url) || '').trim();
  if (!/^https?:\/\//i.test(u)) return 'ошибка: нужен http(s) URL';
  try {
    const res = await (fetchFn || fetch)(u, {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', accept: 'text/html,application/json,text/plain' },
    });
    const ct = res.headers.get('content-type') || '';
    if (!/text|html|json|xml|markdown/i.test(ct)) return 'не смог открыть: не текстовый контент (' + ct.slice(0, 60) + ')';
    const raw = await res.text();
    const text = raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return 'страница пустая после вычистки разметки';
    return 'HTTP ' + res.status + ' (' + u.slice(0, 120) + '):\n' + text.slice(0, 4000);
  } catch (e) {
    return 'не смог открыть ' + u.slice(0, 120) + ': ' + String((e && e.message) || e).slice(0, 120);
  }
}

export async function runTool(name, args, fetchFn, ctx) {
  const chatId = ctx && ctx.chatId;
  try {
    if (name === 'calc') return toolCalc(args && args.expr);
    if (name === 'time') return toolTime();
    if (name === 'url') return await toolUrl(args, fetchFn);

    // ── файловые тула (фаза 2): flat-хранилище per-chat, memory.md = долговременная память ──
    if (name === 'write_file' && chatId) {
      const n = safeName(args && args.name);
      if (!n) return 'ошибка: имя файла — буквы/цифры/._- до 40 символов, без слэшей';
      const content = String((args && args.content) || '');
      if (content.length > MAX_FILE) return 'ошибка: файл больше 20 КБ';
      if (n === 'memory.md') { await setMemory(chatId, content); return 'сохранено в memory.md (' + content.length + ' симв.) — это моя долговременная память о пользователе'; }
      const files = await filesLoad(chatId);
      if (!(n in files) && Object.keys(files).length >= MAX_FILES) return 'ошибка: больше ' + MAX_FILES + ' файлов — попроси пользователя удалить старые';
      files[n] = { content, at: Math.floor(Date.now() / 1000) };
      await filesSave(chatId, files);
      return 'файл "' + n + '" сохранён (' + content.length + ' симв.)';
    }
    if (name === 'read_file' && chatId) {
      const n = safeName(args && args.name);
      if (!n) return 'ошибка: некорректное имя файла';
      if (n === 'memory.md') return (await getMemory(chatId)) || 'memory.md пуст';
      const files = await filesLoad(chatId);
      return files[n] ? files[n].content : 'файл "' + n + '" не найден. Доступны: ' + (Object.keys(files).join(', ') || 'нет файлов');
    }
    if (name === 'list_files' && chatId) {
      const files = await filesLoad(chatId);
      const names = Object.keys(files);
      if (!names.length) return 'файлов нет (memory.md не считается — он всегда в моём контексте)';
      return names.map((n) => '• ' + n + ' — ' + files[n].content.length + ' симв.').join('\n');
    }

    // ── планировщик (фаза 3): дайджесты и отложенные сообщения, только личный чат ──
    if (name === 'schedule_task') {
      if (!ctx || !ctx.isPrivate) return 'ошибка: задачи работают только в личном чате с ботом';
      const when = parseWhen(args && args.when);
      if (!when) return 'ошибка: when — "daily 7" (ежедневно в 07:00 МСК) или дата "YYYY-MM-DD HH:MM" / "DD.MM HH:MM" (МСК, в будущем)';
      const res = await createTask(chatId, {
        emoji: (args && args.emoji) || '⏰',
        title: args && args.title,
        prompt: args && args.prompt,
        schedule: when.schedule,
        hour: when.hour,
        nextRunAt: when.nextRunAt,
      });
      if (!res.ok) return 'не вышло: ' + res.error;
      const w = when.schedule === 'daily'
        ? 'ежедневно в ' + String(when.hour).padStart(2, '0') + ':00 МСК (следующий запуск: ' + new Date(nextDailyAt(when.hour) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC)'
        : 'однократно, доставка запланирована';
      return 'задача «' + String(args.title).slice(0, 40) + '» создана: ' + w + '. Управление — 🧩 Скиллы.';
    }
    if (name === 'list_tasks') {
      if (!ctx || !ctx.isPrivate) return 'ошибка: задачи работают только в личном чате с ботом';
      const list = await listTasks(chatId);
      if (!list.length) return 'задач нет. Могу создать: скажи словами или кнопкой 🧩 Скиллы';
      return list.map((t) => '• ' + t.emoji + ' ' + t.title + ' — ' + humanWhen(t) + ' (' + (t.enabled ? 'вкл' : 'выкл') + ')').join('\n');
    }
    return 'неизвестный инструмент: ' + name;
  } catch (e) {
    return 'ошибка инструмента: ' + String((e && e.message) || e).slice(0, 120);
  }
}
