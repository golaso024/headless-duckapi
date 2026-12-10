// Inline keyboard callbacks: навигация карточки (меню ⇄ рисование ⇄ настройки)
// и переключатели настроек. Всё редактирует карточку НА МЕСТЕ (rich), без новых
// сообщений. Настройки — только в личном чате; в группах кнопки вежливо отклоняем.
import { api, InputFile } from 'sdk';
import { editOrResend, sendCard } from '../lib/rich.js';
import { startCard, imgPromptCard, threadsCard, skillsCard, presetsCard, IMG_EXAMPLES } from '../lib/cards.js';
import { settingsHtml, setSetting, getChatRow, modelName, EFFORTS, EFFORT_LABELS } from '../lib/settings.js';
import { runImg, setAwaitImg } from '../lib/imgflow.js';
import { getMemory } from '../lib/memory.js';
import { filesList } from '../lib/tools.js';
import { listThreads, createThread, deleteThread, getActiveThread, setActiveThread } from '../lib/threads.js';
import { listTasks, setTaskEnabled, deleteTask, createTask, PRESETS, runTask } from '../lib/scheduler.js';
import { touchUser, bumpDaily } from '../lib/metrics.js';

export default async function (cq) {
  if (!cq || !cq.id) return;
  const answer = (text) => api.answerCallbackQuery({
    callback_query_id: cq.id, text: text || undefined, show_alert: false,
  }).catch(() => { /* expired callback — fine */ });

  const data = String(cq.data || '');
  const chat = cq.message && cq.message.chat;
  if (!chat) return answer();
  const chatId = chat.id;
  const isPrivate = chat.type === 'private';

  // метрики кликов (никогда не ломаем поток)
  let uid = null;
  try {
    uid = cq.from ? await touchUser(cq.from, {}) : null;
    if (uid) await bumpDaily(uid, 'clicks');
  } catch (e) { /* — */ }

  try {
    // ── навигация (везде media: карточка несёт медиа-блок и морфит его) ──
    if (data === 'nav:home') {
      await setAwaitImg(chatId, false);
      const c = await startCard();
      await editOrResend(chatId, c.html, c.rows, { media: c.media });
      return answer();
    }
    if (data === 'settings:open') {
      await setAwaitImg(chatId, false);
      const s = await settingsHtml(chatId, null);
      await editOrResend(chatId, s.html, s.rows, { media: s.media });
      return answer();
    }
    if (data === 'img:new') {
      await setAwaitImg(chatId, true);
      const c = imgPromptCard();
      await editOrResend(chatId, c.html, c.rows, { media: c.media });
      return answer('Напиши описание картинки 👇');
    }

    // 📎 скачать memory.md документом
    if (data === 'mem:download') {
      const mem = await getMemory(chatId);
      if (!mem.trim()) return answer('📝 Память пуста — загрузи .md или попроси бота запомнить');
      const bytes = new TextEncoder().encode(mem);
      await api.sendDocument({
        chat_id: chatId,
        document: new InputFile(bytes, 'memory.md', { type: 'text/markdown' }),
      });
      return answer('Отправил 📎');
    }

    // 📁 скачать файлы чата (до 5 документами)
    if (data === 'files:send') {
      const files = await filesList(chatId);
      const names = Object.keys(files).slice(0, 5);
      if (!names.length) return answer('📁 Файлов пока нет — попроси бота что-нибудь сохранить');
      for (const n of names) {
        const bytes = new TextEncoder().encode(files[n].content);
        await api.sendDocument({
          chat_id: chatId,
          document: new InputFile(bytes, n, { type: 'text/markdown' }),
        }).catch(() => {});
      }
      return answer('Отправил ' + names.length + ' 📎');
    }

    // 🏠 меню НОВЫМ сообщением (кнопка на ответах ИИ — ответ не трогаем)
    if (data === 'menu:new') {
      await setAwaitImg(chatId, false);
      const c = await startCard();
      await sendCard(chatId, c.html, c.rows, { media: c.media });
      return answer();
    }

    // ── 💬 Чаты (виртуальные треды): список/свитч/создание/удаление ──
    if (data === 'threads:open') {
      await setAwaitImg(chatId, false);
      const list = await listThreads(chatId);
      const active = await getActiveThread(chatId);
      const c = threadsCard(list, active);
      await editOrResend(chatId, c.html, c.rows, { media: c.media });
      return answer();
    }
    const thS = data.match(/^th:switch:(\d+)$/);
    if (thS) {
      await setActiveThread(chatId, Number(thS[1]));
      const c = await startCard();
      await editOrResend(chatId, c.html, c.rows, { media: c.media });
      return answer('💬 Переключил чат');
    }
    if (data === 'th:new') {
      const list = await listThreads(chatId);
      const id = await createThread(chatId, 'Чат ' + (list.length + 1));
      await setActiveThread(chatId, id);
      const c = await startCard();
      await editOrResend(chatId, c.html, c.rows, { media: c.media });
      return answer('🆕 Чат создан и включён');
    }
    if (data === 'th:del') {
      const active = await getActiveThread(chatId);
      const ok = await deleteThread(chatId, active);
      const c = await startCard();
      await editOrResend(chatId, c.html, c.rows, { media: c.media });
      return answer(ok ? '🗑 Чат и его история удалены' : '«Общий» чат не удаляется');
    }

    // ── генерация по примеру ──
    const ex = data.match(/^img:ex:(\d+)$/);
    if (ex) {
      await setAwaitImg(chatId, false);
      const sample = IMG_EXAMPLES[Number(ex[1])];
      if (!sample) return answer('Пример не найден — опиши своими словами');
      const row = await getChatRow(chatId);
      await runImg(chatId, row, uid, sample.prompt);
      return answer('Рисую…');
    }

    // ── настройки кнопками (только личный чат) ──
    if (data.startsWith('set:')) {
      if (!isPrivate) return answer('⚙️ Настройки меняются в личном чате с ботом');
      const row = await getChatRow(chatId);

      const sm = data.match(/^set:model:(.+)$/);
      if (sm) {
        const res = await setSetting(chatId, row, 'model', sm[1], null);
        if (!res.ok) return answer(res.error ? String(res.error).replace(/<[^>]+>/g, '') : 'Не вышло');
        const s = await settingsHtml(chatId, null);
        await editOrResend(chatId, s.html, s.rows, { media: s.media });
        return answer('✅ ' + res.note);
      }
      // «слайдер» размышлений: set:effort (цикл) или set:effort:<value> (прямой выбор сегмента)
      const se = data.match(/^set:effort(?::([a-z]+))?$/);
      if (se) {
        let next;
        if (se[1] && EFFORTS.includes(se[1])) next = se[1];
        else {
          const i = EFFORTS.indexOf(row.effort);
          next = EFFORTS[(i + 1) % EFFORTS.length] || 'low';
        }
        await setSetting(chatId, row, 'effort', next, null);
        const s = await settingsHtml(chatId, null);
        await editOrResend(chatId, s.html, s.rows, { media: s.media });
        return answer('🧠 Размышления: ' + (EFFORT_LABELS[next] || next));
      }
      if (data === 'set:web') {
        const res = await setSetting(chatId, row, 'web', row.webSearch ? 'off' : 'on', null);
        const s = await settingsHtml(chatId, null);
        await editOrResend(chatId, s.html, s.rows, { media: s.media });
        return answer(res.ok ? '🌐 Веб-поиск: ' + (row.webSearch ? 'выкл' : 'вкл') : 'Не вышло');
      }
      if (data === 'set:news') {
        const res = await setSetting(chatId, row, 'news', row.newsSearch ? 'off' : 'on', null);
        const s = await settingsHtml(chatId, null);
        await editOrResend(chatId, s.html, s.rows, { media: s.media });
        return answer(res.ok ? '📰 Новости: ' + (row.newsSearch ? 'выкл' : 'вкл') : 'Не вышло');
      }
      if (data === 'set:weather') {
        const res = await setSetting(chatId, row, 'weather', row.weatherSearch ? 'off' : 'on', null);
        const s = await settingsHtml(chatId, null);
        await editOrResend(chatId, s.html, s.rows, { media: s.media });
        return answer(res.ok ? '⛅ Погода: ' + (row.weatherSearch ? 'выкл' : 'вкл') : 'Не вышло');
      }
      if (data === 'set:reset') {
        await setSetting(chatId, row, 'reset', '', null);
        const s = await settingsHtml(chatId, null);
        await editOrResend(chatId, s.html, s.rows, { media: s.media });
        return answer('🧹 История очищена');
      }
      return answer();
    }

    // ── 🧩 Скиллы: карточка, пресеты, вкл/выкл/удаление задач (личный чат) ──
    if (data === 'sk:open' || data.startsWith('sk:') || data.startsWith('task:')) {
      if (!isPrivate) return answer('🧩 Скиллы настраиваются в личном чате с ботом');
      await setAwaitImg(chatId, false);

      const renderSkills = async () => {
        const list = await listTasks(chatId);
        const c = skillsCard(list);
        await editOrResend(chatId, c.html, c.rows, { media: c.media });
      };

      if (data === 'sk:open') {
        await renderSkills();
        return answer();
      }
      // 🧩 на дайджесте/ответе — карточка скиллов НОВЫМ сообщением:
      // дайджест не является живой карточкой, морфить там нечего.
      if (data === 'sk:new') {
        await setAwaitImg(chatId, false);
        const list = await listTasks(chatId);
        const c = skillsCard(list);
        await sendCard(chatId, c.html, c.rows, { media: c.media });
        return answer();
      }
      if (data === 'sk:presets') {
        const c = presetsCard();
        await editOrResend(chatId, c.html, c.rows, { media: c.media });
        return answer();
      }
      const pr = data.match(/^sk:preset:(digest|news)$/);
      if (pr) {
        const p = PRESETS[pr[1]];
        const res = await createTask(chatId, {
          emoji: p.emoji, title: p.title, prompt: p.prompt,
          schedule: 'daily', hour: p.hour, flags: p.flags,
        });
        if (!res.ok) return answer('⚠️ ' + res.error);
        await renderSkills();
        return answer('✅ «' + p.title + '» — каждый день в ' + String(p.hour).padStart(2, '0') + ':00 МСК');
      }
      const tg = data.match(/^task:tgl:(\d+)$/);
      if (tg) {
        const list = await listTasks(chatId);
        const t = list.find((x) => x.id === Number(tg[1]));
        if (!t) return answer('Задача не найдена');
        await setTaskEnabled(chatId, t.id, !t.enabled);
        await renderSkills();
        return answer((!t.enabled ? '▶️ Включено' : '⏸ Выключено') + ' — «' + t.title + '»');
      }
      const td = data.match(/^task:del:(\d+)$/);
      if (td) {
        await deleteTask(chatId, Number(td[1]));
        await renderSkills();
        return answer('🗑 Задача удалена');
      }
      const toff = data.match(/^task:off:(\d+)$/); // кнопка ⏸ на самом дайджесте
      if (toff) {
        await setTaskEnabled(chatId, Number(toff[1]), false);
        return answer('⏸ Задача выключена — включить в 🧩 Скиллах');
      }
      // 🔄 ручной пуск: результат придёт отдельным сообщением, расписание
      // задачи не трогаем (once-задача всё равно сработает в свой срок)
      const trun = data.match(/^task:run:(\d+)$/);
      if (trun) {
        const list = await listTasks(chatId);
        const t = list.find((x) => x.id === Number(trun[1]));
        if (!t) return answer('Задача не найдена');
        await answer('🏃 Запускаю «' + t.title + '» — результат придёт отдельным сообщением');
        try {
          await runTask(t);
        } catch (e) {
          console.warn('[cb] task:run failed #' + t.id + ':', e && e.message ? e.message : e);
          await api.sendMessage({ chat_id: chatId, text: '⚠️ Не вышло запустить задачу — глянь логи или попробуй позже.' }).catch(() => {});
        }
        return;
      }
      return answer();
    }

    // ── легаси-кнопки из старых сообщений (модель:…, settings:…) ──
    return answer('Кнопки переехали в карточку — нажми /start');
  } catch (e) {
    console.error('[callback]', data, e && e.stack ? e.stack.slice(0, 500) : (e && e.description) || e);
    return answer('⚠️ Не прошло — попробуй ещё раз');
  }
}
