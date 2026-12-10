// widgets.js — HTML-виджеты (Bot API 10.4) по текстовым триггерам в личке:
//   «погода в Москве» → виджет погоды (Open-Meteo, без ключа, кнопка 🔄 — widget_query);
//   «курс доллара» / «курс валют» → виджет курсов (open.er-api.com, конвертер локально);
//   «таймер 5 минут» → виджет-таймер (тикает сам в песочнице, вибро в конце).
// Виджет — самодостаточный HTML (≤32 КБ raw / ≤4096 Б zlib-9), сеть в нём ВЫКЛЮЧЕНА:
// данные бот кладёт в chat_data (≤1024 Б) при отправке и обновляет editMessageWidgetData.
// Тапы внутри виджета приходят в handlers/widget_query.js как widget_query.
import { db, api } from 'sdk';
import { eq } from 'sdk/db';
import { config } from '../schema.js';

/* ═══════════════════ ТРИГГЕРЫ ═══════════════════ */

// Разбор текста → {kind, ...} | null. Только точные шаблоны в начале строки,
// остальное уходит в ИИ-чат как раньше.
export function routeWidget(text) {
  const s = String(text || '').trim();
  let m;

  // погода в Москве / какая погода в Москве / что по погоде в Сочи / weather in london
  m = s.match(/^(?:(?:какая|какова|скажи)\s+|что\s+по\s+)?(?:погода|погоде|weather)\s+(?:в\s+|во\s+|in\s+)?[«"']?([\p{L}\p{N}][\p{L}\p{N}\s\-'.·]{1,60}?)\s*[»"']?\s*[?!.]*$/iu);
  if (m) {
    let city = m[1].replace(/\s+(?:сегодня|завтра|сейчас|теперь|today|tomorrow|now)$/i, '').trim();
    if (/^(?:сегодня|завтра|сейчас|теперь|today|tomorrow|now)$/i.test(city)) city = '';
    city = city.replace(/\s+/g, ' ');
    if (city.length >= 2) return { kind: 'weather', city };
  }

  // таймер 5 минут / таймер на 90 сек / поставь таймер 1ч / timer 10 m
  m = s.match(/^(?:поставь\s+|включи\s+|заведи\s+)?(?:таймер|timer)\s*(?:на)?\s*(\d{1,4})\s*(секунд\w*|сек|с|минут\w*|мин|м|час\w*|ч|h|m|s)?\s*[.!?]*$/iu);
  if (m) {
    const n = parseInt(m[1], 10);
    const u = String(m[2] || 'м').toLowerCase();
    const mult = /^(сек|с$|s)/.test(u) ? 1 : /^(ч|h)/.test(u) ? 3600 : 60;
    return { kind: 'timer', secs: n * mult };
  }

  // курс доллара / курс валют / курс евро к рублю
  // ВАЖНО: без \b после группы — \b в JS считает границу по ASCII \w и с кириллицей не работает.
  m = s.match(/^курс\s+(валют\w*|доллар\w*|usd|евро|eur|юан\w*|cny|фунт\w*|gbp|йен\w*|jpy|франк\w*|chf).*$/iu);
  if (m) {
    const k = m[1].toLowerCase();
    const base = /доллар|usd/.test(k) ? 'USD' : /евро|eur/.test(k) ? 'EUR' : /юан|cny/.test(k) ? 'CNY'
      : /фунт|gbp/.test(k) ? 'GBP' : /йен|jpy/.test(k) ? 'JPY' : /франк|chf/.test(k) ? 'CHF' : 'USD';
    return { kind: 'fx', base };
  }
  return null;
}

/* ═══════════════════ ПОГОДА ═══════════════════ */

// Открытый геокодинг Open-Meteo падежи матчит криво («Москве» → Москверо, США),
// поэтому: словарь популярных городов + мягкая морфология последнего слова,
// кандидаты пробуем по очереди, крупный город (pop ≥ 50k) или точное имя — сразу берём.
const CITY_DICT = {
  'мск': 'Москва', 'москва': 'Москва', 'москве': 'Москва', 'москву': 'Москва', 'москов': 'Москва',
  'спб': 'Санкт-Петербург', 'питер': 'Санкт-Петербург', 'питере': 'Санкт-Петербург',
  'петербурге': 'Санкт-Петербург', 'санкт-петербурге': 'Санкт-Петербург',
  'новосибирске': 'Новосибирск', 'екатеринбурге': 'Екатеринбург', 'казани': 'Казань', 'сочи': 'Сочи',
  'самаре': 'Самара', 'уфе': 'Уфа', 'омске': 'Омск', 'краснодаре': 'Краснодар', 'красноярске': 'Красноярск',
  'нижнем новгороде': 'Нижний Новгород', 'владивостоке': 'Владивосток', 'воронеже': 'Воронеж',
  'волгограде': 'Волгоград', 'саратове': 'Саратов', 'тюмени': 'Тюмень', 'тольятти': 'Тольятти',
  'ижевске': 'Ижевск', 'барнауле': 'Барнаул', 'ульяновске': 'Ульяновск', 'иркутске': 'Иркутск',
  'хабаровске': 'Хабаровск', 'ярославле': 'Ярославль', 'махачкале': 'Махачкала', 'томске': 'Томск',
  'оренбурге': 'Оренбург', 'кемерово': 'Кемерово', 'новокузнецке': 'Новокузнецк',
  'калининграде': 'Калининград', 'перми': 'Пермь', 'ростове': 'Ростов-на-Дону',
  'минске': 'Минск', 'киеве': 'Киев', 'алматы': 'Алматы', 'астане': 'Астана', 'ташкенте': 'Ташкент',
  'тбилиси': 'Тбилиси', 'ереване': 'Ереван', 'баку': 'Баку',
  'лондоне': 'London', 'париже': 'Париж', 'нью-йорке': 'New York', 'лос-анджелесе': 'Los Angeles',
  'чикаго': 'Чикаго', 'майами': 'Майами', 'торонто': 'Торонто', 'берлине': 'Берлин', 'риме': 'Рим',
  'мадриде': 'Мадрид', 'барселоне': 'Барселона', 'праге': 'Прага', 'венеции': 'Венеция',
  'флоренции': 'Флоренция', 'варшаве': 'Варшава', 'риге': 'Рига', 'вильнюсе': 'Вильнюс',
  'стокгольме': 'Стокгольм', 'осло': 'Осло', 'хельсинки': 'Хельсинки', 'копенгагене': 'Копенгаген',
  'токио': 'Токио', 'пекине': 'Пекин', 'шанхае': 'Шанхай', 'гонконге': 'Гонконг', 'сеуле': 'Сеул',
  'сингапуре': 'Сингапур', 'дели': 'Дели', 'каире': 'Каир', 'дубае': 'Дубай', 'стамбуле': 'Стамбул',
  'анталии': 'Анталья', 'амстердаме': 'Амстердам',
};

const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

function cityCandidates(city) {
  const key = norm(city);
  const out = [];
  const hit = CITY_DICT[key];
  if (hit) out.push(hit);
  const words = city.split(' ');
  const last = words[words.length - 1];
  const stem = last.slice(0, -2);
  const morphs = [];
  if (/(ом|ем)$/i.test(last) && last.length > 4) morphs.push(words.slice(0, -1).concat(stem).join(' '));
  if (/е$/i.test(last) && last.length > 2) morphs.push(words.slice(0, -1).concat(last.slice(0, -1) + 'а').join(' '));
  if (/и$/i.test(last) && last.length > 2) morphs.push(words.slice(0, -1).concat(last.slice(0, -1) + 'ь').join(' '));
  for (const c of morphs) if (!out.some((x) => norm(x) === norm(c))) out.push(c);
  if (!out.some((x) => norm(x) === key)) out.push(city);
  return out;
}

async function geoOnce(name, fetchFn) {
  try {
    const res = await fetchFn('https://geocoding-api.open-meteo.com/v1/search?name=' +
      encodeURIComponent(name) + '&count=1&language=ru&format=json', { headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const j = await res.json();
    const r = j && j.results && j.results[0];
    return r ? { name: r.name, admin1: r.admin1 || '', country: r.country || '', tz: r.timezone || 'UTC',
      la: r.latitude, ln: r.longitude, pop: r.population || 0 } : null;
  } catch (e) { return null; }
}

export async function geocode(city, fetchFn) {
  let fallback = null;
  for (const c of cityCandidates(city)) {
    const r = await geoOnce(c, fetchFn);
    if (!r) continue;
    if (r.pop >= 50000) return r;
    if (norm(r.name) === norm(c)) return r;
    if (!fallback) fallback = r;
  }
  return fallback;
}

// WMO weather code → человеческое описание (иконку рисует виджет)
const WMO_TXT = { 0: 'Ясно', 1: 'Преимущественно ясно', 2: 'Переменная облачность', 3: 'Пасмурно',
  45: 'Туман', 48: 'Изморозь', 51: 'Лёгкая морось', 53: 'Морось', 55: 'Сильная морось',
  56: 'Ледяная морось', 57: 'Сильная ледяная морось', 61: 'Небольшой дождь', 63: 'Дождь',
  65: 'Сильный дождь', 66: 'Ледяной дождь', 67: 'Сильный ледяной дождь', 71: 'Небольшой снег',
  73: 'Снег', 75: 'Сильный снег', 77: 'Снежные зёрна', 80: 'Ливень', 81: 'Сильный ливень',
  82: 'Очень сильный ливень', 85: 'Снежный ливень', 86: 'Сильный снежный ливень',
  95: 'Гроза', 96: 'Гроза с градом', 99: 'Сильная гроза с градом' };
const wmoTxt = (c) => WMO_TXT[c] || '';
const WD = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

export async function weatherByCoords(g, fetchFn) {
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + g.la + '&longitude=' + g.ln +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=4&timezone=auto&wind_speed_unit=ms';
  const res = await fetchFn(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('weather HTTP ' + res.status);
  const j = await res.json();
  const cur = j.current || {}, d = j.daily || {};
  const days = [];
  for (let i = 0; i < Math.min(4, (d.time || []).length); i++) {
    const wd = new Date(d.time[i] + 'T12:00:00Z').getUTCDay();
    days.push({ dw: i === 0 ? 'Сегодня' : WD[wd], wc: d.weather_code[i],
      hi: Math.round(d.temperature_2m_max[i]), lo: Math.round(d.temperature_2m_min[i]) });
  }
  return {
    k: 'wx', c: g.title || [g.name, g.admin1 && g.admin1 !== g.name ? g.admin1 : null, g.country]
      .filter(Boolean).join(', '),
    t: cur.temperature_2m, f: cur.apparent_temperature, h: cur.relative_humidity_2m,
    w: cur.wind_speed_10m, wc: cur.weather_code, tx: wmoTxt(cur.weather_code),
    lt: String(cur.time || ''), d: days, la: g.la, ln: g.ln, tz: g.tz, ts: Math.floor(Date.now() / 1000),
  };
}

export async function weatherState(city, fetchFn) {
  const g = await geocode(city, fetchFn);
  if (!g) return { error: 'Город «' + city + '» не нашёл — попробуй уточнить название' };
  try {
    return { state: await weatherByCoords(g, fetchFn) };
  } catch (e) {
    return { error: 'Сервис погоды не отвечает, попробуй позже' };
  }
}

/* ═══════════════════ КУРСЫ ВАЛЮТ ═══════════════════ */

export async function fxState(base, fetchFn) {
  let j;
  try {
    const res = await fetchFn('https://open.er-api.com/v6/latest/USD', { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error('fx HTTP ' + res.status);
    j = await res.json();
  } catch (e) {
    return { error: 'Сервис курсов не отвечает, попробуй позже' };
  }
  if (!j || !j.rates || !j.rates.RUB) return { error: 'Сервис курсов вернул ерунду, попробуй позже' };
  const r = {};
  for (const c of ['USD', 'EUR', 'CNY', 'GBP', 'JPY', 'CHF', 'RUB']) r[c] = j.rates[c];
  return { state: { k: 'fx', r, base: base || 'USD', ui: String(j.time_last_update_utc || '').slice(5, 16),
    ts: Math.floor(Date.now() / 1000) } };
}

/* ═══════════════════ ТАЙМЕР ═══════════════════ */

export function timerHuman(secs) {
  if (secs < 60) return secs + ' сек';
  if (secs < 3600) return Math.round(secs / 60) + ' мин';
  const h = Math.floor(secs / 3600), m = Math.round((secs % 3600) / 60);
  return m ? h + ' ч ' + m + ' мин' : h + ' ч';
}

/* ═══════════════════ HTML ВИДЖЕТОВ ═══════════════════
   Без template-литералов — рендер строками, как в wordslebot. */

export const WEATHER_HTML = [
'<style>',
'body{margin:0;padding:10px 14px;font-family:system-ui,-apple-system,Segoe UI,sans-serif;-webkit-tap-highlight-color:transparent}',
'.h{display:flex;justify-content:space-between;align-items:baseline;gap:8px}',
'.ct{font-size:14px;font-weight:700;overflow-wrap:anywhere}',
'.lc{color:var(--tg-theme-hint-color);font-size:11px;white-space:nowrap}',
'.mn{display:flex;align-items:center;gap:12px;margin:4px 0 0}',
'.ic{font-size:38px;line-height:1}',
'.tp{font-size:32px;font-weight:700;line-height:1.1}',
'.ds{font-size:13px;color:var(--tg-theme-hint-color);margin:0 0 6px}',
'.mt{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px;color:var(--tg-theme-hint-color);margin-bottom:8px}',
'.fd{display:flex;gap:6px}',
'.fd>div{flex:1;text-align:center;background:var(--tg-theme-secondary-bg-color);border-radius:8px;padding:6px 2px;font-size:11px}',
'.fd .i{font-size:16px;line-height:1.4}',
'.fd .hi{font-weight:700}',
'.fd .lo{color:var(--tg-theme-hint-color)}',
'.ft{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}',
'.up{font-size:10px;color:var(--tg-theme-hint-color)}',
'button{font-size:12px}',
'</style>',
'<div class="h"><div class="ct" id="ct"></div><div class="lc" id="lc"></div></div>',
'<div class="mn"><div class="ic" id="ic"></div><div class="tp" id="tp"></div></div>',
'<div class="ds" id="ds"></div>',
'<div class="mt" id="mt"></div>',
'<div class="fd" id="fd"></div>',
'<div class="ft"><div class="up" id="up"></div><button id="rf">🔄 Обновить</button></div>',
'<script>',
'var T=window.TelegramWidget,S=null;',
'function p(){try{S=JSON.parse(T.chatData||"null")}catch(e){S=null}}',
'function ic(c){var M={0:"☀️",1:"🌤️",2:"⛅",3:"☁️",45:"🌫️",48:"🌫️",51:"🌦️",53:"🌦️",55:"🌧️",56:"🌧️",57:"🌧️",61:"🌧️",63:"🌧️",65:"🌧️",66:"🌧️",67:"🌧️",71:"🌨️",73:"🌨️",75:"🌨️",77:"❄️",80:"🌧️",81:"🌧️",82:"🌧️",85:"🌨️",86:"🌨️",95:"⛈️",96:"⛈️",99:"⛈️"};return M[c]||"🌡️"}',
'function r(){p();var g=function(i){return document.getElementById(i)};',
' if(!S){g("ds").textContent="Нет данных";return}',
' g("ct").textContent=S.c;g("lc").textContent=S.lt?String(S.lt).slice(11,16):"";',
' g("ic").textContent=ic(S.wc);g("tp").textContent=(S.t>0?"+":"")+Math.round(S.t*10)/10+"°";',
' g("ds").textContent=S.tx||"";',
' g("mt").textContent="Ощущается "+Math.round(S.f)+"° · 💨 "+S.w+" м/с · 💧 "+S.h+"%";',
' var f="",i;for(i=0;i<S.d.length;i++)f+=\'<div><div>\'+S.d[i].dw+"</div><div class=i>"+ic(S.d[i].wc)+"</div><div><span class=hi>"+S.d[i].hi+"°</span> <span class=lo>"+S.d[i].lo+"°</span></div></div>";',
' g("fd").innerHTML=f;',
' g("up").textContent="Обновлено "+String(S.lt).slice(11,16)+" (местное)";}',
'document.getElementById("rf").addEventListener("click",function(){var b=this;if(b.disabled)return;',
' b.disabled=true;T.request("r").then(function(){b.disabled=false;},function(e){b.disabled=false;b.textContent=e.code==="RATE_LIMITED"?"⏳":"⚠️";});});',
'if(T)T.onEvent("chatDataChanged",r);r();if(T)T.ready();',
'<\/script>',
].join('\n');

export const FX_HTML = [
'<style>',
'body{margin:0;padding:10px 14px;font-family:system-ui,-apple-system,Segoe UI,sans-serif;-webkit-tap-highlight-color:transparent}',
'.h{display:flex;justify-content:space-between;align-items:baseline}',
'.ti{font-size:14px;font-weight:700}',
'.up{font-size:10px;color:var(--tg-theme-hint-color)}',
'.rw{display:flex;justify-content:space-between;align-items:baseline;padding:6px 0;border-bottom:1px solid var(--tg-theme-section-separator-color);font-size:13px}',
'.rw:last-of-type{border-bottom:none}',
'.v{font-weight:700;font-variant-numeric:tabular-nums}',
'.cv{background:var(--tg-theme-secondary-bg-color);border-radius:10px;padding:8px 10px;margin-top:8px}',
'.ln{font-size:15px;font-weight:700;font-variant-numeric:tabular-nums;margin:2px 0 8px}',
'.ch{display:flex;gap:5px}',
'.ch button{flex:1;font-size:12px;padding:6px 0}',
'.ch button.on{outline:2px solid var(--tg-theme-button-color)}',
'.am{display:flex;gap:5px;margin-top:5px}',
'.st{font-size:10px;color:var(--tg-theme-hint-color);margin-top:6px;min-height:12px;text-align:right}',
'</style>',
'<div class="h"><div class="ti">💱 Курс к рублю</div><div class="up" id="up"></div></div>',
'<div id="rs"></div>',
'<div class="cv"><div class="ln" id="ln"></div>',
'<div class="ch" id="cb"></div>',
'<div class="am" id="ab"></div>',
'<button id="rf" style="width:100%;margin-top:5px;font-size:12px">🔄 Обновить</button>',
'<div class="st" id="st"></div></div>',
'<script>',
'var T=window.TelegramWidget,S=null,base=null,amt=100;',
'var CUR=["USD","EUR","CNY","GBP"],AMS=[1,10,100,1000];',
'function p(){try{S=JSON.parse(T.chatData||"null")}catch(e){S=null}}',
'function rub(x){if(!S||!S.r||!S.r.RUB||!S.r[base])return"—";var v=x*S.r.RUB/S.r[base];',
' return v>=1000?String(Math.round(v)).replace(/\\B(?=(\\d{3})+(?!\\d))/g," "):v.toFixed(2)}',
'function r(){p();if(!S)return;if(!base)base=S.base||"USD";var g=function(i){return document.getElementById(i)};',
' g("up").textContent=S.ui||"";',
' var h="",i;for(i=0;i<CUR.length;i++){var c=CUR[i],v=S.r&&S.r.RUB&&S.r[c]?S.r.RUB/S.r[c]:null;',
'  h+=\'<div class="rw"><span>1 \'+c+"</span><span class=v>"+(v==null?"—":(v>=1000?String(Math.round(v)).replace(/\\B(?=(\\d{3})+(?!\\d))/g," "):v.toFixed(2))+" ₽")+"</span></div>";}',
' g("rs").innerHTML=h;',
' var cb="",ab="";',
' for(i=0;i<CUR.length;i++)cb+=\'<button data-a="b:\'+CUR[i]+\'"\'+(CUR[i]===base?" class=on":"")+">"+CUR[i]+"</button>";',
' for(i=0;i<AMS.length;i++)ab+=\'<button data-a="a:\'+AMS[i]+\'"\'+(AMS[i]===amt?" class=on":"")+">"+AMS[i]+"</button>";',
' g("cb").innerHTML=cb;g("ab").innerHTML=ab;',
' g("ln").textContent=amt+" "+base+" = "+rub(amt)+" ₽";',
' g("st").textContent="";}',
'document.addEventListener("click",function(e){var b=e.target.closest("button[data-a]");if(!b)return;',
' var a=b.getAttribute("data-a");if(a.indexOf("b:")===0){base=a.slice(2);r();return;}',
' if(a.indexOf("a:")===0){amt=parseInt(a.slice(2),10)||1;r();return;}});',
'document.getElementById("rf").addEventListener("click",function(){var b=this;if(b.disabled)return;b.disabled=true;',
' var s=document.getElementById("st");s.textContent="Обновляю…";',
' T.request("r").then(function(a){b.disabled=false;s.textContent=a&&a.result?a.result:"";},',
'  function(e){b.disabled=false;s.textContent=e.code==="RATE_LIMITED"?"⏳ Слишком часто":"⚠️ "+e.code;});});',
'if(T)T.onEvent("chatDataChanged",r);r();if(T)T.ready();',
'<\/script>',
].join('\n');

export const TIMER_HTML = [
'<style>',
'body{margin:0;padding:14px;text-align:center;font-family:system-ui,-apple-system,Segoe UI,sans-serif}',
'.lb{font-size:12px;color:var(--tg-theme-hint-color)}',
'.cd{font-size:44px;font-weight:700;font-variant-numeric:tabular-nums;margin:4px 0 10px;line-height:1}',
'.br{height:6px;background:var(--tg-theme-secondary-bg-color);border-radius:3px;overflow:hidden}',
'.fl{height:100%;width:100%;background:var(--tg-theme-button-color);border-radius:3px}',
'.dn{display:none;font-size:17px;font-weight:700;margin-top:8px}',
'.old{display:none;font-size:12px;color:var(--tg-theme-hint-color);margin-top:8px}',
'</style>',
'<div class="lb" id="lb"></div>',
'<div class="cd" id="cd"></div>',
'<div class="br" id="bwrap"><div class="fl" id="fl"></div></div>',
'<div class="dn" id="dn">⏰ Время вышло!</div>',
'<script>',
'var T=window.TelegramWidget,S=null,iv=0,done=false;',
'try{done=localStorage.getItem("tm")=="1"}catch(e){}',
'function p(){try{S=JSON.parse(T.chatData||"null")}catch(e){S=null}}',
'function fmt(ms){var s=Math.max(0,Math.ceil(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;',
' return (h?h+":"+String(m).padStart(2,"0"):String(m))+":"+String(x).padStart(2,"0")}',
'function stop(){if(iv){clearInterval(iv);iv=0}}',
'function tick(){if(!S)return;var left=S.t-Date.now();',
' var g=function(i){return document.getElementById(i)};',
' if(left<=0){stop();g("cd").textContent="0:00";g("fl").style.width="0%";',
'  g("dn").style.display="block";g("bwrap").style.display="none";',
'  if(!done){done=true;try{localStorage.setItem("tm","1")}catch(e){}',
'   if(T&&T.HapticFeedback)try{T.HapticFeedback.notificationOccurred("success")}catch(e){}}',
'  return;}',
' g("cd").textContent=fmt(left);g("fl").style.width=Math.max(0,left/S.d*100)+"%";}',
'function start(){stop();p();if(!S||!S.t)return;',
' if(Date.now()>=S.t){tick();return;}',
' if(!done)iv=setInterval(tick,500);tick();}',
'if(T)T.onEvent("chatDataChanged",start);start();if(T)T.ready();',
'<\/script>',
].join('\n');

/* ═══════════════════ ОТПРАВКА ═══════════════════ */

// Память для кнопки «Обновить»: ключ wg:<chatId>:<msgId> → JSON(payload).
// wgl:<chatId> хранит ключ прошлого виджета чата — при новом виджете старый удаляем.
async function remember(chatId, msgId, payload) {
  const linkKey = 'wgl:' + chatId;
  const prev = await db.select().from(config).where(eq(config.key, linkKey)).get();
  if (prev && prev.value && prev.value !== 'wg:' + chatId + ':' + msgId) {
    await db.delete(config).where(eq(config.key, prev.value)).run();
  }
  await db.delete(config).where(eq(config.key, linkKey)).run();
  await db.insert(config).values({ key: 'wg:' + chatId + ':' + msgId, value: JSON.stringify(payload) }).run();
  await db.insert(config).values({ key: linkKey, value: 'wg:' + chatId + ':' + msgId }).run();
}

export async function sendWeatherWidget(chatId, state, fetchFn) {
  const sent = await api.sendWidget({
    chat_id: chatId, html: WEATHER_HTML, chat_data: JSON.stringify(state),
    allow_queries: true, caption: '🌤 Погода: ' + state.c + ' — Open-Meteo',
  });
  if (sent && sent.message_id) {
    await remember(chatId, sent.message_id, { k: 'wx', la: state.la, ln: state.ln, c: state.c, tz: state.tz });
  }
  return sent;
}

export async function sendFxWidget(chatId, state) {
  const sent = await api.sendWidget({
    chat_id: chatId, html: FX_HTML, chat_data: JSON.stringify(state),
    allow_queries: true, caption: '💱 Курс валют к рублю на ' + state.ui,
  });
  if (sent && sent.message_id) await remember(chatId, sent.message_id, { k: 'fx', base: state.base || 'USD' });
  return sent;
}

export async function sendTimerWidget(chatId, secs) {
  const t = Date.now() + secs * 1000;
  const end = new Date(Math.floor(Date.now() / 1000 + secs) * 1000 + 3 * 3600 * 1000);
  const sent = await api.sendWidget({
    chat_id: chatId, html: TIMER_HTML,
    chat_data: JSON.stringify({ k: 'tm', t, d: secs * 1000 }),
    caption: '⏱ Таймер ' + timerHuman(secs) + ' — прозвонит в ' + end.toISOString().slice(11, 16) + ' МСК',
  });
  return sent;
}

// Роутер триггера → отправка виджета. Возвращает Message (или текст-ошибку отправляет сам).
export async function runWidgetTrigger(wid, chatId, fetchFn) {
  if (wid.kind === 'weather') {
    const res = await weatherState(wid.city, fetchFn);
    if (res.error) { await api.sendMessage({ chat_id: chatId, text: '🙁 ' + res.error }); return null; }
    return sendWeatherWidget(chatId, res.state, fetchFn);
  }
  if (wid.kind === 'fx') {
    const res = await fxState(wid.base, fetchFn);
    if (res.error) { await api.sendMessage({ chat_id: chatId, text: '⚠️ ' + res.error }); return null; }
    return sendFxWidget(chatId, res.state);
  }
  if (wid.kind === 'timer') {
    const secs = wid.secs;
    if (!(secs >= 10 && secs <= 86400)) {
      await api.sendMessage({ chat_id: chatId, text: '⏱ Таймер ставлю от 10 секунд до 24 часов.' });
      return null;
    }
    return sendTimerWidget(chatId, secs);
  }
  return null;
}

/* ═══════════════════ ОБНОВЛЕНИЕ (widget_query) ═══════════════════ */

// Вызывается из handlers/widget_query.js: data 'r' — перезабор данных и правка chat_data.
export async function handleRefresh(q, fetchFn) {
  const data = String((q && q.data) || '');
  const chatId = q && q.chat && q.chat.id;
  const msgId = q && q.message_id;
  const ans = async (text) => {
    try { await api.answerWidgetQuery({ widget_query_id: q.id, ...(text ? { data: text } : {}) }); } catch (e) { /* не критично */ }
  };
  if (!chatId || !msgId) { await ans(''); return; }

  const row = await db.select().from(config).where(eq(config.key, 'wg:' + chatId + ':' + msgId)).get();
  let st;
  try { st = row && row.value ? JSON.parse(row.value) : null; } catch (e) { st = null; }
  if (!st || data !== 'r') { await ans(''); return; }

  // Правка с теми же данными падает «message is not modified» — по докам считаем успехом.
  const edit = async (chatData) => {
    try {
      await api.editMessageWidgetData({ chat_id: chatId, message_id: msgId, chat_data: chatData });
    } catch (e) {
      if (!/not modified/i.test(String((e && e.description) || e))) throw e;
    }
  };

  if (st.k === 'wx') {
    const g = { la: st.la, ln: st.ln, name: st.c, admin1: '', country: '', tz: st.tz, title: st.c };
    const state = await weatherByCoords(g, fetchFn);
    await edit(JSON.stringify(state));
    await ans('✅ Обновлено');
    return;
  }
  if (st.k === 'fx') {
    const res = await fxState(st.base || 'USD', fetchFn);
    if (res.error) { await ans('⚠️ ' + res.error); return; }
    await edit(JSON.stringify(res.state));
    await ans('✅ Курсы обновлены');
    return;
  }
  await ans('');
}
