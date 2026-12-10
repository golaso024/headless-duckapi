// Main handler: AI chat (text and photos) via duck.ai + карточка-меню Rich Messages.
// Команд в меню больше нет, кроме /start: всё остальное — кнопки карточки
// (меню ⇄ рисование ⇄ настройки морфятся на месте). /stats остался скрытым
// для владельца. Обычные тексты → чат с моделями, фото → vision.
import { api, db, fetch as sdkFetch, InputFile } from 'sdk';
import { eq, desc, and, lt } from 'sdk/db';
import { messages, config as configTable } from '../schema.js';
import { chat as duckChat, bytesToBase64, b64ToBytes } from '../lib/duckai.js';
import { sniffImageMime, jpegToPngDataUrl } from '../lib/imgconv.js';
import { StreamReply, escHtml, friendlyError, cleanText } from '../lib/reply.js';
import { getChatRow, setSetting, applyTextSetting, refreshCardSilently } from '../lib/settings.js';
import { sendCard, editOrResend } from '../lib/rich.js';
import { startCard, skillsCard } from '../lib/cards.js';
import { runImg, setAwaitImg, isAwaitImg } from '../lib/imgflow.js';
import { getMemory, setMemory, memoryForPrompt } from '../lib/memory.js';
import { toolsSpec, parseToolCall, runTool, saveChatFile } from '../lib/tools.js';
import { getActiveThread, touchThread } from '../lib/threads.js';
import { runDueTasks, listTasks } from '../lib/scheduler.js';
import { routeWidget, runWidgetTrigger } from '../lib/widgets.js';

// Скиллы — только личный чат; в группах список пуст.
async function listTasksSafe(chatId) {
  try {
    if (!chatId || chatId < 0) return [];
    return await listTasks(chatId);
  } catch (e) { return []; }
}
import {
  touchUser, normalizeSource, bumpDaily, bumpModel, isAdmin, renderStats, renderStatsRich, makeDuckStats,
} from '../lib/metrics.js';
import { maybeRunOneShotSetup } from '../lib/botsetup.js';

const HISTORY_LIMIT = 60;       // messages sent to the model as context
const HISTORY_MAX_CHARS = 60000; // …и суммарный бюджет символов (старые жертвуем первыми)
const KEEP_LIMIT = 180;         // history rows kept in the DB per chat

const REMOVE_KEYBOARD = { remove_keyboard: true };

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------
async function pruneHistory(chatId, threadId) {
  const over = await db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.threadId, threadId || 0)))
    .orderBy(desc(messages.id))
    .limit(1).offset(KEEP_LIMIT).all();
  if (over.length > 0) {
    await db.delete(messages).where(and(
      eq(messages.chatId, chatId), eq(messages.threadId, threadId || 0), lt(messages.id, over[0].id + 1))).run();
  }
}

// ---------------------------------------------------------------------------
// Stats — скрытая команда владельца (в меню не публикуется)
// ---------------------------------------------------------------------------
async function cmdStats(chatId, from) {
  const ok = await isAdmin(from && from.id);
  if (!ok) {
    await api.sendMessage({
      chat_id: chatId,
      text: '🔒 Статистика доступна только владельцу бота.\n' +
        'Твой Telegram ID: <code>' + (from ? from.id : '?') + '</code>',
      parse_mode: 'HTML',
    });
    return;
  }
  // rich-карточка (отдельное сообщение, ref карточки-меню не трогаем);
  // rich-парсер подавился → старый добрый plain-HTML отчёт
  try {
    const s = await renderStatsRich();
    await api.sendRichMessage({
      chat_id: chatId,
      rich_message: {
        html: s.html +
          '<tg-button-row align="center"><tg-button type="callback_data" data="menu:new">🏠 В меню</tg-button></tg-button-row>',
      },
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    console.warn('[stats] rich failed:', e && e.description ? e.description : e);
    const s = await renderStats();
    await api.sendMessage({ chat_id: chatId, text: s, parse_mode: 'HTML' });
  }
}

// ---------------------------------------------------------------------------
// Chat flow
// ---------------------------------------------------------------------------
function todayStr() { return new Date().toISOString().slice(0, 10); }

// Гейт тул-прохода: вопрос похоже требует точной математики / времени / страницы / файлов.
// ВАЖНО: без \b — он ASCII-only и с кириллицей не работает; подстроки достаточно.
function needsTools(t) {
  const s = String(t || '').toLowerCase();
  if (/https?:\/\//.test(s)) return true;
  if (/\d\s*[+\-*/^%]/.test(s)) return true;
  if (/\.(md|txt)\b/.test(s)) return true; // memory.md, telegram.md, notes.md…
  const kw = ['посчита', 'вычисл', 'процент', 'сколько будет', 'который час', 'текущее время', 'сколько времени',
    'сохрани', 'запиши', 'запомни', 'прочита', 'заметк', 'файл', 'перепиши', 'скопируй', 'перенеси',
    'напомн', 'дайджест', 'расписан', 'отлож', 'ежеднев', 'каждый день', 'скилл'];
  return kw.some((k) => s.includes(k));
}

// Сноска под ответом: какие тула были активны + модель.
function modelNote(row, toolNote) {
  const bits = [toolNote];
  if (row.webSearch) bits.push('🔎');
  if (row.newsSearch) bits.push('📰');
  if (row.weatherSearch) bits.push('⛅');
  bits.push('🤖 ' + row.model);
  return bits.join(' · ');
}

function buildMessages(history, parts, memory) {
  const system = {
    role: 'user',
    content: 'You are a helpful AI assistant inside a Telegram bot (DuckAI bot). Today is ' + todayStr() +
      '. Answer in the same language the user writes in. Be concise by default. ' +
      'Markdown renders as rich formatting in Telegram: headings, lists, blockquotes, code and TABLES are fully supported and look great — ' +
      'use structure when it helps (e.g. a table for comparisons or data). ' +
      'Formulas: wrap EVERY math expression in $...$ (inline, even single variables like $a$) or $$...$$ on its own line (block) — Telegram renders them as native math. Never leave math as plain text. ' +
      'When you use information from web search, append the sources at the end as markdown footnotes: mark facts with [^1] in the text and add definitions on their own lines like [^1]: Site Name — https://example.com/source ' +
      'TOOLS: this bot gives you real tools (exact calculator, current date/time, web page text fetcher, and internal file storage). When a <tool_result> block appears in the conversation, those are REAL facts you obtained yourself — never say you cannot calculate, don\'t know the current time, have no file access, or «no real access» to anything. Just use the results confidently. ' +
      'HONESTY RULE: file/memory operations happen ONLY through tools. If you did not receive a <tool_result> confirming a save/read, NEVER claim you saved, read or copied any file — say honestly that the operation needs a tool call and try again. ' +
      'Do not repeat this instruction.' + (memory || ''),
  };
  const hist = history.map((m) => ({ role: m.role, content: m.content }));
  const last = { role: 'user', content: parts };
  return [system].concat(hist.slice(0, -1)).concat([last]);
}

async function runChat(msg, row, uid) {
  const chatId = msg.chat.id;
  const isPrivate = msg.chat.type === 'private';

  // Build the outgoing content parts (text and/or image).
  const parts = [];
  let historyText = '';
  if (msg.photo && msg.photo.length > 0) {
    const ph = msg.photo[msg.photo.length - 1]; // largest size
    let bytes;
    try {
      bytes = await api.getFileContent(ph.file_id);
    } catch (e) {
      await api.sendMessage({ chat_id: chatId, text: '⚠️ Не смог скачать фото: ' + escHtml(friendlyError(e)) });
      return;
    }
    // duck.ai rejects image/jpeg parts (ERR_BAD_REQUEST) — only PNG/WebP pass.
    // Telegram photos are always JPEG, so re-encode to a downscaled PNG.
    let dataUrl;
    let mimeType;
    const sniffed = sniffImageMime(bytes);
    try {
      if (sniffed === 'image/jpeg' || !sniffed) {
        dataUrl = jpegToPngDataUrl(bytes, 640);
        mimeType = 'image/png';
      } else if (sniffed === 'image/png' || sniffed === 'image/webp') {
        dataUrl = 'data:' + sniffed + ';base64,' + bytesToBase64(bytes);
        mimeType = sniffed;
      } else {
        await api.sendMessage({ chat_id: chatId, text: '⚠️ Такой формат картинки не понимаю — пришли фото или PNG/WebP.' });
        return;
      }
    } catch (e) {
      console.error('[chat] image conversion failed:', e);
      await api.sendMessage({ chat_id: chatId, text: '⚠️ Не смог обработать фото: ' + escHtml(friendlyError(e)) });
      return;
    }
    parts.push({ type: 'image', image: dataUrl, mimeType });
    historyText = '[фото] ';
  }
  const caption = (msg.caption || msg.text || '').trim();
  if (caption) {
    parts.push({ type: 'text', text: caption });
    historyText += caption;
  }
  if (parts.length === 0) {
    await api.sendMessage({ chat_id: chatId, text: 'Пришли текст или фото 🙃' });
    return;
  }

  // Save the user message, then load history (including it).
  const threadId = isPrivate ? await getActiveThread(chatId) : 0;
  if (threadId) touchThread(chatId, threadId);
  await db.insert(messages).values({ chatId, threadId, role: 'user', content: historyText, model: row.model }).run();
  if (uid) { await bumpDaily(uid, 'msgsIn'); await bumpModel(uid, row.model); }
  // Последние сообщения как контекст: до HISTORY_LIMIT штук И до
  // HISTORY_MAX_CHARS суммарно — при переполнении старые отбрасываем первыми.
  const fetched = (await db.select({ role: messages.role, content: messages.content }).from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.threadId, threadId)))
    .orderBy(desc(messages.id))
    .limit(HISTORY_LIMIT).all()).reverse();
  let chars = 0, cut = 0;
  for (let i = fetched.length - 1; i >= 0; i--) {
    chars += (fetched[i].content || '').length;
    if (chars > HISTORY_MAX_CHARS) { cut = i + 1; break; }
  }
  const history = fetched.slice(cut);

  const payload = buildMessages(history, parts, memoryForPrompt(await getMemory(chatId)));

  const reply = new StreamReply(chatId, isPrivate);
  reply.beginThinking(); // «Mira thinking» — шеймер в живом черновике до первого токена
  reply.setButtons([[{ text: '🏠 В меню', callback: 'menu:new' }]]); // меню НОВЫМ сообщением, ответ не трогаем
  try {
    // ── Тул-гейт: ReAct-луп (тихие раунды с инструментами, до 3), потом стриминг-финал ──
    let workPayload = payload;
    let toolNote = '';
    let toolsUsed = false;
    if (isPrivate && needsTools(caption)) {
      try {
        const memPrompt = memoryForPrompt(await getMemory(chatId));
        // БЕЗ истории: старые отказы модели в треде якорят её сильнее инструкций —
        // тихий проход видит только spec + последний запрос юзера.
        let roundPayload = buildMessages([], parts, memPrompt + toolsSpec())
          .concat([{ role: 'user', content: 'TOOL PROTOCOL (final instruction): all tools WORK in this chat right now, file storage included. If you need a tool, reply ONLY with the JSON object {"tool":"...","args":{...}} — no words, no fences. If no tool is needed, reply ONLY {"answer":true}.' }]);
        for (let round = 0; round < 3; round++) {
          const silent = await duckChat({
            model: row.model, effort: 'none', webSearch: false,
            messages: roundPayload, fetchFn: sdkFetch, store: duckStore, stats: makeDuckStats(),
          });
          const silentText = typeof silent === 'string' ? silent : (silent && silent.text) || '';
          const call = parseToolCall(silentText);
          console.warn('[tools] round', round, ':', call ? (call.tool || 'answer') : 'null', '|', silentText.slice(0, 100).replace(/\n/g, ' '));
          if (call && call.tool) {
            const result = await runTool(call.tool, call.args, sdkFetch, { chatId, isPrivate });
            toolsUsed = true;
            toolNote = (toolNote ? toolNote + ' · ' : '') + '🔧 ' + call.tool + ' → ' + result.slice(0, 40).replace(/\n/g, ' ');
            roundPayload = roundPayload.concat([{
              role: 'user',
              content: '<tool_result tool="' + call.tool + '">\n' + result.slice(0, 4000) + '\n</tool_result>' +
                (round < 2 ? '\nIf you need another tool, reply with its JSON. If all operations are done, reply ONLY {"answer":true}.' : ''),
            }]);
            continue;
          }
          if (call && call.answer) {
            // модель сказала «тулы не нужны» текстом — отрендерим его one-shot
            if (call.text && toolsUsed === false && call.text.trim()) {
              const note = modelNote(row, null);
              await reply.finish(call.text, note);
              await db.insert(messages).values({ chatId, threadId, role: 'assistant', content: cleanText(call.text).slice(0, 4000), model: row.model }).run();
              if (uid) await bumpDaily(uid, 'msgsOut');
              return;
            }
            break; // тулы отработали → стриминг-финал ниже
          }
          // call === null: модель ответила текстом
          const plain = silentText.trim();
          if (toolsUsed && plain) {
            // финальный текст после тулов — one-shot рендер
            const note = modelNote(row, toolNote);
            await reply.finish(plain, note);
            await db.insert(messages).values({ chatId, threadId, role: 'assistant', content: cleanText(plain).slice(0, 4000), model: row.model }).run();
            if (uid) await bumpDaily(uid, 'msgsOut');
            return;
          }
          break; // без тулов — обычный стриминг (поведение как у всех обычных сообщений)
        }
        if (toolsUsed) {
          // стриминг-финал: тулы разрешены, результаты в контексте, JSON-режим снят
          workPayload = roundPayload.concat([{
            role: 'user',
            content: 'All tool operations are complete. Now answer the user normally in Russian (or their language) — no JSON. NEVER claim you lack file/tool access: everything above really happened.',
          }]);
        }
      } catch (e) {
        console.warn('[tools] loop failed:', e && e.message ? e.message : e);
      }
    }

    const out = await duckChat({
      model: row.model,
      effort: row.effort,
      webSearch: row.webSearch,
      newsSearch: row.newsSearch,
      weatherSearch: row.weatherSearch,
      messages: workPayload,
      fetchFn: sdkFetch,
      store: duckStore,
      stats: makeDuckStats(),
      onDelta: (d, f) => reply.push(d, f),
    });
    // chat() returns a plain string for text-only turns, or { text, image }
    // when the model invoked its GenerateImage tool ("нарисуй ..." in chat).
    const full = typeof out === 'string' ? out : (out && out.text) || '';
    const img = (out && typeof out === 'object' && out.image) ? out.image : null;
    const note = modelNote(row, toolNote);
    // страховка: если модель всё же прислала служебный тег <topic> — срезаем
    const fullClean = String(full).replace(/<topic>[^<]*<\/topic>\s*$/, '').trim();
    await reply.finish(fullClean, note);
    if (img) {
      try {
        await api.sendPhoto({
          chat_id: chatId,
          photo: new InputFile(b64ToBytes(img.b64), 'img.jpg', { type: 'image/jpeg' }),
          caption: '🎨 ' + (cleanText(fullClean) || 'Картинка готова').slice(0, 800),
        });
        if (uid) await bumpDaily(uid, 'imgs');
      } catch (e) { console.error('[chat] image delivery failed:', e); }
    }
    if (uid) await bumpDaily(uid, 'msgsOut');
    await db.insert(messages).values({ chatId, threadId, role: 'assistant', content: cleanText(fullClean) || '(пустой ответ)', model: row.model }).run();
    await pruneHistory(chatId, threadId);
  } catch (e) {
    console.error('[chat] failed:', e);
    if (uid) await bumpDaily(uid, 'errors');
    await reply.fail(e);
  }
}

// L2 store for duckai.js: the solved challenge token and frontend metadata
// live in the `config` table, so they survive isolate restarts.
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

// Настройка применена: карточка обновляется на месте + короткое подтверждение.
async function confirmSetting(chatId, res) {
  try {
    if (!res || !res.ok) {
      await api.sendMessage({
        chat_id: chatId,
        text: '🤔 ' + (res && res.error ? String(res.error).replace(/<[^>]+>/g, '') : 'Не понял, что менять.'),
      });
      return;
    }
    await refreshCardSilently(chatId, sdkFetch);
    if (res.note) {
      await api.sendMessage({ chat_id: chatId, text: '✅ ' + escHtml(res.note) });
    }
  } catch (e) {
    console.warn('[settings] confirm failed:', e && e.description ? e.description : e);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
export default async function (msg) {
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const isPrivate = msg.chat.type === 'private';

  const text = msg.text || msg.caption || '';

  // In groups: only commands (Telegram's privacy mode filters the rest anyway).
  const isCommand = text.startsWith('/');
  if (!isPrivate && !isCommand) return;

  // Сервисные сообщения топиков (если у юзера в клиенте включены темы) —
  // регистрировать нечего, просто молча пропускаем, чтобы не сыпать «не понимаю».
  if (msg.forum_topic_created || msg.forum_topic_edited) return;

  // One-shot bot setup (refreshes the command menu after deploys).
  await maybeRunOneShotSetup();

  // Metrics: register the user and how they arrived (deep-link /start payload
  // becomes a source tag; groups are tracked with negative ids).
  let uid = null;
  try {
    if (isPrivate) {
      const sm = isCommand ? text.match(/^\/start(?:@[A-Za-z0-9_]+)?\s*([\s\S]*)$/) : null;
      const src = sm && sm[1] && sm[1].trim() ? normalizeSource(sm[1]) : undefined;
      uid = await touchUser(msg.from, { source: src });
    } else if (msg.chat.type === 'group' || msg.chat.type === 'supergroup') {
      uid = await touchUser(msg.from, { isGroup: true, chatId, title: msg.chat.title, source: 'group' });
    }
  } catch (e) { /* metrics must never break the bot */ }

  const row = await getChatRow(chatId);

  // Legacy reply-keyboard buttons (pre-card era) arrive as plain text.
  // Show the rich card once and drop the stale keyboard.
  if (isPrivate && msg.text && (
    text === '🤖 Модели' || text === '⚙️ Статус' || text === '🧹 Очистить историю' ||
    text.startsWith('🌐 Поиск') || text.startsWith('🧠 Размышления')
  )) {
    await api.sendMessage({
      chat_id: chatId,
      text: '⚙️ Кнопки переехали в карточку — показываю.',
      reply_markup: REMOVE_KEYBOARD,
    });
    const c = await startCard();
    await sendCard(chatId, c.html, c.rows, { media: c.media });
    return;
  }

  if (isCommand) {
    const m = text.match(/^\/([a-zA-Z_]+)(@[A-Za-z0-9_]+)?\s*([\s\S]*)$/);
    const cmd = m ? m[1].toLowerCase() : '';
    const arg = m ? m[3].trim() : '';
    if (cmd === 'start') {
      await setAwaitImg(chatId, false);
      const c = await startCard();
      // ВАЖНО: без reply_markup — remove_keyboard на rich-сообщении делает его
      // неотредактируемым («message can't be edited»), и морфинг карточки умирает.
      await sendCard(chatId, c.html, c.rows, { media: c.media });
      return;
    }
    if (cmd === 'stats') {
      await cmdStats(chatId, msg.from);
      return;
    }
    // /tick — внешний будильник: cron (VPS) шлёт его от владельца. Админ пинает
    // ВСЕ созревшие задачи бота (до 3 за тик — догонят следующие), остальные —
    // только свои. Пропущенные запуски догоняются при любом тике (catch-up).
    if (cmd === 'tick') {
      const admin = await isAdmin(msg.from && msg.from.id).catch(() => false);
      const res = await runDueTasks(admin ? undefined : chatId);
      await api.sendMessage({
        chat_id: chatId,
        text: admin
          ? '⏱ Тик выполнен: задач — ' + res.ran + (res.left ? ', в очереди ещё ' + res.left : '')
          : '⏱ Тик: твоих созревших задач — ' + res.ran,
      });
      return;
    }
    // /skills — карточка скиллов (морфится в карточку-меню на месте).
    if (cmd === 'skills') {
      const list = await listTasksSafe(chatId);
      const c = skillsCard(list);
      await editOrResend(chatId, c.html, c.rows, { media: c.media });
      return;
    }
    // /help, /img, /settings удалены: всё живёт кнопками карточки.
    await setAwaitImg(chatId, false);
    await api.sendMessage({ chat_id: chatId, text: 'Такой команды нет — просто напиши вопрос текстом или нажми /start 🙃' });
    return;
  }

  // Plain-text settings (private chats, exact-match only): "claude",
  // "поиск выкл", "размышления низкий", "очистить историю".
  if (isPrivate && msg.text && !isCommand) {
    const applied = await applyTextSetting(chatId, row, text, sdkFetch);
    if (applied) {
      await setAwaitImg(chatId, false); // фраза настройки выводит из режима рисования
      await confirmSetting(chatId, applied.res);
      return;
    }
    // Режим «🎨 Нарисовать»: следующий текст = промпт картинки.
    // Промпт-сообщение юзера стираем — он переедет сноской под готовое изображение.
    if (await isAwaitImg(chatId)) {
      await setAwaitImg(chatId, false);
      try { await api.deleteMessage({ chat_id: chatId, message_id: msg.message_id }); } catch (e) {}
      await runImg(chatId, row, uid, text);
      return;
    }
  }

  // 🌤 Виджеты по триггерам: «погода в …» → виджет погоды, «курс доллара» → курсы, «таймер 5 минут» → таймер.
  // Прод-ограничение Telegram: виджеты работают только в личке с ботом — в группах не перехватываем.
  if (isPrivate && msg.text && !isCommand) {
    const wid = routeWidget(text);
    if (wid) {
      if (uid) { try { await bumpDaily(uid, 'msgsIn'); } catch (e) { /* метрики не ломают ход */ } }
      return runWidgetTrigger(wid, chatId, sdkFetch);
    }
  }

  // 📎 Документы: .md/.txt → файл с СОСВОИМ ИМЕНЕМ (memory.md = долговременная память)
  if (isPrivate && msg.document) {
    const d = msg.document;
    const name = String(d.file_name || '');
    if (/\.(md|txt|markdown)$/i.test(name) && (d.file_size || 0) < 200 * 1024) {
      try {
        const bytes = await api.getFileContent(d.file_id);
        const content = new TextDecoder().decode(bytes);
        const res = await saveChatFile(chatId, name, content);
        if (!res.ok) {
          await api.sendMessage({ chat_id: chatId, text: '⚠️ ' + res.error });
        } else if (res.where === 'memory.md') {
          await api.sendMessage({ chat_id: chatId, text: '🧠 Это memory.md — долговременная память, теперь помню (' + content.length + ' символов).' });
        } else {
          await api.sendMessage({ chat_id: chatId, text: '📁 Файл «' + res.where + '» сохранён (' + content.length + ' символов). Скажи «прочитай ' + res.where + '» — использую.' });
        }
      } catch (e) {
        await api.sendMessage({ chat_id: chatId, text: '⚠️ Не смог прочитать файл: ' + escHtml(friendlyError(e)) });
      }
      return;
    }
    await api.sendMessage({ chat_id: chatId, text: '📎 Пока принимаю только .md/.txt до 200 КБ.' });
    return;
  }

  // Regular message → chat. Ignore non-text/non-photo content.
  if (!msg.text && !msg.photo) {
    if (isPrivate) await api.sendMessage({ chat_id: chatId, text: 'Пока понимаю только текст и фото 🙂' });
    return;
  }
  await runChat(msg, row, uid);
}
