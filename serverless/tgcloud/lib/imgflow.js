// imgflow.js — генерация картинок (/img → теперь кнопкой): квота, прогресс на карточке
// (editOrResend, без спама сообщениями), превью-черновик, финал sendPhoto.
// Промпт попадает сюда из команды /img (скрытая) и из карточки «🎨 Нарисовать».
import { api, db, fetch as sdkFetch, InputFile } from 'sdk';
import { eq } from 'sdk/db';
import { config, messages } from '../schema.js';
import { chat as duckChat, b64ToBytes } from './duckai.js';
import { cleanText, friendlyError, escHtml } from './reply.js';
import { getCardRef, editCard, editOrResend } from './rich.js';
import { imgProgressCard, imgErrorCard, cardMedia } from './cards.js';
import { makeDuckStats, bumpDaily } from './metrics.js';
import { jpegToPng } from './imgconv.js';

const IMG_MODEL_DEFAULT = 'gpt-6-luna';

// ── флаг «ждём промпт» (кнопка 🎨 на карточке): config kv, до первого текста ──
export async function setAwaitImg(chatId, on) {
  const key = 'await_img:' + chatId;
  try {
    await db.delete(config).where(eq(config.key, key)).run();
    if (on) await db.insert(config).values({ key, value: '1' }).run();
  } catch (e) { /* не критично */ }
}

export async function isAwaitImg(chatId) {
  try {
    const r = await db.select().from(config).where(eq(config.key, 'await_img:' + chatId)).get();
    return !!r;
  } catch (e) { return false; }
}

async function imgConfig(key, fallback) {
  try {
    const r = await db.select().from(config).where(eq(config.key, key)).get();
    if (r && r.value !== null && r.value !== undefined && r.value !== '') return r.value;
  } catch (e) { /* config must never break the bot */ }
  return fallback;
}

// Мутная превьюшка для спойлер-эффекта: декодируем jpeg, ужимаем до ~18px,
// PNG — Telegram растянет = мыло. Ошибка декода → null (шлём черновик как есть).
function blurryBytes(img) {
  try { return jpegToPng(b64ToBytes(img.b64), 18).png; } catch (e) { return null; }
}

// Фолбэк: заменить мутный черновик на чёткую картинку тем же сообщением
// (editMessageMedia). Морф карточки не взялся → старый добрый путь.
async function deliverSpoiler(chatId, img, caption, placeholderMsgId, uid) {
  const bytes = b64ToBytes(img.b64);
  makeDuckStats().bump('duck_imgs');
  if (uid) await bumpDaily(uid, 'imgs');
  if (placeholderMsgId) {
    try {
      await api.editMessageMedia({
        chat_id: chatId, message_id: placeholderMsgId,
        media: { type: 'photo', media: new InputFile(bytes, 'img.jpg', { type: 'image/jpeg' }), caption },
      });
      return;
    } catch (e) {
      console.warn('[img] editMessageMedia failed:', e && e.description ? e.description : e);
      await api.deleteMessage({ chat_id: chatId, message_id: placeholderMsgId }).catch(() => {});
    }
  }
  await api.sendPhoto({
    chat_id: chatId,
    photo: new InputFile(bytes, 'img.jpg', { type: 'image/jpeg' }),
    caption,
  });
}

// Полный цикл генерации. Карточка морфится: промпт → «Рисую…» → готовая картинка
// (editCard с заменой медиа — одно сообщение на весь цикл).
export async function runImg(chatId, row, uid, prompt) {
  prompt = String(prompt || '').trim();
  if (prompt.length < 2) {
    await editOrResend(chatId,
      '<h3>🎨 Опиши, что нарисовать</h3><p>Напиши следующим сообщением — например, <i>«утёнок-космонавт в открытом космосе»</i>.</p>',
      [[{ text: '⬅️ В меню', callback: 'nav:home' }]], { media: cardMedia() });
    return;
  }

  const enabled = await imgConfig('img_enabled', 'true');
  if (enabled === 'false') {
    const c = imgErrorCard('🎨 Генерация сейчас выключена. Загляни позже.');
    await editOrResend(chatId, c.html, c.rows, { media: c.media });
    return;
  }

  // Дневных лимитов больше нет (решение владельца) — квоту duck.ai не каструем.
  const model = await imgConfig('img_model', IMG_MODEL_DEFAULT);
  const prog = imgProgressCard(null, prompt);
  await editOrResend(chatId, prog.html, prog.rows, { media: prog.media });
  api.sendChatAction({ chat_id: chatId, action: 'upload_photo' }).catch(() => {});

  let previewShown = false;
  let chain = Promise.resolve(); // serialize the async UI updates from stream callbacks

  try {
    const out = await duckChat({
      model,
      effort: 'none',
      webSearch: false,
      image: true,
      messages: [{ role: 'user', content: prompt }],
      fetchFn: sdkFetch,
      store: duckStore,
      stats: makeDuckStats(),
      onImageEvent: (ev) => {
        chain = chain.then(async () => {
          const ref = await getCardRef(chatId);
          if (!ref) return;
          if (ev.type === 'title') {
            const p = imgProgressCard(ev.title, prompt);
            await editCard(chatId, ref, p.html, p.rows, { media: p.media }).catch(() => {});
          } else if (ev.type === 'preview' && !previewShown && ev.b64) {
            // морф медиа карточки: аватарка → мутный черновик ВНУТРИ той же карточки
            previewShown = true;
            try {
              const blur = blurryBytes({ b64: ev.b64 });
              if (blur) {
                await editCard(chatId, ref,
                  '<img src="tg://photo?id=p1">' + imgProgressCard(ev.title || null, prompt).html,
                  [], { media: [{ id: 'p1', media: { type: 'photo', media: new InputFile(blur, 'blur.png', { type: 'image/png' }) } }] });
              }
            } catch (e) { /* превью — косметика */ }
          }
        }).catch(() => {});
      },
    });

    const img = (out && typeof out === 'object') ? out.image : null;
    const text = (out && typeof out === 'object') ? cleanText(out.text || '').trim() : '';
    await chain;

    if (!img) {
      const why = text || 'Модель не вернула картинку — попробуй переформулировать запрос 🙃';
      const ec = imgErrorCard(why.slice(0, 500));
      await editOrResend(chatId, ec.html, ec.rows, { media: ec.media });
      return;
    }

    // ФИНАЛ-МОРФ: та же карточка превращается в готовую картинку с кнопками.
    // ВАЖНО: html содержит <img src="tg://photo?id=p1"> — иначе медиа не отобразится;
    // кнопки приходят через rows (editCard добавит их сам) — дублей не будет.
    // Промпт — сноской <tg-footer> под изображением (не caption, не новое сообщение).
    const artwork = {
      html: '<img src="tg://photo?id=p1">' +
        '<tg-footer>🎨 ' + escHtml(prompt) + (text ? ' · ' + escHtml(text.slice(0, 120)) : '') + '</tg-footer>',
      rows: [
        [{ text: '🎨 Ещё раз', style: 'success', callback: 'img:new' }],
        [{ text: '⬅️ В меню', callback: 'nav:home' }],
      ],
      media: [{
        id: 'p1',
        media: {
          type: 'photo',
          media: new InputFile(b64ToBytes(img.b64), 'img.jpg', { type: 'image/jpeg' }),
        },
      }],
    };
    const ref = await getCardRef(chatId);
    let morphed = false;
    if (ref) {
      const r = await editCard(chatId, ref, artwork.html, artwork.rows, { media: artwork.media }).catch(() => ({ ok: false }));
      morphed = !!(r && r.ok);
    }
    if (!morphed) {
      // фолбэк: фото отдельно + карточка-меню (если морф медиа не взялся)
      await deliverSpoiler(chatId, img, '🎨 ' + prompt.slice(0, 800) + (text ? '\n\n' + text.slice(0, 180) : ''), null, uid);
      await editOrResend(chatId,
        '<h3>✅ Готово!</h3><p>Картинка выше. Хочешь ещё — жми кнопку.</p>',
        artwork.rows, { media: cardMedia() });
      return;
    }
    makeDuckStats().bump('duck_imgs');
    if (uid) await bumpDaily(uid, 'imgs');

    await db.insert(messages).values({ chatId, role: 'user', content: '/img ' + prompt.slice(0, 500), model }).run();
    await db.insert(messages).values({ chatId, role: 'assistant', content: '[🖼 картинка: ' + prompt.slice(0, 200) + ']', model }).run();
  } catch (e) {
    console.error('[img] failed:', e);
    if (uid) await bumpDaily(uid, 'errors');
    const ec = imgErrorCard('⚠️ ' + friendlyError(e));
    await editOrResend(chatId, ec.html, ec.rows, { media: ec.media });
  }
}

// L2 store for duckai.js: the solved challenge token and frontend metadata
// live in the `config` table, so they survive isolate restarts.
const duckStore = {
  async get(key) {
    const row = await db.select().from(config).where(eq(config.key, key)).get();
    return row ? row.value : null;
  },
  async set(key, value) {
    await db.delete(config).where(eq(config.key, key)).run();
    if (value != null) await db.insert(config).values({ key, value }).run();
  },
};
