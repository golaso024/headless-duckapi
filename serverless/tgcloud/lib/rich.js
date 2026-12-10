// Rich Messages (Bot API 10.3) — дизайн-система бота.
// Словарь проверен живьём на платформе (щуп 2026-10-31): h2/h3, ul/ol, hr,
// blockquote[expandable]+cite, details/summary, table, aside, mark, sub/sup,
// tg-spoiler, pre[code], tg-button-row с tg-button (url/callback_data/web_app/copy_text).
// Каждая отправка имеет фолбэк rich → plain HTML + inline_keyboard для старых клиентов.
import { api, db } from 'sdk';
import { eq } from 'sdk/db';
import { config } from '../schema.js';

export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ── кнопки ───────────────────────────────────────────────────
   Кнопка: { text, style?, disabled?, callback | url | app | copy }
   style: 'success' | 'primary' | 'danger' | 'link' | undefined (серая)
   rows: [[btn, btn], [btn]] — до 8 кнопок в ряду. */

function toRichButton(b) {
  const style = b.style ? ` style="${b.style}"` : '';
  if (b.disabled) return `<tg-button type="disabled">${b.text}</tg-button>`;
  if (b.callback != null) return `<tg-button type="callback_data"${style} data="${esc(b.callback)}">${b.text}</tg-button>`;
  if (b.app) return `<tg-button type="web_app"${style} url="${esc(b.app)}">${b.text}</tg-button>`;
  if (b.copy) return `<tg-button type="copy_text" text="${esc(b.copy)}">${b.text}</tg-button>`;
  return `<tg-button type="url"${style} url="${esc(b.url)}">${b.text}</tg-button>`;
}

function toPlainButton(b) {
  if (b.callback != null) return { text: b.text, callback_data: b.callback };
  if (b.app) return { text: b.text, web_app: { url: b.app } };
  if (b.copy) return { text: b.text, copy_text: { text: b.copy } };
  return { text: b.text, url: b.url };
}

// rows → { html: '<tg-button-row>…', keyboard: { inline_keyboard: … } | null }
export function btnRows(rows, align = 'center') {
  if (!rows || !rows.length) return { html: '', keyboard: null };
  return {
    html: rows.map((row) => `<tg-button-row align="${align}">${row.map(toRichButton).join('')}</tg-button-row>`).join(''),
    keyboard: { inline_keyboard: rows.map((row) => row.map(toPlainButton)) },
  };
}

/* ── фолбэк: rich HTML → plain HTML (parse_mode:'HTML') ──────
   plain понимает: b i u s code pre a blockquote[expandable] tg-spoiler tg-emoji.
   Остальное конвертируем/выпиливаем (кнопки уходят в reply_markup). */

export function richToPlain(html) {
  let s = String(html || '');

  // кнопки — выпилить (уйдут в reply_markup)
  s = s.replace(/<tg-button-row[^>]*>[\s\S]*?<\/tg-button-row>/g, '');

  // таблица → строки «a · b · c»
  s = s.replace(/<table[^>]*>([\s\S]*?)<\/table>/g, (_, body) => {
    const rows = [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)];
    return rows
      .map(([, r]) => [...r.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map(([, c]) => c.trim()).join(' · '))
      .join('\n');
  });

  // details → жирная строка-заголовок + содержимое
  s = s.replace(/<details[^>]*>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g,
    (_m, sum, body) => '<b>' + sum + '</b>\n' + body);

  // заголовки → жирная строка
  s = s.replace(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/g, '\n<b>$1</b>\n');

  // aside (pullquote) → цитата
  s = s.replace(/<aside[^>]*>([\s\S]*?)<\/aside>/g, '<blockquote expandable>$1</blockquote>');

  // mark → жирный, sub/sup → скобочная запись, hr → разделитель
  s = s.replace(/<\/?mark[^>]*>/g, (m) => (m.startsWith('</') ? '</b>' : '<b>'));
  s = s.replace(/<sub>([\s\S]*?)<\/sub>/g, '₍$1₎').replace(/<sup>([\s\S]*?)<\/sup>/g, '^$1');
  s = s.replace(/<hr\s*\/?>(?:<\/hr>)?/g, '\n— — —\n');

  // cite → курсив в скобках
  s = s.replace(/<cite[^>]*>([\s\S]*?)<\/cite>/g, ' <i>($1)</i>');

  // пре-блок с атрибутом code="…" → чистый <pre>
  s = s.replace(/<pre([^>]*)(?:code="[^"]*")?([^>]*)>([\s\S]*?)<\/pre>/g, '<pre>$3</pre>');

  // p/div/li → обычные строки (li с буллетом)
  s = s.replace(/<li[^>]*>/g, '• ').replace(/<\/li>/g, '\n');
  s = s.replace(/<\/?[uo]l[^>]*>/g, '\n');
  s = s.replace(/<\/?(p|div|span|tg-time|tg-math|tg-math-block|tg-footer|time|cite)[^>]*>/g, '');

  // схлопываем пустоты
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

/* ── ref карточки: ОДНО сообщение-карточка на чат, кнопки морфят его на месте ── */
const CARD_KEY_PREFIX = 'settings_card:'; // исторический ключ — не ломаем старые рефы

export async function getCardRef(chatId) {
  try {
    const r = await db.select().from(config).where(eq(config.key, CARD_KEY_PREFIX + chatId)).get();
    const id = r ? parseInt(r.value, 10) : NaN;
    return Number.isFinite(id) ? id : null;
  } catch (e) { return null; }
}

export async function setCardRef(chatId, messageId) {
  try {
    const key = CARD_KEY_PREFIX + chatId;
    await db.delete(config).where(eq(config.key, key)).run();
    if (messageId != null) await db.insert(config).values({ key, value: String(messageId) }).run();
  } catch (e) { /* cosmetic */ }
}

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

// Отправить карточку: rich, при сбое — plain HTML с inline-кнопками.
// opts.reply_markup — remove_keyboard и т.п.; opts.media — InputRichMessageMedia[]
// (карточка с медиа-блоком: морфится в картинку через editCard с тем же media).
export async function sendCard(chatId, html, rows, opts = {}) {
  const btn = btnRows(rows);
  const extra = opts.reply_markup ? { reply_markup: opts.reply_markup } : {};
  const media = opts.media ? { media: opts.media } : {};
  const th = opts.threadId ? { message_thread_id: opts.threadId } : {};
  let m = null;
  try {
    m = await api.sendRichMessage({
      chat_id: chatId,
      rich_message: { html: html + btn.html, ...media },
      ...th,
      ...NO_PREVIEW,
      ...extra,
    });
  } catch (e1) {
    try {
      m = await api.sendMessage({
        chat_id: chatId,
        text: richToPlain(html),
        parse_mode: 'HTML',
        ...(btn.keyboard ? { reply_markup: btn.keyboard } : extra),
        ...th,
        ...NO_PREVIEW,
      });
    } catch (e2) {
      try { m = await api.sendMessage({ chat_id: chatId, text: richToPlain(html).replace(/<[^>]+>/g, ''), ...NO_PREVIEW, ...th, ...extra }); } catch (e3) { return null; }
    }
  }
  if (m && m.message_id && !opts.noRef) await setCardRef(chatId, m.message_id);
  return m;
}

// Отредактировать карточку на месте: rich → (сбой) → plain → (сообщение удалено) → свежая карточка.
export async function editCard(chatId, messageId, html, rows, opts = {}) {
  const btn = btnRows(rows);
  const media = opts.media ? { media: opts.media } : {};
  try {
    await api.editMessageText({
      chat_id: chatId, message_id: messageId,
      rich_message: { html: html + btn.html, ...media },
      ...NO_PREVIEW,
    });
    return { ok: true, msgId: messageId };
  } catch (e1) {
    const d1 = String((e1 && e1.description) || e1);
    if (/not modified/i.test(d1)) return { ok: true, msgId: messageId };
    if (/message (to edit not found|not found)/i.test(d1)) return { ok: false, gone: true };
    // rich-парсер не взял → plain
    try {
      await api.editMessageText({
        chat_id: chatId, message_id: messageId,
        text: richToPlain(html),
        parse_mode: 'HTML',
        ...(btn.keyboard ? { reply_markup: btn.keyboard } : {}),
        ...NO_PREVIEW,
      });
      return { ok: true, msgId: messageId, plain: true };
    } catch (e2) {
      const d2 = String((e2 && e2.description) || e2);
      if (/message (to edit not found|not found)/i.test(d2)) return { ok: false, gone: true };
      try { // без parse_mode — совсем страховочно
        await api.editMessageText({ chat_id: chatId, message_id: messageId, text: richToPlain(html).replace(/<[^>]+>/g, ''), ...NO_PREVIEW });
        return { ok: true, msgId: messageId, plain: true };
      } catch (e3) { return { ok: false, gone: /not found/i.test(String((e3 && e3.description) || e3)) }; }
    }
  }
}

// Удалить карточку чата (например, когда её место занимает сообщение с фото).
export async function deleteCard(chatId) {
  const ref = await getCardRef(chatId);
  if (ref) {
    await api.deleteMessage({ chat_id: chatId, message_id: ref }).catch(() => {});
    await setCardRef(chatId, null);
  }
}

// Отредактировать карточку чата по ref; если сообщение умерло — выслать свежую карточку.
export async function editOrResend(chatId, html, rows, opts = {}) {
  const ref = await getCardRef(chatId);
  if (ref) {
    const r = await editCard(chatId, ref, html, rows, opts);
    if (r.ok) return { msgId: ref, edited: true };
    await setCardRef(chatId, null);
  }
  const m = await sendCard(chatId, html, rows, opts);
  return { msgId: m && m.message_id, edited: false };
}
