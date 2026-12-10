// Streaming reply helper: ONE message progressively edited as tokens arrive.
// Рендер — Rich Messages (Bot API 10.3): заголовки/списки/цитаты/таблицы/код
// красиво в богатом словаре; при сбое rich-парсинга — фолбэк в plain HTML,
// при сбое и его — голый текст. Ответ никогда не теряется.
import { api } from 'sdk';
import { btnRows } from './rich.js';

const EDIT_EVERY_MS = 1000;   // min interval between edits (snappy but rate-limit safe)
const EDIT_MIN_GROWTH = 8;    // min new chars before an edit is worth it
const MAX_MSG = 3600;         // plain/text: лимит сообщения 4096 — с запасом на теги
const MAX_RICH = 24000;       // rich: лимит 32768 кодопоинтов — длинные ответы одним сообщением
const DRAFT_EVERY_MS = 700;   // min interval between live drafts (bubble анимируется сам)
const DRAFT_WINDOW_MS = 27000;// платформа показывает черновик ~30с — сворачиваем раньше

export function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// duck.ai sometimes leaks internal citation tags into the stream — cut them.
export function cleanText(s) {
  return String(s == null ? '' : s)
    .replace(/<citation\b[^>]*>[\s\S]*?<\/citation>/gi, '')
    .replace(/<citation\b[^>]*\/>/gi, '')
    .replace(/<\/?(?:cite|source|subcitation)\b[^>]*>/gi, '');
}

// ── Markdown → plain Telegram HTML (фолбэк; терпим к незакрытым маркерам) ──
export function mdToHtml(src) {
  let s = cleanText(src);
  s = escHtml(s);

  if ((s.match(/```/g) || []).length % 2 === 1) s += '\n```';
  const blocks = [];
  s = s.replace(/```(\w+)?[ \t]*\n?([\s\S]*?)```/g, (m, lang, body) => {
    blocks.push('<pre>' + body + '</pre>');
    return '\x00' + (blocks.length - 1) + '\x00';
  });

  if ((s.replace(/\x00\d+\x00/g, '').match(/`/g) || []).length % 2 === 1) s += '`';
  s = s.replace(/`([^`\n]+)`/g, '<code>' + '$1' + '</code>');

  if ((s.match(/\*\*/g) || []).length % 2 === 1) s += '**';
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/__([^_\n]+)__/g, '<b>$1</b>');
  s = s.replace(/(^|[^\w\\])_([^_\n]+)_(?![\w])/g, '$1<i>$2</i>');
  s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, t, u) =>
    '<a href="' + u.replace(/"/g, '%22') + '">' + t + '</a>');
  s = s.replace(/^#{1,6}[ \t]+(.+)$/gm, '<b>$1</b>');

  s = s.replace(/^[ \t]*\*[ \t]+/gm, '• ');
  s = s.replace(/^[ \t]*-[ \t]+/gm, '• ');
  s = s.replace(/(^|\n)((?:&gt;[^\n]*\n?)+)/g, (m, pre, block) => {
    const inner = block.split('\n').filter((l) => l !== '')
      .map((l) => l.replace(/^&gt;[ \t]?/, '')).join('\n');
    return pre + '<blockquote>' + inner + '</blockquote>';
  });

  s = s.replace(/\x00(\d+)\x00/g, (m, i) => blocks[+i] || '');
  return s;
}

// ── Markdown → Rich Messages HTML (основной рендер) ────────────────────────
// Блоки: h3/h4 из #/##/###, ul/ol из буллетов и нумерации, blockquote из >,
// <pre code="lang"> из ```fenced```, markdown-таблицы → <table>, --- → <hr>.
// Инлайн: **b** __b__ _i_ ~~s~~ `code` [t](url). Терпим к незакрытым маркерам
// посреди стрима (виртуальные закрыватели) — правка каждые ~1с всё равно догонит.
export function mdToRich(src) {
  let s = cleanText(src);
  s = escHtml(s);

  // LaTeX-разделители моделей → наши формулы: \[...\] — блок, \(...\) — инлайн
  const blocks = [];
  s = s.replace(/\\\[([\s\S]*?)\\\]/g, (m, f) => {
    blocks.push('<tg-math-block>' + f.trim() + '</tg-math-block>');
    return '\n\x00' + (blocks.length - 1) + '\x00\n';
  });
  s = s.replace(/\\\(([\s\S]*?)\\\)/g, (m, f) => '$' + f.trim() + '$');

  // fenced code → <pre code="lang">; ```math → блочная формула <tg-math-block>
  if ((s.match(/```/g) || []).length % 2 === 1) s += '\n```';
  s = s.replace(/```(\w+)?[ \t]*\n?([\s\S]*?)```/g, (m, lang, body) => {
    if (lang === 'math') {
      blocks.push('<tg-math-block>' + body.replace(/\n$/, '') + '</tg-math-block>');
    } else {
      blocks.push('<pre' + (lang ? ` code="${lang}"` : '') + '>' + body.replace(/\n$/, '') + '</pre>');
    }
    return '\x00' + (blocks.length - 1) + '\x00';
  });

  // inline transforms
  const inline = (t) => {
    if ((t.replace(/\x00\d+\x00/g, '').match(/`/g) || []).length % 2 === 1) t += '`';
    t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    // инлайн-формула $...$: LaTeX-маркеры ИЛИ короткая альфа-переменная ($a$, $xy$).
    // Каштеги ($USD) и цены ($100 и $200) не матчатся: цифры/пробелы без маркеров.
    t = t.replace(/\$([^$\n]{1,120}?)\$/g, (m, f) =>
      (/[\^_\\{}=/]/.test(f) || /^[a-zA-Z][a-zA-Z0-9]{0,5}$/.test(f.trim()))
        ? '<tg-math>' + f + '</tg-math>' : m);
    if ((t.match(/\*\*/g) || []).length % 2 === 1) t += '**';
    t = t.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    t = t.replace(/__([^_\n]+)__/g, '<b>$1</b>');
    t = t.replace(/(^|[^\w\\])_([^_\n]+)_(?![\w])/g, '$1<i>$2</i>');
    t = t.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
    t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, txt, u) =>
      '<a href="' + u.replace(/"/g, '%22') + '">' + txt + '</a>');
    // сноска-ссылка [^1] → просто надстрочный номер БЕЗ якоря: внутренние
    // href="#..." rich-парсер Telegram не переваривает (плевался сырым текстом)
    t = t.replace(/\[\^([a-zA-Z0-9_-]{1,20})\]/g, (m, id) =>
      '<sup>[' + id + ']</sup>');
    return t;
  };

  const lines = s.split('\n');
  const out = [];
  let list = null;   // 'ul' | 'ol' | null
  let para = [];
  let table = [];
  const fnDefs = []; // определения сносок [^id]: текст

  const flushPara = () => { if (para.length) { out.push('<p>' + inline(para.join('<br>')) + '</p>'); para = []; } };
  const flushList = () => { if (list) { out.push(list === 'ul' ? '</ul>' : '</ol>'); list = null; } };
  const flushTable = () => {
    if (!table.length) return;
    const rows = table; table = [];
    const isSep = (r) => r.includes('-') && /^[\s|:\-]+$/.test(r);
    const cells = (r) => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => inline(c.trim()));
    const data = rows.filter((r) => !isSep(r));
    if (!data.length) return;
    let html = '<table>';
    data.forEach((r, i) => {
      const tag = i === 0 ? 'th' : 'td';
      html += '<tr>' + cells(r).map((c) => `<${tag}>${c}</${tag}>`).join('') + '</tr>';
    });
    out.push(html + '</table>');
  };

  for (const line of lines) {
    const t = line.trim();
    if (/^\s*\|.*\|\s*$/.test(line)) { flushPara(); flushList(); table.push(t); continue; }
    flushTable();
    const ph = t.match(/^\x00(\d+)\x00$/);
    if (ph) { flushPara(); flushList(); out.push(blocks[+ph[1]] || ''); continue; }
    const hm = t.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      flushPara(); flushList();
      const tag = hm[1].length <= 2 ? 'h3' : 'h4';
      out.push(`<${tag}>${inline(hm[2])}</${tag}>`);
      continue;
    }
    // $$блочная формула$$ — отдельной строкой → <tg-math-block>
    const bm = t.match(/^\$\$(.+)\$\$$/);
    if (bm) { flushPara(); flushList(); out.push('<tg-math-block>' + bm[1].trim() + '</tg-math-block>'); continue; }
    // определение сноски: [^1]: текст — собираем, в конце выведем блоком
    const fn = t.match(/^\[\^([a-zA-Z0-9_-]{1,20})\]:\s*(.*)$/);
    if (fn) { flushPara(); flushList(); fnDefs.push({ id: fn[1], text: inline(fn[2]) }); continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { flushPara(); flushList(); out.push('<hr>'); continue; }
    const q = t.match(/^&gt;\s?(.*)$/);
    if (q) { flushPara(); flushList(); out.push('<blockquote><p>' + inline(q[1]) + '</p></blockquote>'); continue; }
    const ul = t.match(/^[-*•][ \t]+(.*)$/);
    if (ul) {
      flushPara();
      if (list !== 'ul') { flushList(); out.push('<ul>'); list = 'ul'; }
      // чекбоксы: "- [ ] задача" / "- [x] сделано"
      const task = ul[1].match(/^\[( |x|X)\][ \t]*(.*)$/);
      if (task) out.push('<li' + (task[1] !== ' ' ? ' checked="checked"' : '') + '>' + inline(task[2]) + '</li>');
      else out.push('<li>' + inline(ul[1]) + '</li>');
      continue;
    }
    const ol = t.match(/^\d+[.)][ \t]+(.*)$/);
    if (ol) { flushPara(); if (list !== 'ol') { flushList(); out.push('<ol>'); list = 'ol'; } out.push('<li>' + inline(ol[1]) + '</li>'); continue; }
    if (!t) { flushPara(); flushList(); continue; }
    flushList();
    para.push(t);
  }
  flushPara(); flushList(); flushTable();
  // блок сносок: определения [^id] из конца ответа
  if (fnDefs.length) {
    out.push('<details><summary>📎 Источники и сноски</summary>' +
      fnDefs.map((d) => '<p><b>[' + d.id + ']</b> ' + d.text + '</p>').join('') +
      '</details>');
  }
  return out.join('');
}

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

const WEBAPP_URL = 'https://app8921701796.tgcloud.ai/'; // Mini App (web/ static folder)

// Persistent menu above the input field (reply keyboard). Labels are live:
// they reflect the chat's current settings, and are refreshed after each change.
export function mainKeyboard(row) {
  const web = row && row.webSearch ? 'вкл' : 'выкл';
  const eff = (row && row.effort) || 'none';
  const effLabel = { none: 'выкл', low: 'низкий', medium: 'средний' }[eff] || eff;
  return {
    keyboard: [
      [{ text: '🤖 Модели' }, { text: '⚙️ Статус' }],
      [{ text: '🌐 Поиск: ' + web }, { text: '🧠 Размышления: ' + effLabel }],
      [{ text: '🎛 Настройки', web_app: { url: WEBAPP_URL } }],
      [{ text: '🧹 Очистить историю' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: 'Спроси что-нибудь…',
  };
}

// ── StreamReply: живые черновики sendRichMessageDraft → sendRichMessage ────
// «Настоящий» стриминг: ответ появляется в чате как печатающийся черновик
// (обновляется по дельтам), финал — настоящее rich-сообщение. Ограничения
// платформы: черновики только в личке и ~30-секундный preview — поэтому
// каскад деградации: draft → (27с / ошибка) edit-стриминг правками → plain → text.
export class StreamReply {
  constructor(chatId, isPrivate, opts = {}) {
    this.chatId = chatId;
    this.threadId = (opts && opts.threadId) || 0; // нативный топик (message_thread_id)
    this.msgId = null;        // current Telegram message id (edit-режим)
    this.baseLen = 0;         // global offset where this message's text starts
    this.lastEditAt = 0;
    this.lastEditLen = 0;
    this.lastTypingAt = 0;
    this.lastFull = '';
    this.done = false;
    this.renderMode = 'rich'; // rich | plain | text — деградация парсера, навсегда
    // черновики привязаны к чату и не умеют в топики — там только edit-стриминг
    this.mode = (isPrivate && !this.threadId) ? 'draft' : 'edit';
    this.draftId = 100000 + Math.floor(Math.random() * 900000);
    this.draftStartedAt = 0;
    this._chain = Promise.resolve();
  }

  _typing() {
    const now = Date.now();
    if (now - this.lastTypingAt > 4000) {
      this.lastTypingAt = now;
      api.sendChatAction({ chat_id: this.chatId, action: 'typing' }).catch(() => {});
    }
  }

  // Перезаписать финальное сообщение произвольным rich-HTML (заглушка после
  // переезда ответа в топик). После вызова стрим считается завершённым.
  async replaceWith(html) {
    this.done = true;
    if (!this.msgId) return;
    try {
      await api.editMessageText({
        chat_id: this.chatId, message_id: this.msgId,
        rich_message: { html }, ...NO_PREVIEW,
      });
    } catch (e) { /* не критично: ответ уже доставлен */ }
  }

  // Рендер одного чанка по текущему renderMode. Возвращает опции для send/edit.
  _render(chunk, note) {
    const noteRich = note ? '<tg-footer>' + escHtml(note) + '</tg-footer>' : '';
    const notePlain = note ? '\n\n<i>' + escHtml(note) + '</i>' : '';
    if (this.renderMode === 'rich') return { html: mdToRich(chunk) + noteRich, rich: true };
    if (this.renderMode === 'plain') return { html: mdToHtml(chunk) + notePlain, rich: false };
    return { html: chunk + notePlain, rich: false };
  }

  // Ёмкость одного сообщения: rich тянет ~24k символов сырья, plain — 3.6k.
  _cap() { return this.renderMode === 'rich' ? MAX_RICH : MAX_MSG; }

  async _deliver(text, opts) {
    const th = this.threadId ? { message_thread_id: this.threadId } : {};
    const send = (m) => m.rich
      ? api.sendRichMessage({ chat_id: this.chatId, rich_message: { html: m.html }, ...th, ...NO_PREVIEW })
      : api.sendMessage({ chat_id: this.chatId, text: m.html, parse_mode: 'HTML', ...(opts.markup ? { reply_markup: opts.markup } : {}), ...th, ...NO_PREVIEW });
    try {
      return await send(opts);
    } catch (e) {
      const d = String((e && e.description) || e);
      // rich не взялся (парсер ИЛИ платформа не приняла вызов) → plain
      if (this.renderMode === 'rich') {
        this.renderMode = 'plain';
        return this._deliver(text, this._render(text, opts._note));
      }
      if (this.renderMode === 'plain' && /parse|entit|unsupported|tag/i.test(d)) {
        this.renderMode = 'text';
        return this._deliver(text, this._render(text, opts._note));
      }
      // последний рубеж: топик не принял — шлём без него, ответ не теряем
      if (this.threadId) {
        console.warn('[reply] topic send failed, fallback to General:', d.slice(0, 120));
        this.threadId = 0;
        return this._deliver(text, this._render(text, opts._note));
      }
      throw e;
    }
  }

  async _update(mk) {
    const upd = (m) => m.rich
      ? api.editMessageText({ chat_id: this.chatId, message_id: this.msgId, rich_message: { html: m.html }, ...NO_PREVIEW })
      : api.editMessageText({ chat_id: this.chatId, message_id: this.msgId, text: m.html, parse_mode: 'HTML', ...(mk.markup ? { reply_markup: mk.markup } : {}), ...NO_PREVIEW });
    try {
      await upd(mk);
      return true;
    } catch (e) {
      const d = String((e && e.description) || e);
      if (/not modified/i.test(d)) return true;
      if (!/parse|entit|unsupported|tag/i.test(d) || this.renderMode === 'text') return false;
      this.renderMode = this.renderMode === 'rich' ? 'plain' : 'text';
      try { await upd(this._render(mk._chunk, mk._note)); return true; } catch (e2) { return false; }
    }
  }

  // Черновик → настоящее сообщение (дальше стримим правками).
  async _finalizeDraft(text, note) {
    const cap = this._cap();
    const m = await this._deliver(text.slice(0, cap) || '…', {
      ...this._render(text.slice(0, cap) || '…', note), _note: note,
    });
    this.msgId = m.message_id;
    this.baseLen = 0;
    this.lastEditAt = Date.now();
    this.lastEditLen = text.length;
    this.mode = 'edit';
  }

  // One serialized render step. `full` is the accumulated clean-ish text.
  async _step(full, isFinal, note) {
    const text = cleanText(full);

    // ── режим живого черновика ──
    if (this.mode === 'draft' && !isFinal && this.msgId === null) {
      const now = Date.now();
      if (!this.draftStartedAt) { this.draftStartedAt = now; this.lastEditAt = 0; }
      if (text.trim().length < 2) return;           // ждём осмысленный первый кусок
      if (now - this.lastEditAt < DRAFT_EVERY_MS) return;
      this.lastEditAt = now;
      if (now - this.draftStartedAt > DRAFT_WINDOW_MS) { // длинный ответ: черновик сворачиваем
        await this._finalizeDraft(text, '');
        return;
      }
      try {
        await api.sendRichMessageDraft({
          chat_id: this.chatId,
          draft_id: this.draftId,
          rich_message: { html: mdToRich(text.slice(0, this._cap())) },
          can_stop: true,
        });
        this.lastEditLen = text.length;
      } catch (e) {
        console.warn('[reply] draft failed:', e && e.description ? e.description : e);
        this.mode = 'edit'; // черновики не пошли → классический edit-стриминг
        await this._step(full, false, note);
      }
      return;
    }

    // ── режим правок (edit) / финал ──
    if (this.msgId === null) {
      if (!isFinal && text.trim().length < 2) return;
      if (this.mode === 'edit') this._typing();
      const cap0 = this._cap();
      const fin = isFinal && this.finalRows ? btnRows(this.finalRows) : null;
      const opts0 = {
        ...this._render(text.slice(0, cap0) || '…', isFinal ? note : ''), _note: isFinal ? note : '',
      };
      if (fin) { opts0.html += fin.html; opts0.markup = fin.keyboard; }
      try {
        const m = await this._deliver(text.slice(0, cap0) || '…', opts0);
        this.msgId = m.message_id;
        this.baseLen = 0;
        this.lastEditAt = Date.now();
        this.lastEditLen = text.length;
      } catch (e) {
        console.error('[reply] initial send failed:', e && e.description ? e.description : e);
      }
      return;
    }

    const now = Date.now();
    if (!isFinal && (now - this.lastEditAt < EDIT_EVERY_MS || text.length - this.lastEditLen < EDIT_MIN_GROWTH)) return;
    this.lastEditAt = now;
    this.lastEditLen = text.length;

    const chunk = text.slice(this.baseLen);
    const cap = this._cap();
    const rendered = { ...this._render(chunk.length <= cap ? chunk : chunk.slice(0, cap), isFinal ? note : ''), _chunk: chunk, _note: isFinal ? note : '' };
    const fin = isFinal && this.finalRows ? btnRows(this.finalRows) : null;
    if (fin) { rendered.html += fin.html; rendered.markup = fin.keyboard; }

    if (chunk.length <= cap) {
      await this._update(rendered); // throttled/not modified — финальная правка догонит
    } else {
      // Close the current message and roll over to a fresh one.
      await this._update({ ...this._render(chunk.slice(0, cap), ''), _chunk: chunk.slice(0, cap) });
      try {
        const m = await this._deliver('…', this._render('…', ''));
        this.msgId = m.message_id;
        this.baseLen = text.length;
        if (isFinal && note) {
          await this._update({ ...this._render('…', note), _chunk: '…', _note: note });
        }
      } catch (e) {
        console.error('[reply] rollover failed:', e && e.description ? e.description : e);
      }
    }
  }

  // Живой черновик «Думаю…» (Mira-style): <tg-thinking> принимается только в
  // черновиках (в готовых сообщениях — RICH_MESSAGE_BLOCK_UNSUPPORTED).
  // Первый кусок контента придёт с тем же draft_id и заменит шеймер сам.
  beginThinking(label = 'Думаю…') {
    if (this.done || this.mode !== 'draft' || this.msgId !== null || this.thinkingSent) return;
    this.thinkingSent = true;
    this._chain = this._chain.then(async () => {
      try {
        await api.sendRichMessageDraft({
          chat_id: this.chatId,
          draft_id: this.draftId,
          rich_message: { html: '<tg-thinking>' + escHtml(label) + '</tg-thinking>' },
          can_stop: true,
        });
      } catch (e) { /* шеймер не критичен — обычный поток продолжит */ }
    }).catch(() => {});
  }

  // Финальные кнопки ответа (например «🏠 В меню» — морфит НОВЫМ сообщением, ответ не трогаем)
  setButtons(rows) {
    this.finalRows = rows || null;
  }

  // Called by duckai's chat() on every delta (synchronously, without await —
  // steps are serialized through the chain, so no double-send races).
  push(delta, full) {
    if (this.done) return;
    this.lastFull = full;
    if (this.msgId === null && this.mode === 'edit') this._typing();
    this._chain = this._chain.then(() => this._step(full, false)).catch(() => {});
  }

  // Final: черновик финализируется настоящим rich-сообщением (обязательно,
  // иначе черновик исчезнет), edit-режим — финальной правкой.
  async finish(full, note = '') {
    if (this.done) return;
    this.done = true;
    this._chain = this._chain.then(async () => {
      const text = cleanText(full);
      if (this.mode === 'draft' && this.msgId === null) {
        const capF = this._cap();
        const finF = this.finalRows ? btnRows(this.finalRows) : null;
        const optsF = { ...this._render(text.slice(0, capF) || '…', note), _note: note };
        if (finF) { optsF.html += finF.html; optsF.markup = finF.keyboard; }
        try {
          await this._deliver(text.slice(0, capF) || '…', optsF);
        } catch (e) {
          console.error('[reply] draft finalize failed:', e && e.description ? e.description : e);
        }
        return;
      }
      await this._step(full, true, note);
    }).catch(() => {});
    await this._chain;
  }

  // Replace/edit whatever we have with a friendly error line.
  async fail(err) {
    if (this.done) return;
    this.done = true;
    const line = '⚠️ ' + escHtml(friendlyError(err));
    this._chain = this._chain.then(async () => {
      if (this.mode === 'draft' && this.msgId === null) {
        // черновик умирает сам; покажем ошибку обычным сообщением
        try { await api.sendMessage({ chat_id: this.chatId, text: line }); } catch (e) {}
        return;
      }
      if (this.msgId === null) {
        try { await api.sendMessage({ chat_id: this.chatId, text: line }); } catch (e) {}
        return;
      }
      const chunk = cleanText(this.lastFull || '').slice(this.baseLen).slice(0, MAX_MSG);
      const body = chunk ? this._render(chunk, '') : null;
      try {
        if (body && body.rich) {
          await api.editMessageText({
            chat_id: this.chatId, message_id: this.msgId,
            rich_message: { html: body.html + '<p>' + line + '</p>' }, ...NO_PREVIEW,
          });
        } else {
          const plain = chunk ? (this.renderMode === 'plain' ? mdToHtml(chunk) : escHtml(chunk)) : '';
          await api.editMessageText({
            chat_id: this.chatId, message_id: this.msgId,
            text: plain ? plain + '\n\n' + line : line, parse_mode: plain ? 'HTML' : undefined, ...NO_PREVIEW,
          });
        }
      } catch (e) { /* последняя правка не критична */ }
    }).catch(() => {});
    await this._chain;
  }
}

export function friendlyError(err) {
  const s = String(err && err.message ? err.message : err);
  if (/HTTP 418/.test(s)) return 'duck.ai временно не принял запрос (антибот-челлендж). Попробуй ещё раз через минуту.';
  if (/HTTP 429/.test(s)) return 'Слишком много запросов к duck.ai — немного подожди и повтори.';
  if (/ERR_MODEL_RESTRICTED/i.test(s)) return '🔒 Эта модель закрыта на стороне duck.ai. Смени модель в настройках — бесплатные работают стабильно.';
  if (/HTTP 40[0-9]/.test(s)) return 'duck.ai отклонил запрос: ' + s.slice(0, 200);
  if (/HTTP 5\d\d/.test(s)) return 'duck.ai вернул серверную ошибку: ' + s.slice(0, 200);
  if (/TLS|certificate|request failed|timed out/i.test(s)) return 'duck.ai мигнул на сети (сорвалось соединение или таймаут на их edge) — авто-ретраи уже встроены; повтори запрос, обычно проходит со второй попытки.';
  if (err && err.description) return 'Telegram: ' + err.description;
  return s.slice(0, 300);
}
