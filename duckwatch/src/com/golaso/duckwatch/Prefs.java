package com.golaso.duckwatch;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * Единое хранилище настроек DuckWatch (SharedPreferences).
 * Каждый TTS-провайдер хранит свои креды отдельно — переключение ничего не затирает.
 * Никаких захардкоженных URL или ключей — всё задаёт пользователь.
 */
final class Prefs {

    static final String PREFS_NAME = "duckwatch_cache";

    static final String TTS_SYSTEM = "system";
    static final String TTS_SERVER_DUO = "server_duo";
    static final String TTS_ELEVENLABS = "elevenlabs";
    static final String TTS_FISHAUDIO = "fishaudio";
    static final String TTS_CUSTOM = "custom";

    private Prefs() { }

    static SharedPreferences get(Context ctx) {
        return ctx != null ? ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) : null;
    }

    static SharedPreferences get() {
        return get(DuckJS.App.ctx);
    }

    private static String trimOrEmpty(String s) {
        return s == null ? "" : s.trim();
    }

    private static String getStr(String key) {
        SharedPreferences sp = get();
        return sp != null ? trimOrEmpty(sp.getString(key, "")) : "";
    }

    // ===== Настройки серверного режима (OpenAI-совместимый API) =====

    static String getServerUrl() { return getStr("server_url"); }
    static String getServerKey() { return getStr("server_key"); }
    static String getServerModel() { return getStr("server_model"); }

    /** Приводит введённый пользователем адрес к полному OpenAI-эндпоинту (если не указан путь). */
    static String normalizeServerUrl(String raw) {
        if (raw == null) return "";
        String u = raw.trim();
        if (u.isEmpty()) return "";
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            u = "https://" + u;
        }
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        String low = u.toLowerCase(java.util.Locale.US);
        if (low.contains("/chat/completions")) return u;
        if (low.endsWith("/v1")) return u + "/chat/completions";
        int schemeEnd = u.indexOf("://");
        int firstSlash = schemeEnd >= 0 ? u.indexOf('/', schemeEnd + 3) : -1;
        if (firstSlash < 0) return u + "/v1/chat/completions";
        return u;
    }

    static boolean isInsecureHttp(String url) {
        return url != null && url.trim().toLowerCase(java.util.Locale.US).startsWith("http://");
    }

    static boolean isInsecureHttpConfirmed() {
        SharedPreferences sp = get();
        return sp != null && sp.getBoolean("allow_insecure_http", false);
    }

    static void setInsecureHttpConfirmed(boolean allow) {
        SharedPreferences sp = get();
        if (sp != null) sp.edit().putBoolean("allow_insecure_http", allow).apply();
    }

    /** Приводит URL сервера к виду .../v1/audio/speech для режима Duo TTS. */
    static String deriveServerSpeechUrl() {
        String u = getServerUrl();
        if (u.isEmpty()) return "";
        if (u.endsWith("/chat/completions")) {
            return u.substring(0, u.length() - "/chat/completions".length()) + "/audio/speech";
        }
        if (u.endsWith("/v1")) return u + "/audio/speech";
        return u + "/v1/audio/speech";
    }

    /** Приводит URL сервера к виду .../v1/audio/voices для автоподтягивания голосов. */
    static String deriveServerVoicesUrl() {
        String u = getServerUrl();
        if (u.isEmpty()) return "";
        if (u.endsWith("/chat/completions")) {
            return u.substring(0, u.length() - "/chat/completions".length()) + "/audio/voices";
        }
        if (u.endsWith("/v1")) return u + "/audio/voices";
        return u + "/v1/audio/voices";
    }

    static void saveServer(String url, String key, String model) {
        SharedPreferences sp = get();
        if (sp == null) return;
        sp.edit()
          .putString("server_url", normalizeServerUrl(url))
          .putString("server_key", trimOrEmpty(key))
          .putString("server_model", trimOrEmpty(model))
          .apply();
    }

    static void clearServer() {
        SharedPreferences sp = get();
        if (sp == null) return;
        sp.edit()
          .remove("server_url")
          .remove("server_key")
          .remove("server_model")
          .remove("srv_voices_json")
          .remove("srv_voices_ts")
          .apply();
    }

    // ===== Настройки озвучки (TTS) — раздельно для каждого провайдера =====

    static String getTtsProvider() {
        SharedPreferences sp = get();
        String p = sp != null ? sp.getString("tts_provider", TTS_SYSTEM) : TTS_SYSTEM;
        if (TTS_SERVER_DUO.equals(p) || TTS_ELEVENLABS.equals(p)
                || TTS_FISHAUDIO.equals(p) || TTS_CUSTOM.equals(p)) return p;
        return TTS_SYSTEM;
    }

    static void setTtsProvider(String provider) {
        SharedPreferences sp = get();
        if (sp == null) return;
        String p = provider == null ? TTS_SYSTEM : provider;
        sp.edit().putString("tts_provider", p).apply();
    }

    static String getTtsProviderLabel(String p) {
        if (TTS_SERVER_DUO.equals(p)) return L.t("Сервер / Duo", "Server / Duo");
        if (TTS_ELEVENLABS.equals(p)) return "ElevenLabs";
        if (TTS_FISHAUDIO.equals(p)) return "Fish Audio";
        if (TTS_CUSTOM.equals(p)) return "Piper / Custom URL";
        return L.t("Системный TTS", "System TTS");
    }

    static boolean hasTtsConfigured(String p) {
        if (TTS_SYSTEM.equals(p)) return true;
        if (TTS_SERVER_DUO.equals(p)) return !getServerUrl().isEmpty();
        if (TTS_ELEVENLABS.equals(p)) return !getElKey().isEmpty();
        if (TTS_FISHAUDIO.equals(p)) return !getFishKey().isEmpty();
        if (TTS_CUSTOM.equals(p)) return !getCustomTtsUrl().isEmpty();
        return false;
    }

    static float getTtsPitch() {
        SharedPreferences sp = get();
        float v = sp != null ? sp.getFloat("tts_pitch", 1.0f) : 1.0f;
        return Math.max(0.6f, Math.min(1.6f, v));
    }

    static float getTtsRate() {
        SharedPreferences sp = get();
        float v = sp != null ? sp.getFloat("tts_rate", 1.0f) : 1.0f;
        return Math.max(0.7f, Math.min(1.4f, v));
    }

    static String getTtsVoiceName() { return getStr("tts_voice_name"); }

    // Server / Duo voice (пусто = авто на стороне сервера)
    static String getServerTtsVoice() { return getStr("server_tts_voice"); }
    static void setServerTtsVoice(String voice) {
        SharedPreferences sp = get();
        if (sp != null) sp.edit().putString("server_tts_voice", trimOrEmpty(voice)).apply();
    }

    // ElevenLabs (с мягким чтением legacy tts_* ключей)
    static String getElKey() {
        String v = getStr("el_api_key");
        if (!v.isEmpty()) return v;
        return TTS_ELEVENLABS.equals(getTtsProvider()) ? getStr("tts_api_key") : "";
    }
    static String getElVoiceId() {
        String v = getStr("el_voice_id");
        if (!v.isEmpty()) return v;
        return TTS_ELEVENLABS.equals(getTtsProvider()) ? getStr("tts_voice_id") : "";
    }
    static String getElModel() {
        String v = getStr("el_model");
        if (!v.isEmpty()) return v;
        return TTS_ELEVENLABS.equals(getTtsProvider()) ? getStr("tts_model") : "";
    }

    // Fish Audio
    static String getFishKey() {
        String v = getStr("fish_api_key");
        if (!v.isEmpty()) return v;
        return TTS_FISHAUDIO.equals(getTtsProvider()) ? getStr("tts_api_key") : "";
    }
    static String getFishRefId() {
        String v = getStr("fish_ref_id");
        if (!v.isEmpty()) return v;
        return TTS_FISHAUDIO.equals(getTtsProvider()) ? getStr("tts_voice_id") : "";
    }

    // Piper / Custom URL
    static String getCustomTtsUrl() {
        String v = getStr("custom_tts_url");
        if (!v.isEmpty()) return v;
        return TTS_CUSTOM.equals(getTtsProvider()) ? getStr("tts_url") : "";
    }
    static String getCustomTtsKey() {
        String v = getStr("custom_tts_key");
        if (!v.isEmpty()) return v;
        return TTS_CUSTOM.equals(getTtsProvider()) ? getStr("tts_api_key") : "";
    }
    static String getCustomTtsVoice() {
        String v = getStr("custom_tts_voice");
        if (!v.isEmpty()) return v;
        return TTS_CUSTOM.equals(getTtsProvider()) ? getStr("tts_voice_id") : "";
    }
    static String getCustomTtsModel() {
        String v = getStr("custom_tts_model");
        if (!v.isEmpty()) return v;
        return TTS_CUSTOM.equals(getTtsProvider()) ? getStr("tts_model") : "";
    }

    // Совместимость: возвращают значения для текущего активного провайдера
    static String getTtsApiKey() {
        String p = getTtsProvider();
        if (TTS_ELEVENLABS.equals(p)) return getElKey();
        if (TTS_FISHAUDIO.equals(p)) return getFishKey();
        if (TTS_CUSTOM.equals(p)) return getCustomTtsKey();
        return "";
    }

    static String getTtsVoiceId() {
        String p = getTtsProvider();
        if (TTS_SERVER_DUO.equals(p)) return getServerTtsVoice();
        if (TTS_ELEVENLABS.equals(p)) return getElVoiceId();
        if (TTS_FISHAUDIO.equals(p)) return getFishRefId();
        if (TTS_CUSTOM.equals(p)) return getCustomTtsVoice();
        return "";
    }

    static String getTtsUrl() {
        return getCustomTtsUrl();
    }

    static String getTtsModel() {
        String p = getTtsProvider();
        if (TTS_ELEVENLABS.equals(p)) return getElModel();
        if (TTS_CUSTOM.equals(p)) return getCustomTtsModel();
        return "";
    }

    static String normUrlOrEmpty(String url) {
        String u = trimOrEmpty(url);
        if (!u.isEmpty() && !u.startsWith("http://") && !u.startsWith("https://")) {
            u = "https://" + u;
        }
        return u;
    }

    static void saveAllTts(String activeProvider, float pitch, float rate, String sysVoiceName,
                           String serverTtsVoice,
                           String elKey, String elVoiceId, String elModel,
                           String fishKey, String fishRefId,
                           String customUrl, String customKey, String customVoice, String customModel) {
        SharedPreferences sp = get();
        if (sp == null) return;
        sp.edit()
          .putString("tts_provider", activeProvider == null ? TTS_SYSTEM : activeProvider)
          .putFloat("tts_pitch", Math.max(0.6f, Math.min(1.6f, pitch)))
          .putFloat("tts_rate", Math.max(0.7f, Math.min(1.4f, rate)))
          .putString("tts_voice_name", sysVoiceName == null ? "" : sysVoiceName)
          .putString("server_tts_voice", trimOrEmpty(serverTtsVoice))
          .putString("el_api_key", trimOrEmpty(elKey))
          .putString("el_voice_id", trimOrEmpty(elVoiceId))
          .putString("el_model", trimOrEmpty(elModel))
          .putString("fish_api_key", trimOrEmpty(fishKey))
          .putString("fish_ref_id", trimOrEmpty(fishRefId))
          .putString("custom_tts_url", normUrlOrEmpty(customUrl))
          .putString("custom_tts_key", trimOrEmpty(customKey))
          .putString("custom_tts_voice", trimOrEmpty(customVoice))
          .putString("custom_tts_model", trimOrEmpty(customModel))
          // Очищаем старые общие поля, чтобы после очистки конкретного провайдера они не воскресали
          .remove("tts_api_key")
          .remove("tts_voice_id")
          .remove("tts_url")
          .remove("tts_model")
          .apply();
    }

    // ===== OTA-обновление ядра duckai.js (по умолчанию ВЫКЛ / opt-in) =====

    static boolean isCoreAutoUpdateEnabled() {
        SharedPreferences sp = get();
        return sp != null && sp.getBoolean("core_auto_update", false);
    }

    static void setCoreAutoUpdateEnabled(boolean enabled) {
        SharedPreferences sp = get();
        if (sp != null) sp.edit().putBoolean("core_auto_update", enabled).apply();
    }

    static long getCoreLastCheckMs() {
        SharedPreferences sp = get();
        return sp != null ? sp.getLong("core_last_check_ms", 0L) : 0L;
    }

    static void setCoreLastCheckMs(long ts) {
        SharedPreferences sp = get();
        if (sp != null) sp.edit().putLong("core_last_check_ms", ts).apply();
    }
}
