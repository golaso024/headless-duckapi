package com.golaso.duckwatch;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * Единое хранилище настроек DuckWatch (SharedPreferences).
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

    // ===== Настройки серверного режима (OpenAI-совместимый API) =====

    static String getServerUrl() {
        SharedPreferences sp = get();
        String u = sp != null ? sp.getString("server_url", "") : "";
        return u == null ? "" : u.trim();
    }

    static String getServerKey() {
        SharedPreferences sp = get();
        String k = sp != null ? sp.getString("server_key", "") : "";
        return k == null ? "" : k.trim();
    }

    static String getServerModel() {
        SharedPreferences sp = get();
        String m = sp != null ? sp.getString("server_model", "") : "";
        return m == null ? "" : m.trim();
    }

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

    static void saveServer(String url, String key, String model) {
        SharedPreferences sp = get();
        if (sp == null) return;
        sp.edit()
          .putString("server_url", normalizeServerUrl(url))
          .putString("server_key", key == null ? "" : key.trim())
          .putString("server_model", model == null ? "" : model.trim())
          .apply();
    }

    static void clearServer() {
        SharedPreferences sp = get();
        if (sp == null) return;
        sp.edit()
          .remove("server_url")
          .remove("server_key")
          .remove("server_model")
          .apply();
    }

    // ===== Настройки озвучки (TTS) =====

    static String getTtsProvider() {
        SharedPreferences sp = get();
        String p = sp != null ? sp.getString("tts_provider", TTS_SYSTEM) : TTS_SYSTEM;
        if (TTS_SERVER_DUO.equals(p) || TTS_ELEVENLABS.equals(p)
                || TTS_FISHAUDIO.equals(p) || TTS_CUSTOM.equals(p)) return p;
        return TTS_SYSTEM;
    }

    static String getTtsProviderLabel(String p) {
        if (TTS_SERVER_DUO.equals(p)) return L.t("Сервер / Piper (Duo)", "Server / Piper (Duo)");
        if (TTS_ELEVENLABS.equals(p)) return "ElevenLabs";
        if (TTS_FISHAUDIO.equals(p)) return "Fish Audio";
        if (TTS_CUSTOM.equals(p)) return "Piper / Custom URL";
        return L.t("Системный TTS", "System TTS");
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

    static String getTtsVoiceName() {
        SharedPreferences sp = get();
        String v = sp != null ? sp.getString("tts_voice_name", "") : "";
        return v == null ? "" : v;
    }

    static String getTtsApiKey() {
        SharedPreferences sp = get();
        String k = sp != null ? sp.getString("tts_api_key", "") : "";
        return k == null ? "" : k.trim();
    }

    static String getTtsVoiceId() {
        SharedPreferences sp = get();
        String v = sp != null ? sp.getString("tts_voice_id", "") : "";
        return v == null ? "" : v.trim();
    }

    static String getTtsUrl() {
        SharedPreferences sp = get();
        String u = sp != null ? sp.getString("tts_url", "") : "";
        return u == null ? "" : u.trim();
    }

    static String getTtsModel() {
        SharedPreferences sp = get();
        String m = sp != null ? sp.getString("tts_model", "") : "";
        return m == null ? "" : m.trim();
    }

    static void saveTts(String provider, float pitch, float rate, String voiceName,
                        String apiKey, String voiceId, String url, String model) {
        SharedPreferences sp = get();
        if (sp == null) return;
        String normUrl = url == null ? "" : url.trim();
        if (!normUrl.isEmpty() && !normUrl.startsWith("http://") && !normUrl.startsWith("https://")) {
            normUrl = "https://" + normUrl;
        }
        sp.edit()
          .putString("tts_provider", provider == null ? TTS_SYSTEM : provider)
          .putFloat("tts_pitch", Math.max(0.6f, Math.min(1.6f, pitch)))
          .putFloat("tts_rate", Math.max(0.7f, Math.min(1.4f, rate)))
          .putString("tts_voice_name", voiceName == null ? "" : voiceName)
          .putString("tts_api_key", apiKey == null ? "" : apiKey.trim())
          .putString("tts_voice_id", voiceId == null ? "" : voiceId.trim())
          .putString("tts_url", normUrl)
          .putString("tts_model", model == null ? "" : model.trim())
          .apply();
    }
}
