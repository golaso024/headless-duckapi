package com.golaso.duckwatch;

import android.util.Base64;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/** Мост к libduckjs.so: QuickJS + duckai.js целиком на устройстве. */
public class DuckJS {

    public interface Listener {
        void onDone(String text);
        void onError(String message);
    }

    public DuckJS() { }

    // Общий HTTP-клиент для fetch'ей ядра. ОБЯЗАТЕЛЬНО OkHttp: duck.ai режет
    // HTTP/1.1-клиенты 418 ERR_BN_LIMIT (проверено: node fetch и HttpURLConnection).
    // OkHttp договаривается по ALPN и ставит HTTP/2 — protocol=h2, duck.ai отвечает 200.
    static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .protocols(java.util.Arrays.asList(
                    okhttp3.Protocol.HTTP_2, okhttp3.Protocol.HTTP_1_1))
            .build();

    // ===== нативные методы (реализация в duckjs.c) =====
    public static native long nativeCreate();
    public native String nativeLoadModule(long h, byte[] src);
    public native String nativePoll(long h);
    public native void nativeRun(long h, String optsB64);
    public native void nativeResolve(long h, int id, int status, String headersB64, String bodyB64, String errB64);
    public native String nativeResult(long h);
    public native int nativeDone(long h);

    static final String PREFS_NAME = "duckwatch_cache";
    static final String STORE_URL = "https://duckwatch.local/__store__";
    static final long MIN_INTERVAL_MS = 3_000L;
    static final int[] BACKOFF_STEPS_SEC = new int[]{30, 60, 120, 240, 300};
    // Жёсткие лимиты локальной истории под часы: минимум трафика и ОЗУ.
    static final int MAX_LOCAL_HISTORY_MSGS = 6;       // до 3 последних пар вопрос/ответ
    static final int MAX_HISTORY_ITEM_CHARS = 350;     // обрезаем слишком длинные старые реплики
    static final int MAX_HISTORY_TOTAL_CHARS = 1200;   // общий потолок символов в истории
    static volatile int lastRequestCount = 0;
    static volatile byte[] cachedCoreBytes = null;

    static android.content.SharedPreferences prefs() {
        return App.ctx != null
                ? App.ctx.getSharedPreferences(PREFS_NAME, android.content.Context.MODE_PRIVATE)
                : null;
    }

    static JSONObject buildSeedCache() {
        JSONObject seed = new JSONObject();
        android.content.SharedPreferences sp = prefs();
        if (sp == null) return seed;
        try {
            String fe = sp.getString("duckai_fe_meta", null);
            if (fe != null && !fe.isEmpty()) seed.put("duckai_fe_meta", fe);
            String tk = sp.getString("duckai_token", null);
            if (tk != null && !tk.isEmpty()) seed.put("duckai_token", tk);
        } catch (Throwable ignore) { }
        return seed;
    }

    static void handleStoreWrite(String body) {
        android.content.SharedPreferences sp = prefs();
        if (sp == null || body == null || body.isEmpty()) return;
        try {
            JSONObject obj = new JSONObject(body);
            String k = obj.optString("k", "");
            if (!"duckai_fe_meta".equals(k) && !"duckai_token".equals(k)) return;
            android.content.SharedPreferences.Editor ed = sp.edit();
            if (obj.isNull("v")) ed.remove(k);
            else ed.putString(k, obj.getString("v"));
            ed.apply();
        } catch (Throwable ignore) { }
    }

    /** Остаток паузы после HTTP 429 (в секундах), либо 0 если можно отправлять. */
    static int cooldownRemainingSec() {
        android.content.SharedPreferences sp = prefs();
        if (sp == null) return 0;
        long rem = sp.getLong("cooldown_until", 0L) - System.currentTimeMillis();
        return rem > 0 ? (int) ((rem + 999L) / 1000L) : 0;
    }

    /** Остаток мягкого интервала между запросами (в секундах), либо 0. */
    static int minIntervalRemainingSec() {
        android.content.SharedPreferences sp = prefs();
        if (sp == null) return 0;
        long last = sp.getLong("last_req_ts", 0L);
        long rem = (last + MIN_INTERVAL_MS) - System.currentTimeMillis();
        return rem > 0 ? (int) ((rem + 999L) / 1000L) : 0;
    }

    static void recordRequestStart() {
        android.content.SharedPreferences sp = prefs();
        if (sp == null) return;
        sp.edit().putLong("last_req_ts", System.currentTimeMillis()).apply();
    }

    /** Включает паузу после HTTP 429 (по Retry-After или экспоненциальному откату). */
    static int record429(int retryAfterSec) {
        android.content.SharedPreferences sp = prefs();
        int strikes = sp != null ? sp.getInt("cooldown_strikes", 0) : 0;
        int waitSec;
        if (retryAfterSec > 0) {
            waitSec = Math.min(600, Math.max(10, retryAfterSec));
        } else {
            int idx = Math.min(strikes, BACKOFF_STEPS_SEC.length - 1);
            waitSec = BACKOFF_STEPS_SEC[idx];
        }
        if (sp != null) {
            sp.edit()
              .putLong("cooldown_until", System.currentTimeMillis() + waitSec * 1000L)
              .putInt("cooldown_strikes", Math.min(strikes + 1, BACKOFF_STEPS_SEC.length))
              .apply();
        }
        return waitSec;
    }

    static void recordSuccess() {
        android.content.SharedPreferences sp = prefs();
        if (sp == null) return;
        sp.edit().putInt("cooldown_strikes", 0).putLong("cooldown_until", 0L).apply();
    }

    static int parseRetryAfterSec(String v) {
        if (v == null || v.isEmpty()) return 0;
        try {
            int n = (int) Math.ceil(Double.parseDouble(v.trim()));
            return Math.max(0, n);
        } catch (Throwable ignore) {
            return 0;
        }
    }

    static class ReqStats {
        int count = 0;
        boolean hit429 = false;
        int retryAfterSec = 0;
    }

    static final long MODELS_TTL_MS = 24L * 60L * 60L * 1000L;
    static final String DEFAULT_MODEL = "gpt-5.4-mini";

    /** Описание модели duck.ai с доступными режимами рассуждений. */
    public static class ModelInfo {
        public final String id;
        public final String name;
        public final String[] efforts;
        public final boolean supportsReasoning;
        public final String bestReasoningEffort;

        public ModelInfo(String id, String name, String[] efforts) {
            this.id = id;
            this.name = (name == null || name.isEmpty()) ? id : name;
            this.efforts = efforts == null ? new String[0] : efforts;
            String best = null;
            for (String e : this.efforts) {
                if ("medium".equalsIgnoreCase(e)) { best = "medium"; break; }
            }
            if (best == null) {
                for (String e : this.efforts) {
                    if ("low".equalsIgnoreCase(e)) { best = "low"; break; }
                }
            }
            if (best == null) {
                for (String e : this.efforts) {
                    if (e != null && !e.isEmpty() && !"none".equalsIgnoreCase(e)) { best = e; break; }
                }
            }
            this.bestReasoningEffort = best;
            this.supportsReasoning = best != null;
        }
    }

    public interface ModelsListener {
        void onModels(java.util.List<ModelInfo> models, boolean fromNetwork);
        void onError(String message);
    }

    /** Встроенный запасной список (декабрь 2026) на случай офлайна/первого запуска. */
    static java.util.List<ModelInfo> defaultModels() {
        java.util.ArrayList<ModelInfo> list = new java.util.ArrayList<>();
        list.add(new ModelInfo("gpt-5.4-mini", "GPT-5.4 mini", new String[]{"none", "low", "medium"}));
        list.add(new ModelInfo("gpt-6-luna", "GPT-6 Luna", new String[]{"none", "low"}));
        list.add(new ModelInfo("claude-haiku-5-5", "Claude Haiku 5.5", new String[]{"none", "low"}));
        list.add(new ModelInfo("mistral-small-2603", "Mistral Small 4", new String[0]));
        list.add(new ModelInfo("tinfoil/gpt-oss-120b", "gpt-oss 120B", new String[]{"low"}));
        list.add(new ModelInfo("tinfoil/gemma4-31b", "Gemma 4 31B", new String[]{"none", "low"}));
        return list;
    }

    static java.util.List<ModelInfo> parseModelsJson(String raw) {
        java.util.ArrayList<ModelInfo> out = new java.util.ArrayList<>();
        if (raw == null || raw.isEmpty()) return out;
        try {
            JSONObject data = new JSONObject(raw);
            org.json.JSONArray arr = data.optJSONArray("models");
            if (arr == null) return out;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject m = arr.optJSONObject(i);
                if (m == null) continue;
                String id = m.optString("id", "").trim();
                if (id.isEmpty()) continue;
                if (m.has("entityHasAccess") && !m.optBoolean("entityHasAccess", true)) continue;
                String name = m.optString("name", id);
                org.json.JSONArray ea = m.optJSONArray("supportedReasoningEffort");
                String[] effs;
                if (ea != null) {
                    effs = new String[ea.length()];
                    for (int j = 0; j < ea.length(); j++) effs[j] = ea.optString(j, "");
                } else {
                    effs = new String[0];
                }
                out.add(new ModelInfo(id, name, effs));
            }
        } catch (Throwable ignore) { }
        return out;
    }

    /** Возвращает кэшированный список моделей (или запасной, если кэш пуст). */
    static java.util.List<ModelInfo> getCachedModels() {
        android.content.SharedPreferences sp = prefs();
        if (sp != null) {
            String raw = sp.getString("models_json", null);
            java.util.List<ModelInfo> parsed = parseModelsJson(raw);
            if (!parsed.isEmpty()) return parsed;
        }
        return defaultModels();
    }

    static boolean isModelsCacheFresh() {
        android.content.SharedPreferences sp = prefs();
        if (sp == null) return false;
        long ts = sp.getLong("models_ts", 0L);
        String raw = sp.getString("models_json", null);
        return raw != null && !raw.isEmpty() && (System.currentTimeMillis() - ts) < MODELS_TTL_MS;
    }

    /** Загружает актуальный список моделей с /duckchat/v1/models (кэш 24 ч, без запуска QuickJS). */
    static void fetchModelsAsync(boolean force, final ModelsListener cb) {
        if (!force && isModelsCacheFresh()) {
            cb.onModels(getCachedModels(), false);
            return;
        }
        int cool = cooldownRemainingSec();
        if (cool > 0) {
            cb.onError(L.t("Лимит 429 — пауза ещё " + cool + " с (использую кэш).",
                    "Rate limit 429 — wait " + cool + "s (using cache)."));
            return;
        }
        new Thread(() -> {
            Response resp = null;
            try {
                Request req = new Request.Builder()
                        .url("https://duck.ai/duckchat/v1/models")
                        .get()
                        .header("accept", "application/json")
                        .header("origin", "https://duck.ai")
                        .header("referer", "https://duck.ai/")
                        .build();
                resp = CLIENT.newCall(req).execute();
                int code = resp.code();
                if (code == 429) {
                    int ra = parseRetryAfterSec(resp.header("retry-after"));
                    int waitSec = record429(ra);
                    cb.onError(L.t("HTTP 429 на /models (пауза " + waitSec + " с).",
                            "HTTP 429 on /models (wait " + waitSec + "s)."));
                    return;
                }
                if (code < 200 || code >= 300) {
                    cb.onError(L.t("HTTP " + code + " при загрузке моделей.",
                            "HTTP " + code + " loading models."));
                    return;
                }
                String body = resp.body() != null ? resp.body().string() : "";
                java.util.List<ModelInfo> parsed = parseModelsJson(body);
                if (parsed.isEmpty()) {
                    cb.onError(L.t("Пустой список моделей от сервера.", "Empty model list from server."));
                    return;
                }
                android.content.SharedPreferences sp = prefs();
                if (sp != null) {
                    sp.edit()
                      .putString("models_json", body)
                      .putLong("models_ts", System.currentTimeMillis())
                      .apply();
                }
                cb.onModels(parsed, true);
            } catch (Throwable e) {
                cb.onError("Сеть: " + e.getClass().getSimpleName());
            } finally {
                if (resp != null) resp.close();
            }
        }, "duck-models").start();
    }

    static String getSelectedModel() {
        android.content.SharedPreferences sp = prefs();
        String m = sp != null ? sp.getString("selected_model", DEFAULT_MODEL) : DEFAULT_MODEL;
        return (m == null || m.isEmpty()) ? DEFAULT_MODEL : m;
    }

    static String getSelectedEffort() {
        android.content.SharedPreferences sp = prefs();
        String e = sp != null ? sp.getString("selected_effort", "none") : "none";
        return (e == null || e.isEmpty()) ? "none" : e;
    }

    static void saveSelection(String model, String effort) {
        android.content.SharedPreferences sp = prefs();
        if (sp == null) return;
        sp.edit()
          .putString("selected_model", model == null || model.isEmpty() ? DEFAULT_MODEL : model)
          .putString("selected_effort", effort == null || effort.isEmpty() ? "none" : effort)
          .apply();
    }

    static boolean isTtsEnabled() {
        android.content.SharedPreferences sp = prefs();
        return sp != null && sp.getBoolean("tts_enabled", false);
    }

    static void setTtsEnabled(boolean enabled) {
        android.content.SharedPreferences sp = prefs();
        if (sp != null) sp.edit().putBoolean("tts_enabled", enabled).apply();
    }

    // ===== высокоуровневый вызов чата =====

    /** Собирает компактный список сообщений: ограниченная история (user/assistant строго чередуются) + текущий вопрос. */
    static org.json.JSONArray buildMessages(String systemPrompt, java.util.List<String[]> history, String question) throws Exception {
        java.util.ArrayList<String[]> picked = new java.util.ArrayList<>();
        if (history != null && !history.isEmpty()) {
            int totalChars = 0;
            for (int i = history.size() - 1; i >= 0 && picked.size() < MAX_LOCAL_HISTORY_MSGS; i--) {
                String[] item = history.get(i);
                if (item == null || item.length < 2) continue;
                String role = item[0];
                String content = item[1] == null ? "" : item[1].trim();
                if (!"user".equals(role) && !"assistant".equals(role)) continue;
                if (content.isEmpty()) continue;
                if (content.length() > MAX_HISTORY_ITEM_CHARS) {
                    content = content.substring(0, MAX_HISTORY_ITEM_CHARS) + "…";
                }
                if (totalChars + content.length() > MAX_HISTORY_TOTAL_CHARS) break;
                totalChars += content.length();
                picked.add(new String[]{role, content});
            }
            java.util.Collections.reverse(picked);
            // История должна начинаться с user и заканчиваться assistant (перед новым user).
            while (!picked.isEmpty() && !"user".equals(picked.get(0)[0])) picked.remove(0);
            while (!picked.isEmpty() && "user".equals(picked.get(picked.size() - 1)[0])) {
                picked.remove(picked.size() - 1);
            }
        }
        org.json.JSONArray msgs = new org.json.JSONArray();
        String prevRole = null;
        for (String[] m : picked) {
            if (m[0].equals(prevRole)) continue; // защищаемся от двух подряд одинаковых ролей (HTTP 400)
            msgs.put(new JSONObject().put("role", m[0]).put("content", m[1]));
            prevRole = m[0];
        }
        if ("user".equals(prevRole)) msgs.remove(msgs.length() - 1);
        // Вшиваем инструкцию в текущий user-запрос: прямой API duck.ai не гарантирует поддержку role=system.
        String promptText = (systemPrompt != null && !systemPrompt.isEmpty())
                ? "[" + systemPrompt + "]\n\n" + question
                : question;
        msgs.put(new JSONObject().put("role", "user").put("content", promptText));
        return msgs;
    }

    /** Задаёт вопрос локально: ядро + челлендж-солвер выполняются на устройстве. */
    public void ask(String model, String question, final Listener cb) {
        ask(model, "none", null, null, question, cb);
    }

    /** Задаёт вопрос локально с опциональной системной инструкцией (обычный текст для экрана часов). */
    public void ask(String model, String systemPrompt, String question, final Listener cb) {
        ask(model, "none", systemPrompt, null, question, cb);
    }

    /** Задаёт вопрос локально с системной инструкцией и ограниченной историей диалога. */
    public void ask(String model, String systemPrompt, java.util.List<String[]> history, String question, final Listener cb) {
        ask(model, "none", systemPrompt, history, question, cb);
    }

    /** Задаёт вопрос локально с выбором режима рассуждений (effort), системной инструкцией и историей. */
    public void ask(String model, String effort, String systemPrompt, java.util.List<String[]> history, String question, final Listener cb) {
        int cool = cooldownRemainingSec();
        if (cool > 0) {
            cb.onError(L.t("Лимит 429 — пауза ещё " + cool + " с.",
                    "Rate limit 429 — wait " + cool + "s."));
            return;
        }
        int gap = minIntervalRemainingSec();
        if (gap > 0) {
            cb.onError(L.t("Подожди " + gap + " с перед следующим запросом.",
                    "Wait " + gap + "s before next request."));
            return;
        }
        final java.util.List<String[]> histCopy = history == null ? null : new java.util.ArrayList<>(history);
        recordRequestStart();
        final ReqStats reqStats = new ReqStats();
        lastRequestCount = 0;
        Thread t = new Thread(null, () -> {
            try {
                long h = nativeCreate();
                byte[] src = cachedCoreBytes;
                boolean fromOta = false;
                if (src == null) {
                    CoreUpdater.ActiveCore ac = CoreUpdater.loadActiveCore(App.ctx);
                    src = ac.bytes;
                    fromOta = ac.fromOta;
                    cachedCoreBytes = src;
                } else {
                    fromOta = CoreUpdater.hasValidOverride(App.ctx);
                }
                String lr;
                synchronized (DuckJS.class) {
                    lr = nativeLoadModule(h, src);
                }
                if (!"OK".equals(lr) && fromOta) {
                    CoreUpdater.rollbackToBundled(App.ctx);
                    src = readAsset("duckai.js");
                    cachedCoreBytes = src;
                    h = nativeCreate();
                    synchronized (DuckJS.class) {
                        lr = nativeLoadModule(h, src);
                    }
                }
                if (!"OK".equals(lr)) {
                    cb.onError(L.t("Ядро не загрузилось: " + lr, "Core failed to load: " + lr));
                    return;
                }
                org.json.JSONArray msgs = buildMessages(systemPrompt, histCopy, question);
                String eff = (effort == null || effort.isEmpty()) ? "none" : effort;
                String opts = new JSONObject()
                        .put("model", model)
                        .put("messages", msgs)
                        .put("effort", eff)
                        .put("maxRetries", 1)
                        .put("seedCache", buildSeedCache())
                        .toString();
                nativeRun(h, b64e(opts.getBytes(StandardCharsets.UTF_8)));

                long deadline = System.currentTimeMillis() + 300_000; // 5 минут максимум
                int idleTicks = 0;
                while (!isDone(h) && System.currentTimeMillis() < deadline) {
                    String poll = nativePoll(h);
                    if (poll.length() > 0) {
                        idleTicks = 0;
                        byte[] flat = b64d(poll);
                        String lines = new String(flat, StandardCharsets.UTF_8);
                        for (String line : lines.split("\n")) {
                            if (line.isEmpty()) continue;
                            handleRequest(h, line, reqStats);
                        }
                    } else {
                        // Адаптивный опрос: быстро на старте (5 мс), спокойнее в простое (до 40 мс).
                        long sleepMs = idleTicks < 4 ? 5L : (idleTicks < 16 ? 15L : 40L);
                        idleTicks++;
                        Thread.sleep(sleepMs);
                    }
                }
                lastRequestCount = reqStats.count;
                String res = nativeResult(h);
                if (res.isEmpty()) {
                    cb.onError(L.t("Таймаут: ядро не ответило за 5 минут.", "Timeout: core did not reply in 5 min."));
                    return;
                }
                byte[] raw = b64d(res);
                JSONObject j = new JSONObject(new String(raw, StandardCharsets.UTF_8));
                if (j.optBoolean("ok")) {
                    recordSuccess();
                    Object v = j.opt("value");
                    String text;
                    if (v instanceof String) text = (String) v;
                    else if (v instanceof JSONObject) {
                        JSONObject vo = (JSONObject) v;
                        text = vo.optString("text", "");
                        if (vo.has("image")) text += "\n[картинка сгенерирована — на часах v1 не показываем]";
                    } else text = String.valueOf(v);
                    if (text.isEmpty()) text = L.t("(пустой ответ)", "(empty reply)");
                    cb.onDone(text);
                } else {
                    String errMsg = j.optString("error", L.t("неизвестная ошибка", "unknown error"));
                    if (reqStats.hit429 || errMsg.contains("HTTP 429")) {
                        int ra = reqStats.retryAfterSec;
                        if (ra <= 0) {
                            java.util.regex.Matcher m = java.util.regex.Pattern
                                    .compile("retry after (\\d+)s").matcher(errMsg);
                            if (m.find()) {
                                try { ra = Integer.parseInt(m.group(1)); } catch (Throwable ignore) { }
                            }
                        }
                        int waitSec = record429(ra);
                        errMsg += L.t(" (пауза " + waitSec + " с)", " (cooldown " + waitSec + "s)");
                    }
                    cb.onError(errMsg);
                }
            } catch (Throwable e) {
                lastRequestCount = reqStats.count;
                cb.onError(L.t("Локальный режим: ", "Local mode: ") + e.getClass().getSimpleName() + " " + e.getMessage());
            }
        }, "duck-local", 8 * 1024 * 1024);
        t.setDaemon(true);
        t.start();
    }

    private boolean isDone(long h) { return nativeDone(h) == 1; }

    /** Обрабатывает один fetch от ядра: id|urlB|methodB|headersB|bodyB (OkHttp, HTTP/2) */
    private void handleRequest(long h, String line, ReqStats reqStats) {
        String[] p = line.split("\\|", -1);
        if (p.length < 5) return;
        int id = Integer.parseInt(p[0]);
        String url = new String(b64d(p[1]), StandardCharsets.UTF_8);
        String method = new String(b64d(p[2]), StandardCharsets.UTF_8);
        String headersJson = new String(b64d(p[3]), StandardCharsets.UTF_8);
        String body = new String(b64d(p[4]), StandardCharsets.UTF_8);

        // Виртуальный эндпоинт для сохранения кэша duckai.js в SharedPreferences (0 сетевых запросов).
        if (url.startsWith(STORE_URL)) {
            handleStoreWrite(body);
            nativeResolve(h, id, 200,
                    b64e("{}".getBytes(StandardCharsets.UTF_8)),
                    b64e("ok".getBytes(StandardCharsets.UTF_8)),
                    "");
            return;
        }

        reqStats.count++;
        int status = 0;
        String headersResp = "{}";
        String bodyResp = "";
        String err = null;
        try {
            JSONObject hs = new JSONObject(headersJson);
            // content-type уходит в RequestBody, остальное — по одному (OkHttp часть
            // имён переписывает сам: content-length, transfer-encoding и т.п.)
            String contentType = null;
            java.util.Iterator<String> it = hs.keys();
            while (it.hasNext()) {
                String k = it.next();
                if (k.equalsIgnoreCase("content-type")) contentType = hs.getString(k);
            }
            boolean hasBody = body != null && !body.isEmpty()
                    && !"GET".equalsIgnoreCase(method) && !"HEAD".equalsIgnoreCase(method);
            Request.Builder rb = new Request.Builder().url(url)
                    .method(method == null || method.isEmpty() ? "GET" : method.toUpperCase(java.util.Locale.US),
                            hasBody ? RequestBody.create(
                                    MediaType.parse(contentType == null ? "application/json" : contentType), body)
                            : null);
            it = hs.keys();
            while (it.hasNext()) {
                String k = it.next();
                if (k.equalsIgnoreCase("content-type") || k.equalsIgnoreCase("content-length")
                        || k.equalsIgnoreCase("transfer-encoding") || k.equalsIgnoreCase("host")) continue;
                try { rb.header(k, hs.getString(k)); } catch (Throwable skip) { }
            }
            Response resp = CLIENT.newCall(rb.build()).execute();
            try {
                status = resp.code();
                if (status == 429) {
                    reqStats.hit429 = true;
                    int ra = parseRetryAfterSec(resp.header("retry-after"));
                    if (ra > reqStats.retryAfterSec) reqStats.retryAfterSec = ra;
                }
                StringBuilder hj = new StringBuilder("{");
                boolean first = true;
                okhttp3.Headers rh = resp.headers();
                for (int i = 0; i < rh.size(); i++) {
                    if (!first) hj.append(',');
                    first = false;
                    hj.append(JSONObject.quote(rh.name(i).toLowerCase())).append(':')
                      .append(JSONObject.quote(rh.value(i) == null ? "" : rh.value(i)));
                }
                hj.append('}');
                headersResp = hj.toString();
                if (resp.body() != null) bodyResp = resp.body().string();
            } finally {
                resp.close();
            }
        } catch (Exception e) {
            err = e.getClass().getSimpleName() + (e.getMessage() != null ? ": " + e.getMessage() : "");
        }
        nativeResolve(h, id, status, b64e(headersResp.getBytes(StandardCharsets.UTF_8)),
                b64e(bodyResp.getBytes(StandardCharsets.UTF_8)),
                err == null ? "" : b64e(err.getBytes(StandardCharsets.UTF_8)));
    }

    // ===== утилиты =====

    static String b64e(byte[] b) {
        return Base64.encodeToString(b, Base64.NO_WRAP);
    }

    static byte[] b64d(String s) {
        return Base64.decode(s, Base64.NO_WRAP);
    }

    static byte[] readAsset(String name) throws Exception {
        InputStream in = App.ctx.getAssets().open(name);
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
        in.close();
        return bo.toByteArray();
    }

    static volatile boolean libLoaded = false;

    /** Загружает нативную библиотеку. */
    static void ensureLib() {
        if (libLoaded) return;
        try {
            System.loadLibrary("duckjs");
            libLoaded = true;
        } catch (Throwable t) {
            throw new RuntimeException("libduckjs.so не загрузился (" + t.getClass().getSimpleName() + "): " + t.getMessage(), t);
        }
    }

    /** Класс-держатель контекста (assets доступны через него). */
    public static class App {
        static android.content.Context ctx;
        public static void init(android.content.Context c) { ctx = c; }
    }
}
