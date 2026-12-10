import { api, fetch as sdkFetch } from 'sdk';
import { handleRefresh } from '../lib/widgets.js';

// widget_query (Bot API 10.4) — тапы внутри HTML-виджетов (погода 🔄, курсы 🔄).
// Обёртка как в других хендлерах: ни одно исключение не выходит наружу — 500 от
// вебхука заставляет Telegram ретраить апдейт, а спиннер в виджете висит до таймаута.
export default async function (query) {
  try {
    await handleRefresh(query, sdkFetch);
  } catch (e) {
    console.warn('widget_query:', e && (e.message || e.description));
    try {
      await api.answerWidgetQuery({ widget_query_id: query && query.id, data: '⚠️ Ещё раз' });
    } catch (e2) { /* 15-секундное окно могло истечь */ }
  }
}
