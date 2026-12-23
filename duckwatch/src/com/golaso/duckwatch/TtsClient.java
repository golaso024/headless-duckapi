package com.golaso.duckwatch;

import android.content.Context;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.MediaPlayer;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;

import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * Опциональный клиент внешней озвучки (ElevenLabs / Fish Audio / Piper / OpenAI audio/speech)
 * + 24-часовой кэш списка моделей и голосов ElevenLabs.
 */
final class TtsClient {

    interface Callback {
        void onError(String message);
    }

    static class ElItem {
        final String id;
        final String label;

        ElItem(String id, String label) {
            this.id = id;
            this.label = label;
        }
    }

    interface ElCatalogCallback {
        void onLoaded(List<ElItem> models, List<ElItem> voices, boolean fromNetwork);
        void onError(String message);
    }

    interface ServerVoicesCallback {
        void onLoaded(List<ElItem> voices, String serverDefault, boolean fromNetwork);
        void onError(String message);
    }

    private static final long EL_CACHE_TTL_MS = 24L * 60L * 60L * 1000L;
    private static final MediaType JSON_TYPE = MediaType.parse("application/json; charset=utf-8");
    private static final AtomicInteger PLAY_SEQ = new AtomicInteger(0);
    private static volatile MediaPlayer activePlayer = null;

    // ===== Кэш и загрузка голосов VPS (Kokoro / Piper /v1/audio/voices, 24 ч) =====

    static List<ElItem> parseServerVoices(String raw) {
        List<ElItem> out = new ArrayList<>();
        if (raw == null || raw.isEmpty()) return out;
        try {
            JSONObject obj = new JSONObject(raw);
            JSONArray arr = obj.optJSONArray("voices");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    Object item = arr.opt(i);
                    String id = "";
                    String eng = "";
                    if (item instanceof JSONObject) {
                        id = ((JSONObject) item).optString("id", "").trim();
                        eng = ((JSONObject) item).optString("engine", "").trim();
                    } else if (item instanceof String) {
                        id = ((String) item).trim();
                    }
                    if (id.isEmpty()) continue;
                    String lbl = eng.isEmpty() ? id : (id + " · " + eng);
                    out.add(new ElItem(id, lbl));
                }
            }
        } catch (Throwable ignore) { }
        return out;
    }

    static List<ElItem> getCachedServerVoices() {
        SharedPreferences sp = Prefs.get();
        if (sp != null) {
            return parseServerVoices(sp.getString("srv_voices_json", null));
        }
        return new ArrayList<>();
    }

    static boolean isServerVoicesCacheFresh() {
        SharedPreferences sp = Prefs.get();
        if (sp == null) return false;
        long ts = sp.getLong("srv_voices_ts", 0L);
        String raw = sp.getString("srv_voices_json", null);
        return raw != null && !raw.isEmpty() && (System.currentTimeMillis() - ts) < EL_CACHE_TTL_MS;
    }

    static void fetchServerVoicesAsync(boolean force, ServerVoicesCallback cb) {
        final String url = Prefs.deriveServerVoicesUrl();
        if (url.isEmpty()) {
            cb.onError(L.t("Сначала настрой Server URL.", "Configure Server URL first."));
            return;
        }
        if (Prefs.isInsecureHttp(url) && !Prefs.isInsecureHttpConfirmed()) {
            cb.onError(L.t("HTTP не подтверждён в настройках.", "HTTP not confirmed in Settings."));
            return;
        }
        if (!force && isServerVoicesCacheFresh()) {
            SharedPreferences sp = Prefs.get();
            String def = sp != null ? sp.getString("srv_voices_default", "") : "";
            cb.onLoaded(getCachedServerVoices(), def, false);
            return;
        }
        final String srvKey = Prefs.getServerKey();
        new Thread(() -> {
            Response resp = null;
            try {
                Request.Builder rb = new Request.Builder()
                        .url(url)
                        .get()
                        .header("accept", "application/json");
                if (!srvKey.isEmpty()) rb.header("authorization", "Bearer " + srvKey);
                resp = DuckJS.CLIENT.newCall(rb.build()).execute();
                int code = resp.code();
                String raw = resp.body() != null ? resp.body().string() : "";
                if (code < 200 || code >= 300) {
                    throw new IllegalStateException(formatHttpError("Server voices", code, raw));
                }
                List<ElItem> list = parseServerVoices(raw);
                String def = "";
                try { def = new JSONObject(raw).optString("default", ""); } catch (Throwable ignore) { }
                SharedPreferences sp = Prefs.get();
                if (sp != null) {
                    sp.edit()
                      .putString("srv_voices_json", raw)
                      .putString("srv_voices_default", def)
                      .putLong("srv_voices_ts", System.currentTimeMillis())
                      .apply();
                }
                cb.onLoaded(list, def, true);
            } catch (Throwable e) {
                String m = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                cb.onError(m);
            } finally {
                if (resp != null) resp.close();
            }
        }, "duck-srv-voices").start();
    }

    private TtsClient() { }

    static void stop() {
        PLAY_SEQ.incrementAndGet();
        releasePlayer();
    }

    private static synchronized void releasePlayer() {
        MediaPlayer mp = activePlayer;
        activePlayer = null;
        if (mp != null) {
            try { if (mp.isPlaying()) mp.stop(); } catch (Throwable ignore) { }
            try { mp.release(); } catch (Throwable ignore) { }
        }
    }

    // ===== Кэш и загрузка моделей/голосов ElevenLabs (24 ч) =====

    static List<ElItem> defaultElModels() {
        List<ElItem> out = new ArrayList<>();
        out.add(new ElItem("eleven_flash_v2_5", "Eleven Flash v2.5 (быстрая)"));
        out.add(new ElItem("eleven_turbo_v2_5", "Eleven Turbo v2.5"));
        out.add(new ElItem("eleven_multilingual_v2", "Eleven Multilingual v2"));
        return out;
    }

    static List<ElItem> parseElModels(String raw) {
        List<ElItem> out = new ArrayList<>();
        if (raw == null || raw.isEmpty()) return out;
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject m = arr.optJSONObject(i);
                if (m == null) continue;
                if (!m.optBoolean("can_do_text_to_speech", false)) continue;
                String id = m.optString("model_id", "").trim();
                if (id.isEmpty()) continue;
                String name = m.optString("name", id).trim();
                out.add(new ElItem(id, name.equals(id) ? id : (name + " (" + id + ")")));
            }
        } catch (Throwable ignore) { }
        return out;
    }

    static List<ElItem> parseElVoices(String raw) {
        List<ElItem> out = new ArrayList<>();
        if (raw == null || raw.isEmpty()) return out;
        try {
            JSONObject obj = new JSONObject(raw);
            JSONArray arr = obj.optJSONArray("voices");
            if (arr == null) return out;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject v = arr.optJSONObject(i);
                if (v == null) continue;
                String id = v.optString("voice_id", "").trim();
                if (id.isEmpty()) continue;
                String name = v.optString("name", id).trim();
                String cat = v.optString("category", "").trim();
                String lbl = cat.isEmpty() ? name : (name + " · " + cat);
                out.add(new ElItem(id, lbl));
            }
        } catch (Throwable ignore) { }
        return out;
    }

    static List<ElItem> getCachedElModels() {
        SharedPreferences sp = Prefs.get();
        if (sp != null) {
            List<ElItem> parsed = parseElModels(sp.getString("el_models_json", null));
            if (!parsed.isEmpty()) return parsed;
        }
        return defaultElModels();
    }

    static List<ElItem> getCachedElVoices() {
        SharedPreferences sp = Prefs.get();
        if (sp != null) {
            return parseElVoices(sp.getString("el_voices_json", null));
        }
        return new ArrayList<>();
    }

    static boolean isElCacheFresh() {
        SharedPreferences sp = Prefs.get();
        if (sp == null) return false;
        long ts = sp.getLong("el_catalog_ts", 0L);
        String m = sp.getString("el_models_json", null);
        String v = sp.getString("el_voices_json", null);
        return m != null && !m.isEmpty() && v != null && !v.isEmpty()
                && (System.currentTimeMillis() - ts) < EL_CACHE_TTL_MS;
    }

    static void fetchElevenLabsCatalogAsync(String apiKey, boolean force, ElCatalogCallback cb) {
        final String key = apiKey == null ? "" : apiKey.trim();
        if (!force && isElCacheFresh()) {
            cb.onLoaded(getCachedElModels(), getCachedElVoices(), false);
            return;
        }
        if (key.isEmpty()) {
            cb.onError(L.t("Сначала введи ElevenLabs API Key.", "Enter ElevenLabs API Key first."));
            return;
        }
        new Thread(() -> {
            try {
                String modelsRaw = httpGetEl("https://api.elevenlabs.io/v1/models", key);
                String voicesRaw = httpGetEl("https://api.elevenlabs.io/v1/voices", key);
                List<ElItem> models = parseElModels(modelsRaw);
                List<ElItem> voices = parseElVoices(voicesRaw);
                if (models.isEmpty()) models = defaultElModels();
                SharedPreferences sp = Prefs.get();
                if (sp != null) {
                    sp.edit()
                      .putString("el_models_json", modelsRaw)
                      .putString("el_voices_json", voicesRaw)
                      .putLong("el_catalog_ts", System.currentTimeMillis())
                      .apply();
                }
                cb.onLoaded(models, voices, true);
            } catch (Throwable e) {
                String m = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                cb.onError(m);
            }
        }, "duck-el-cat").start();
    }

    private static String httpGetEl(String url, String apiKey) throws Exception {
        Request req = new Request.Builder()
                .url(url)
                .get()
                .header("xi-api-key", apiKey)
                .header("accept", "application/json")
                .build();
        Response resp = DuckJS.CLIENT.newCall(req).execute();
        try {
            int code = resp.code();
            String raw = resp.body() != null ? resp.body().string() : "";
            if (code < 200 || code >= 300) {
                throw new IllegalStateException(formatHttpError("ElevenLabs", code, raw));
            }
            return raw;
        } finally {
            resp.close();
        }
    }

    // ===== Воспроизведение =====

    static void playBase64Audio(Context ctx, String b64, String format, Callback cb) {
        final int seq = PLAY_SEQ.incrementAndGet();
        releasePlayer();
        if (ctx == null || b64 == null || b64.isEmpty()) return;
        new Thread(() -> {
            try {
                byte[] audio = android.util.Base64.decode(b64, android.util.Base64.DEFAULT);
                if (seq != PLAY_SEQ.get()) return;
                if (audio.length < 64) {
                    if (cb != null) cb.onError("TTS: пустое аудио от сервера.");
                    return;
                }
                String ext = (format != null && format.toLowerCase(Locale.US).contains("mp3")) ? ".mp3" : ".wav";
                File out = new File(ctx.getCacheDir(), "duck_tts" + ext);
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(audio);
                }
                if (seq != PLAY_SEQ.get()) return;
                playFile(out, seq, cb);
            } catch (Throwable e) {
                if (seq == PLAY_SEQ.get() && cb != null) {
                    cb.onError("TTS: " + e.getClass().getSimpleName());
                }
            }
        }, "duck-tts-b64").start();
    }

    static void speakAsync(Context ctx, String provider, String text, Callback cb) {
        final int seq = PLAY_SEQ.incrementAndGet();
        releasePlayer();
        if (ctx == null || text == null || text.trim().isEmpty()) return;

        final String apiKey = Prefs.getTtsApiKey();
        final String voiceId = Prefs.getTtsVoiceId();
        final String customUrl = Prefs.getTtsUrl();
        final String model = Prefs.getTtsModel();

        new Thread(() -> {
            Response resp = null;
            try {
                Request req = buildRequest(provider, text, apiKey, voiceId, customUrl, model);
                resp = DuckJS.CLIENT.newCall(req).execute();
                if (seq != PLAY_SEQ.get()) return;
                int code = resp.code();
                if (code < 200 || code >= 300) {
                    String raw = resp.body() != null ? resp.body().string() : "";
                    if (cb != null) cb.onError(formatHttpError("TTS", code, raw));
                    return;
                }
                if (resp.body() == null) {
                    if (cb != null) cb.onError("TTS: пустой ответ.");
                    return;
                }
                String ct = resp.header("content-type", "");
                String ext = (ct != null && ct.toLowerCase(Locale.US).contains("wav")) ? ".wav" : ".mp3";
                byte[] audio = resp.body().bytes();
                if (seq != PLAY_SEQ.get()) return;
                if (audio.length < 64) {
                    if (cb != null) cb.onError("TTS: слишком короткий аудио-ответ.");
                    return;
                }
                File out = new File(ctx.getCacheDir(), "duck_tts" + ext);
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(audio);
                }
                if (seq != PLAY_SEQ.get()) return;
                playFile(out, seq, cb);
            } catch (Throwable e) {
                if (seq == PLAY_SEQ.get() && cb != null) {
                    String m = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                    cb.onError("TTS: " + m);
                }
            } finally {
                if (resp != null) resp.close();
            }
        }, "duck-tts").start();
    }

    static String formatHttpError(String prefix, int code, String raw) {
        String detail = "";
        if (raw != null && !raw.isEmpty()) {
            try {
                JSONObject j = new JSONObject(raw);
                Object d = j.opt("detail");
                if (d instanceof JSONObject) {
                    detail = ((JSONObject) d).optString("message", "");
                    if (detail.isEmpty()) detail = ((JSONObject) d).optString("status", "");
                } else if (d instanceof String) {
                    detail = (String) d;
                }
                if (detail.isEmpty() && j.optJSONObject("error") != null) {
                    detail = j.getJSONObject("error").optString("message", "");
                }
                if (detail.isEmpty()) detail = j.optString("message", "");
            } catch (Throwable ignore) { }
            if (detail.isEmpty()) detail = raw.substring(0, Math.min(120, raw.length()));
        }
        return prefix + " HTTP " + code + (detail.isEmpty() ? "" : ": " + detail);
    }

    private static Request buildRequest(String provider, String text, String apiKey,
                                        String voiceId, String customUrl, String model) throws Exception {
        Request.Builder rb = new Request.Builder();
        if (Prefs.TTS_ELEVENLABS.equals(provider)) {
            if (apiKey.isEmpty()) throw new IllegalStateException(L.t("не указан ElevenLabs API Key", "ElevenLabs API Key missing"));
            if (voiceId.isEmpty()) throw new IllegalStateException(L.t("выбери голос ElevenLabs в настройках", "pick an ElevenLabs voice in Settings"));
            String mid = model.isEmpty() ? "eleven_flash_v2_5" : model;
            JSONObject body = new JSONObject()
                    .put("text", text)
                    .put("model_id", mid);
            rb.url("https://api.elevenlabs.io/v1/text-to-speech/" + android.net.Uri.encode(voiceId))
              .header("xi-api-key", apiKey)
              .header("accept", "audio/mpeg")
              .post(RequestBody.create(JSON_TYPE, body.toString()));
        } else if (Prefs.TTS_FISHAUDIO.equals(provider)) {
            if (apiKey.isEmpty()) throw new IllegalStateException(L.t("не указан Fish Audio API Key", "Fish Audio API Key missing"));
            JSONObject body = new JSONObject()
                    .put("text", text)
                    .put("format", "mp3");
            if (!voiceId.isEmpty()) body.put("reference_id", voiceId);
            rb.url("https://api.fish.audio/v1/tts")
              .header("authorization", "Bearer " + apiKey)
              .header("accept", "audio/mpeg")
              .post(RequestBody.create(JSON_TYPE, body.toString()));
        } else if (Prefs.TTS_SERVER_DUO.equals(provider)) {
            String speechUrl = Prefs.deriveServerSpeechUrl();
            if (speechUrl.isEmpty()) throw new IllegalStateException(L.t("не указан Server URL для Duo TTS", "Server URL missing for Duo TTS"));
            if (Prefs.isInsecureHttp(speechUrl) && !Prefs.isInsecureHttpConfirmed()) {
                throw new IllegalStateException(L.t("HTTP запрещён до подтверждения в настройках", "HTTP blocked until confirmed in Settings"));
            }
            JSONObject body = new JSONObject()
                    .put("model", "piper")
                    .put("input", text)
                    .put("response_format", "wav");
            String srvVoice = Prefs.getServerTtsVoice();
            if (!srvVoice.isEmpty()) body.put("voice", srvVoice);
            rb.url(speechUrl)
              .header("accept", "audio/*")
              .post(RequestBody.create(JSON_TYPE, body.toString()));
            String srvKey = Prefs.getServerKey();
            if (!srvKey.isEmpty()) rb.header("authorization", "Bearer " + srvKey);
        } else if (Prefs.TTS_CUSTOM.equals(provider)) {
            if (customUrl.isEmpty()) throw new IllegalStateException(L.t("не указан TTS URL (Piper / Custom)", "TTS URL missing (Piper / Custom)"));
            if (Prefs.isInsecureHttp(customUrl) && !Prefs.isInsecureHttpConfirmed()) {
                throw new IllegalStateException(L.t("HTTP запрещён до подтверждения в настройках", "HTTP blocked until confirmed in Settings"));
            }
            JSONObject body = new JSONObject();
            String low = customUrl.toLowerCase(Locale.US);
            if (low.contains("/audio/speech")) {
                body.put("model", model.isEmpty() ? "tts-1" : model);
                body.put("input", text);
                body.put("voice", voiceId.isEmpty() ? "alloy" : voiceId);
                body.put("response_format", "mp3");
            } else {
                body.put("text", text);
                if (!voiceId.isEmpty()) body.put("voice", voiceId);
            }
            rb.url(customUrl)
              .header("accept", "audio/*")
              .post(RequestBody.create(JSON_TYPE, body.toString()));
            if (!apiKey.isEmpty()) rb.header("authorization", "Bearer " + apiKey);
        } else {
            throw new IllegalStateException("неизвестный TTS провайдер");
        }
        return rb.build();
    }

    private static synchronized void playFile(File file, int seq, Callback cb) {
        if (seq != PLAY_SEQ.get()) return;
        releasePlayer();
        try {
            MediaPlayer mp = new MediaPlayer();
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build());
            mp.setDataSource(file.getAbsolutePath());
            mp.setOnCompletionListener(p -> {
                if (activePlayer == p) releasePlayer();
            });
            mp.setOnErrorListener((p, what, extra) -> {
                if (activePlayer == p) releasePlayer();
                if (cb != null) cb.onError("TTS playback error (" + what + ")");
                return true;
            });
            mp.prepare();
            if (seq != PLAY_SEQ.get()) {
                mp.release();
                return;
            }
            activePlayer = mp;
            mp.start();
        } catch (Throwable e) {
            releasePlayer();
            if (cb != null) cb.onError("TTS play: " + e.getClass().getSimpleName());
        }
    }
}
