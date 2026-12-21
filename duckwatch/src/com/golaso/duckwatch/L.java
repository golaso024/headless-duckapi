package com.golaso.duckwatch;

import java.util.Locale;

/**
 * Минималистичная RU/EN локализация без XML-ресурсов (0 КБ лишнего веса).
 * Язык определяется автоматически по Locale.getDefault().
 */
final class L {
    private L() { }

    static boolean ru() {
        String lang = Locale.getDefault().getLanguage();
        return lang != null && (lang.equalsIgnoreCase("ru")
                || lang.equalsIgnoreCase("be")
                || lang.equalsIgnoreCase("kk"));
    }

    static String t(String ru, String en) {
        return ru() ? ru : en;
    }

    static String speechLang() {
        return ru() ? "ru-RU" : "en-US";
    }

    static Locale ttsLocale() {
        return ru() ? new Locale("ru", "RU") : Locale.US;
    }

    static String systemPrompt() {
        return ru()
            ? "Ты ассистент на крошечном экране умных часов. Отвечай строго обычным текстом и очень кратко: 1-3 коротких предложения. Без таблиц, без markdown, без LaTeX, без списков, без HTML-тегов, без ссылок и без графики."
            : "You are an assistant on a tiny smartwatch screen. Reply strictly in plain text and very briefly: 1-3 short sentences. No tables, no markdown, no LaTeX, no lists, no HTML tags, no links, no graphics.";
    }
}
