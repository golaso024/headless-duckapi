// memory.js — долговременная память чата: один memory.md на чат (config kv).
// Инъекция в системный промпт, скачивание документом, загрузка .md/.txt от юзера.
import { db } from 'sdk';
import { eq } from 'sdk/db';
import { config } from '../schema.js';

const KEY = (chatId) => 'memory_md:' + chatId;
export const MEMORY_MAX = 60000; // символов — потолок хранения (инъекция режется отдельно)

export async function getMemory(chatId) {
  try {
    const r = await db.select().from(config).where(eq(config.key, KEY(chatId))).get();
    return r && r.value ? String(r.value) : '';
  } catch (e) { return ''; }
}

export async function setMemory(chatId, text) {
  const t = String(text || '');
  await db.delete(config).where(eq(config.key, KEY(chatId))).run();
  if (t.trim()) await db.insert(config).values({ key: KEY(chatId), value: t.slice(0, MEMORY_MAX) }).run();
}

// Кусок для системного промпта (потолок хранения 60K, инъекция режется отдельно)
export function memoryForPrompt(mem) {
  if (!mem) return '';
  return '\n\nLong-term user memory (memory.md) — respect it and use when relevant:\n' + mem.slice(0, 12000);
}
