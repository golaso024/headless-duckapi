// threads.js — виртуальные чаты (топики) внутри бота: активный тред per-chat (kv),
// список/создание/удаление. Тред 0 = «Общий», существует неявно и не удаляется.
// (Рев 79: откат нативных топиков Bot API 9.3/9.4 — UX не зашёл, вернули
// виртуальные треды; вся логика нативных message_thread_id убрана.)
import { db } from 'sdk';
import { eq, and, desc } from 'sdk/db';
import { threads, messages, config } from '../schema.js';

const ACTIVE_KEY = (chatId) => 'active_thread:' + chatId;

export async function getActiveThread(chatId) {
  try {
    const r = await db.select().from(config).where(eq(config.key, ACTIVE_KEY(chatId))).get();
    const id = r ? parseInt(r.value, 10) : 0;
    return Number.isFinite(id) && id > 0 ? id : 0;
  } catch (e) { return 0; }
}

export async function setActiveThread(chatId, id) {
  const key = ACTIVE_KEY(chatId);
  await db.delete(config).where(eq(config.key, key)).run();
  if (id) await db.insert(config).values({ key, value: String(id) }).run();
}

export async function listThreads(chatId) {
  const rows = await db.select().from(threads).where(eq(threads.chatId, chatId)).orderBy(desc(threads.id)).all();
  return rows.map((t) => ({ id: t.id, title: t.title }));
}

export async function createThread(chatId, title) {
  await db.insert(threads).values({ chatId, title }).run();
  const rows = await db.select().from(threads).where(eq(threads.chatId, chatId)).orderBy(desc(threads.id)).limit(1).all();
  return rows[0] ? rows[0].id : 0;
}

export async function touchThread(chatId, id) {
  if (!id) return;
  try {
    await db.update(threads).set({ lastActive: new Date() })
      .where(and(eq(threads.chatId, chatId), eq(threads.id, id))).run();
  } catch (e) { /* косметика */ }
}

export async function deleteThread(chatId, id) {
  if (!id) return false; // «Общий» не удаляется
  await db.delete(messages).where(and(eq(messages.chatId, chatId), eq(messages.threadId, id))).run();
  await db.delete(threads).where(and(eq(threads.chatId, chatId), eq(threads.id, id))).run();
  if (await getActiveThread(chatId) === id) await setActiveThread(chatId, 0);
  return true;
}
