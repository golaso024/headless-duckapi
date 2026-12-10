// Карточки бота: старт / рисование / прогресс / ошибка. ОДНО сообщение-карточка
// на чат морфится через все состояния (editOrResend/editCard). Каждая карточка
// несёт медиа-блок (мини-аватарка утки) — тогда платформа позволяет править
// медиа при morphing'е, включая превращение карточки в готовую картинку.
// Кнопки всегда через rows (не в html), чтобы пережить plain-фолбэк.
import { InputFile } from 'sdk';
import { esc } from './rich.js';
import { AVATAR_B64 } from './avatar.js';
import { b64ToBytes } from './duckai.js';

// Примеры промптов — кнопки на карточке рисования (img:ex:<idx>)
export const IMG_EXAMPLES = [
  { emoji: '🦆', prompt: 'утёнок-космонавт в открытом космосе, фотореалистично' },
  { emoji: '🌧', prompt: 'неоновый Токио под дождём, киберпанк, отражения в лужах' },
  { emoji: '🏴‍☠️', prompt: 'кот-пират на капитанском мостике, мультяшный стиль' },
  { emoji: '🌸', prompt: 'цветущая сакура над горами, акварель' },
];

// Медиа-блок карточки: аватарка утки. InputFile одноразовый (multipart) — новый на каждый вызов.
export function cardMedia() {
  return [{ id: 'duck', media: { type: 'photo', media: new InputFile(b64ToBytes(AVATAR_B64), 'duck.jpg', { type: 'image/jpeg' }) } }];
}

// @username бота для кнопки «Поделиться» (кэш на изолят)
let botUsername = null;
async function shareUrl() {
  if (!botUsername) {
    try { const me = await api_getMe(); botUsername = me.username || ''; } catch (e) { botUsername = ''; }
  }
  const link = botUsername ? 'https://t.me/' + botUsername : 'https://t.me/';
  return 'https://t.me/share/url?url=' + encodeURIComponent(link) +
    '&text=' + encodeURIComponent('AI с GPT и Claude прямо в Телеграме — бесплатно 🦆');
}

// getMe вынесен, чтобы не тянуть api в верхний импорт-список карточек
import { api } from 'sdk';
function api_getMe() { return api.getMe({}); }

export async function startCard() {
  const url = await shareUrl();
  const html =
    '<h2>🦆 DuckAI</h2>' +
    '<p>AI на бесплатных моделях duck.ai: <b>GPT-6 Luna</b>, <b>GPT-5.4 mini</b>, <b>Claude Haiku</b>, <b>Mistral</b>.</p>' +
    '<p>Просто напиши вопрос — ответ появится прямо здесь, стримингом в живую. Можно кидать <b>фото</b> — разберусь.</p>' +
    '<details><summary>▸ Что ещё умею</summary>' +
    '<p>🎨 Рисую картинки по описанию — кнопка ниже</p>' +
    '<p>🔎 Ищу в интернете (включается в настройках)</p>' +
    '<p>🧠 Думаю над сложными задачами (режим размышлений)</p>' +
    '<p>💬 Помню контекст разговора</p>' +
    '<p>🧩 Скиллы: дайджесты и отложенные сообщения по расписанию</p>' +
    '</details>';
  const rows = [
    [
      { text: '🎨 Нарисовать', style: 'success', callback: 'img:new' },
      { text: '⚙️ Настройки', style: 'primary', callback: 'settings:open' },
    ],
    [
      { text: '💬 Чаты', callback: 'threads:open' },
      { text: '🧩 Скиллы', callback: 'sk:open' },
    ],
    [
      { text: '🔗 Поделиться', url },
    ],
  ];
  return { html, rows, media: cardMedia() };
}

// Карточка «Чаты»: виртуальные треды, активный ✅, удаление активного.
// «Общий» (id 0) всегда первым — иначе обратно не вернуться.
export function threadsCard(list, active) {
  const rows = [[
    {
      text: (active === 0 ? '✅ ' : '💬 ') + 'Общий',
      callback: 'th:switch:0',
      ...(active === 0 ? { style: 'success' } : {}),
    },
  ]];
  for (const t of list) {
    rows.push([{
      text: (t.id === active ? '✅ ' : '💬 ') + t.title,
      callback: 'th:switch:' + t.id,
      ...(t.id === active ? { style: 'success' } : {}),
    }]);
  }
  rows.push([{ text: '➕ Новый чат', callback: 'th:new' }]);
  if (active > 0) rows.push([{ text: '🗑 Удалить текущий чат', callback: 'th:del' }]);
  rows.push([{ text: '⬅️ В меню', callback: 'nav:home' }]);
  const html =
    '<h3>💬 Чаты</h3>' +
    '<p>Каждый тред — отдельная история диалога. Настройки и память <b>общие</b>.</p>';
  return { html, rows, media: cardMedia() };
}

// Карточка «Скиллы»: задачи по расписанию + пресеты. Меню-карточка морфится
// на месте; сами дайджесты приходят ОТДЕЛЬНЫМИ сообщениями (sendCard, меню
// не трогаем). enabled flags отображаются на кнопках.
export function skillsCard(list) {
  const rows = [];
  for (const t of list) {
    rows.push([
      {
        text: (t.enabled ? '✅ ' : '⏸ ') + (t.emoji || '🌅') + ' ' + String(t.title).slice(0, 16),
        callback: 'task:tgl:' + t.id,
        ...(t.enabled ? { style: 'success' } : {}),
      },
      { text: '🔄', callback: 'task:run:' + t.id },
      { text: '🗑', callback: 'task:del:' + t.id },
    ]);
  }
  if (!list.length) {
    rows.push([{ text: '🌅 Дайджест на 07:00', callback: 'sk:preset:digest' }]);
    rows.push([{ text: '📰 Новости на 08:00', callback: 'sk:preset:news' }]);
  } else {
    rows.push([{ text: '➕ Ещё пресеты', callback: 'sk:presets' }]);
  }
  rows.push([{ text: '⬅️ В меню', callback: 'nav:home' }]);
  const html =
    '<h3>🧩 Скиллы</h3>' +
    '<p>Рутины по расписанию: дайджесты, новости, напоминания. Приходят сюда сообщением.</p>' +
    (list.length
      ? '<blockquote expandable>Тап по задаче — вкл/выкл, 🔄 — запустить сейчас (расписание не сбивается), 🗑 — удалить. Свой скилл: попроси словами — «напомни 25 числа прислать новости по ИИ» или «дайджест каждый день в 7».</blockquote>'
      : '<blockquote expandable>Пресет — тап, и задача создана. Свой скилл: попроси словами — «напомни 25 числа прислать новости по ИИ» или «дайджест каждый день в 7».</blockquote>');
  return { html, rows, media: cardMedia() };
}

// Карточка пресетов (когда задачи уже есть и жмут «Ещё пресеты»).
export function presetsCard() {
  const html =
    '<h3>🧩 Пресеты скиллов</h3>' +
    '<p>Тап — задача создана. Потом можно менять (вкл/выкл) на карточке Скиллов.</p>';
  const rows = [
    [{ text: '🌅 Дайджест на 07:00', callback: 'sk:preset:digest' }],
    [{ text: '📰 Новости на 08:00', callback: 'sk:preset:news' }],
    [{ text: '⬅️ К скиллам', callback: 'sk:open' }],
  ];
  return { html, rows, media: cardMedia() };
}

export function imgPromptCard() {
  const html =
    '<h3>🎨 Рисуем картинку</h3>' +
    '<p>Напиши следующим сообщением, <b>что нарисовать</b> — чем детальнее, тем лучше.</p>' +
    '<blockquote expandable><p>Черновик придёт превьюшкой, потом финал появится здесь же — карточка превращается в готовую картинку.</p></blockquote>' +
    '<p><i>Или тыкни пример:</i></p>';
  const rows = IMG_EXAMPLES.map((x) => [{ text: x.emoji + ' ' + x.prompt.slice(0, 24) + '…', callback: 'img:ex:' + IMG_EXAMPLES.indexOf(x) }])
    .concat([[{ text: '⬅️ В меню', callback: 'nav:home' }]]);
  return { html, rows, media: cardMedia() };
}

// Карточка-процесс: «Рисую: …» (заголовок от модели приходит событием title)
export function imgProgressCard(title, prompt) {
  const t = title ? esc(String(title).slice(0, 120)) : esc(String(prompt || '').slice(0, 120));
  const more = title || (prompt && prompt.length > 120) ? (prompt && prompt.length > 120 ? '…' : '') : '';
  const html = '<h3>🎨 Рисую…</h3><p>' + t + more + '</p><p><i>Обычно 10–30 секунд. Черновик пришлём превьюшкой, финал появится здесь же.</i></p>';
  return { html, rows: [], media: cardMedia() };
}

export function imgErrorCard(errLine) {
  const html = '<h3>⚠️ Не вышло</h3><p>' + escHtmlLite(errLine) + '</p>';
  return { html, rows: [[{ text: '⬅️ В меню', callback: 'nav:home' }]], media: cardMedia() };
}

function escHtmlLite(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export const HOME_ROWS = [[{ text: '⬅️ В меню', callback: 'nav:home' }]];
