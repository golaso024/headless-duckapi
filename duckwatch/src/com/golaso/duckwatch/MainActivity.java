package com.golaso.duckwatch;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Bundle;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;
import android.text.InputType;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * DuckWatch v16 — клиент headless-duckapi для Wear OS и Android.
 * Без захардкоженных ключей и URL: любой OpenAI-совместимый сервер в настройках,
 * локальное ядро QuickJS + duckai.js (с опциональным подписанным OTA-обновлением),
 * M3 Expressive UI, системный и внешний TTS (ElevenLabs / Fish Audio / Piper / Custom URL).
 */
public class MainActivity extends Activity {

    static final String SYSTEM_PROMPT = L.systemPrompt();

    // ===== палитра (спокойный тёмный M3 Expressive без тяжёлого цветокора) =====
    static final int COL_BG = Color.parseColor("#111018");
    static final int COL_CARD = Color.parseColor("#1A1826");
    static final int COL_SURFACE = Color.parseColor("#272438");
    static final int COL_SURFACE_ALT = Color.parseColor("#35304A");
    static final int COL_LOCAL_BG = Color.parseColor("#D5C2FF");
    static final int COL_LOCAL_FG = Color.parseColor("#241650");
    static final int COL_SERVER_BG = Color.parseColor("#B9D0FF");
    static final int COL_SERVER_FG = Color.parseColor("#0B2552");
    static final int COL_THINK_BG = Color.parseColor("#4F3D8A");
    static final int COL_THINK_FG = Color.parseColor("#F0E9FF");
    static final int COL_TEXT_PRI = Color.parseColor("#F1EEFA");
    static final int COL_TEXT_SEC = Color.parseColor("#A7A1BA");
    static final int COL_RIPPLE = Color.parseColor("#38FFFFFF");
    static final int COL_RIPPLE_DARK = Color.parseColor("#28000000");

    static final MediaType JSON_TYPE = MediaType.parse("application/json; charset=utf-8");

    static final int REQ_SPEECH_SERVER = 42;
    static final int REQ_SPEECH_LOCAL = 43;

    static final int MAX_LOG_CHARS = 12_000;
    static final Pattern RE_CITE_FULL = Pattern.compile("(?is)<citation[^>]*>.*?</citation>");
    static final Pattern RE_CITE_SELF = Pattern.compile("(?i)<citation[^>]*/?>");
    static final Pattern RE_MD_HEAD = Pattern.compile("(?m)^\\s*#{1,6}\\s+");
    static final Pattern RE_TRAIL_WS = Pattern.compile("[ \\t]+\\n");
    static final Pattern RE_MULTI_NL = Pattern.compile("\\n{3,}");

    TextView status;
    TextView chat;
    ScrollView scroller;
    Button modelBtn;
    Button effortBtn;
    Button micLocal;
    Button micServer;
    Button clearBtn;
    IconBtn ttsBtn;
    IconBtn retryBtn;
    IconBtn settingsBtn;

    final List<String[]> history = new ArrayList<>();
    final StringBuilder log = new StringBuilder();
    List<DuckJS.ModelInfo> models = new ArrayList<>();
    String selectedModel = DuckJS.DEFAULT_MODEL;
    String selectedEffort = "none";
    boolean ttsEnabled = false;
    boolean ttsReady = false;
    TextToSpeech tts = null;

    boolean busy = false;
    String lastQuestion = null;
    int lastRequestMode = REQ_SPEECH_LOCAL;
    DuckJS duck;
    String libError = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        DuckJS.App.init(getApplicationContext());
        try {
            DuckJS.ensureLib();
        } catch (Throwable t) {
            libError = t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName();
        }

        models = DuckJS.getCachedModels();
        selectedModel = DuckJS.getSelectedModel();
        selectedEffort = DuckJS.getSelectedEffort();
        ttsEnabled = DuckJS.isTtsEnabled();
        normalizeEffortForModel();

        buildUi();
        WebViewTransport.bindActivity(this);
        if (ttsEnabled && Prefs.TTS_SYSTEM.equals(Prefs.getTtsProvider())) {
            ensureTts(null);
        }

        // Тихо обновляем список моделей, только если кэш старше 24 ч.
        DuckJS.fetchModelsAsync(false, new DuckJS.ModelsListener() {
            @Override public void onModels(List<DuckJS.ModelInfo> list, boolean fromNetwork) {
                runOnUiThread(() -> {
                    models = list;
                    normalizeEffortForModel();
                    refreshControls();
                });
            }
            @Override public void onError(String message) { /* тихо остаёмся на кэше */ }
        });

        // Опциональная тихая автопроверка ядра duckai.js (ВЫКЛ по умолчанию — только если включено в ⚙).
        if (CoreUpdater.shouldAutoCheck(getApplicationContext())) {
            CoreUpdater.checkAsync(getApplicationContext(), false, new CoreUpdater.CheckCallback() {
                @Override public void onUpdateAvailable(CoreUpdater.UpdateInfo info) {
                    runOnUiThread(() -> {
                        if (!isFinishing() && !isDestroyed()) {
                            showCoreUpdateDialog(info, null);
                        }
                    });
                }
                @Override public void onUpToDate(String activeSha8, boolean isOta) { }
                @Override public void onError(String message) { }
            });
        }

        boolean isCronet = DuckJS.hasCronet();
        String verTag = isCronet ? "DuckWatch v17 (Cronet)." : "DuckWatch v17.";
        boolean compact = isCompactScreen();
        append(compact
            ? verTag + "\n\n"
            : L.t(
                verTag + "\nЛокально = ядро на устройстве (QuickJS 2026-06-04).\nСервер = любой OpenAI-совместимый API (кнопка ⚙).\n\n",
                verTag + "\nLocal = on-device core (QuickJS 2026-06-04).\nServer = any OpenAI-compatible API (⚙ button).\n\n"));
        if (libError != null) {
            append(L.t("[ошибка загрузки ядра: ", "[core load error: ") + libError + "]\n\n");
            setStatus(L.t("Локальный режим недоступен.", "Local mode unavailable."));
        } else {
            int cool = DuckJS.cooldownRemainingSec();
            setStatus(cool > 0
                ? L.t("Лимит 429 — пауза ещё " + cool + " с.", "Rate limit 429 — wait " + cool + "s.")
                : L.t("Готов.", "Ready."));
        }
    }

    private SetupServer setupServer;

    @Override
    protected void onDestroy() {
        WebViewTransport.detach(this);
        if (setupServer != null) {
            setupServer.stop();
            setupServer = null;
        }
        TtsClient.stop();
        if (tts != null) {
            try { tts.stop(); tts.shutdown(); } catch (Throwable ignore) { }
            tts = null;
            ttsReady = false;
        }
        super.onDestroy();
    }

    // ===== UI (Material 3 Expressive: пилюли + мягкие 6-гранные кнопки) =====

    boolean isCompactScreen() {
        android.content.res.Configuration cfg = getResources().getConfiguration();
        return cfg.isScreenRound() || cfg.screenWidthDp < 320;
    }

    void buildUi() {
        boolean round = getResources().getConfiguration().isScreenRound();
        boolean compact = isCompactScreen();
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(COL_BG);
        root.setPadding(dp(compact ? 10 : 12), dp(round ? 10 : 8), dp(compact ? 10 : 12), dp(round ? 16 : 10));

        // 1. Статус
        status = new TextView(this);
        status.setTextColor(COL_TEXT_SEC);
        status.setTextSize(compact ? 10.5f : 11);
        status.setGravity(Gravity.CENTER);
        status.setSingleLine(true);
        status.setEllipsize(TextUtils.TruncateAt.END);
        status.setPadding(dp(round ? 24 : 6), dp(2), dp(round ? 24 : 6), dp(compact ? 4 : 6));
        root.addView(status, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // 2. Компактная строка выбора модели + FAST/THINK
        LinearLayout topRow = new LinearLayout(this);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        topRow.setPadding(dp(round ? 18 : 0), 0, dp(round ? 18 : 0), dp(compact ? 6 : 8));

        modelBtn = pillButton("", COL_SURFACE, COL_TEXT_PRI, compact ? 11 : 12, false);
        modelBtn.setSingleLine(true);
        modelBtn.setEllipsize(TextUtils.TruncateAt.END);
        modelBtn.setOnClickListener(v -> showModelDialog());
        int topH = dp(compact ? 28 : 36);
        LinearLayout.LayoutParams mLp = new LinearLayout.LayoutParams(0, topH, 1.6f);
        mLp.rightMargin = dp(6);
        topRow.addView(modelBtn, mLp);

        effortBtn = pillButton("FAST", COL_SURFACE, COL_TEXT_PRI, compact ? 11 : 12, false);
        effortBtn.setSingleLine(true);
        effortBtn.setOnClickListener(v -> toggleEffort());
        topRow.addView(effortBtn, new LinearLayout.LayoutParams(0, topH, 1f));

        root.addView(topRow, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // 3. Карточка чата
        chat = new TextView(this);
        chat.setTextColor(COL_TEXT_PRI);
        chat.setTextSize(compact ? 12.5f : 14.5f);
        chat.setLineSpacing(dp(compact ? 2 : 3), 1.05f);

        scroller = new ScrollView(this);
        scroller.setBackground(roundRect(COL_CARD, dp(compact ? 18 : 24)));
        scroller.setPadding(dp(compact ? 10 : 12), dp(compact ? 6 : 10), dp(compact ? 10 : 12), dp(compact ? 6 : 10));
        scroller.setClipToPadding(false);
        scroller.setVerticalScrollBarEnabled(false);
        scroller.addView(chat);
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);
        cardLp.bottomMargin = dp(compact ? 6 : 10);
        root.addView(scroller, cardLp);

        // 4. Главные кнопки (мягкие круглые пилюли; долгий тап = ввод текстом)
        LinearLayout micRow = new LinearLayout(this);
        micRow.setGravity(Gravity.CENTER);
        micRow.setPadding(dp(round ? 6 : 0), 0, dp(round ? 6 : 0), dp(compact ? 6 : 8));

        int micH = dp(compact ? 40 : 50);
        micLocal = pillButton(L.t("МИК: ЧАСЫ", "MIC: LOCAL"), COL_LOCAL_BG, COL_LOCAL_FG, compact ? 11 : 13, true);
        micLocal.setOnClickListener(v -> startVoice(REQ_SPEECH_LOCAL));
        micLocal.setOnLongClickListener(v -> { showTextPromptDialog(REQ_SPEECH_LOCAL); return true; });
        LinearLayout.LayoutParams lLp = new LinearLayout.LayoutParams(0, micH, 1f);
        lLp.rightMargin = dp(compact ? 4 : 6);
        micRow.addView(micLocal, lLp);

        micServer = pillButton(L.t("МИК: СЕРВЕР", "MIC: SERVER"), COL_SERVER_BG, COL_SERVER_FG, compact ? 11 : 13, true);
        micServer.setOnClickListener(v -> onMicServerClick());
        micServer.setOnLongClickListener(v -> {
            if (!busy && !Prefs.getServerUrl().isEmpty()) {
                showTextPromptDialog(REQ_SPEECH_SERVER);
            } else {
                onMicServerClick();
            }
            return true;
        });
        LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(0, micH, 1f);
        sLp.leftMargin = dp(compact ? 4 : 6);
        micRow.addView(micServer, sLp);

        root.addView(micRow, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // 5. Нижний ряд M3 Expressive: 6-гранные TTS, Retry, Настройки + пилюля СБРОС
        LinearLayout utilRow = new LinearLayout(this);
        utilRow.setGravity(Gravity.CENTER);
        utilRow.setPadding(dp(round ? 18 : 0), 0, dp(round ? 18 : 0), 0);

        int icoSz = dp(compact ? 32 : 42);
        int icoGap = dp(compact ? 5 : 8);

        ttsBtn = new IconBtn(this, IconBtn.ICON_SPEAKER_OFF);
        ttsBtn.setOnClickListener(v -> toggleTts());
        ttsBtn.setOnLongClickListener(v -> {
            showQuickTtsPicker();
            return true;
        });
        LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(icoSz, icoSz);
        tLp.rightMargin = icoGap;
        utilRow.addView(ttsBtn, tLp);

        retryBtn = new IconBtn(this, IconBtn.ICON_RETRY);
        retryBtn.setOnClickListener(v -> retryLast());
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(icoSz, icoSz);
        rLp.rightMargin = icoGap;
        utilRow.addView(retryBtn, rLp);

        settingsBtn = new IconBtn(this, IconBtn.ICON_GEAR);
        settingsBtn.setOnClickListener(v -> showSettingsDialog());
        LinearLayout.LayoutParams gLp = new LinearLayout.LayoutParams(icoSz, icoSz);
        gLp.rightMargin = icoGap;
        utilRow.addView(settingsBtn, gLp);

        clearBtn = pillButton(L.t("СБРОС", "CLEAR"), COL_SURFACE, Color.parseColor("#CFC9DF"), compact ? 11 : 12, false);
        clearBtn.setOnClickListener(v -> {
            stopSpeaking();
            history.clear();
            log.setLength(0);
            chat.setText("");
            android.content.SharedPreferences dsp = DuckJS.prefs();
            if (dsp != null) dsp.edit().remove("duckai_token").remove("duckai_fe_meta").remove("cooldown_until").remove("cooldown_strikes").apply();
            setStatus(L.t("Память очищена.", "Memory cleared."));
        });
        utilRow.addView(clearBtn, new LinearLayout.LayoutParams(dp(compact ? 60 : 78), dp(compact ? 30 : 38)));

        root.addView(utilRow, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        setContentView(root);
        refreshControls();
    }

    void onMicServerClick() {
        if (busy) return;
        if (Prefs.getServerUrl().isEmpty()) {
            setStatus(L.t("Укажи Server URL в настройках.", "Set Server URL in Settings."));
            showSettingsDialog();
            return;
        }
        startVoice(REQ_SPEECH_SERVER);
    }

    Button pillButton(String text, int bg, int fg, int textSp, boolean darkRipple) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextColor(fg);
        b.setAllCaps(false);
        b.setTextSize(textSp);
        b.setTypeface(null, Typeface.BOLD);
        b.setPadding(dp(12), 0, dp(12), 0);
        b.setMinimumHeight(0);
        b.setMinHeight(0);
        b.setMinimumWidth(0);
        b.setMinWidth(0);
        b.setStateListAnimator(null);
        b.setBackground(pillDrawable(bg, darkRipple));
        return b;
    }

    Drawable roundRect(int color, float radiusPx) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(radiusPx);
        return d;
    }

    Drawable pillDrawable(int color, boolean darkRipple) {
        GradientDrawable content = new GradientDrawable();
        content.setColor(color);
        content.setCornerRadius(dp(999));
        GradientDrawable mask = new GradientDrawable();
        mask.setColor(Color.WHITE);
        mask.setCornerRadius(dp(999));
        return new RippleDrawable(ColorStateList.valueOf(darkRipple ? COL_RIPPLE_DARK : COL_RIPPLE), content, mask);
    }

    Drawable hexDrawable(int color, boolean darkRipple) {
        SoftHexDrawable content = new SoftHexDrawable(color, 6, 0.08f);
        SoftHexDrawable mask = new SoftHexDrawable(Color.WHITE, 6, 0.08f);
        return new RippleDrawable(ColorStateList.valueOf(darkRipple ? COL_RIPPLE_DARK : COL_RIPPLE), content, mask);
    }

    /** Мягкая 6-гранная форма в стиле Material 3 Expressive (чистый Path, без картинок). */
    static class SoftHexDrawable extends Drawable {
        final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        final Path path = new Path();
        final int sides;
        final float wobble;

        SoftHexDrawable(int color, int sides, float wobble) {
            this.paint.setColor(color);
            this.sides = sides;
            this.wobble = wobble;
        }

        @Override
        protected void onBoundsChange(Rect b) {
            super.onBoundsChange(b);
            path.reset();
            float cx = b.exactCenterX();
            float cy = b.exactCenterY();
            float rBase = Math.min(b.width(), b.height()) * 0.46f;
            int steps = 64;
            for (int i = 0; i <= steps; i++) {
                double a = (2.0 * Math.PI * i) / steps - Math.PI / 2.0;
                double r = rBase * (1.0 + wobble * Math.cos(sides * a));
                float x = (float) (cx + r * Math.cos(a));
                float y = (float) (cy + r * Math.sin(a));
                if (i == 0) path.moveTo(x, y);
                else path.lineTo(x, y);
            }
            path.close();
        }

        @Override public void draw(Canvas c) { c.drawPath(path, paint); }
        @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); }
        @Override public void setColorFilter(ColorFilter cf) { paint.setColorFilter(cf); }
        @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
    }

    /** Компактная фигурная 6-гранная кнопка с векторной иконкой (без emoji/PNG). */
    class IconBtn extends View {
        static final int ICON_SPEAKER_ON = 1;
        static final int ICON_SPEAKER_OFF = 2;
        static final int ICON_RETRY = 3;
        static final int ICON_GEAR = 4;

        final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        final RectF oval = new RectF();
        int icon;
        int fg = COL_TEXT_PRI;

        IconBtn(Activity a, int icon) {
            super(a);
            this.icon = icon;
            setClickable(true);
            setFocusable(true);
        }

        void style(int bg, int fg, int icon) {
            this.fg = fg;
            this.icon = icon;
            setBackground(hexDrawable(bg, false));
            invalidate();
        }

        @Override
        protected void onDraw(Canvas c) {
            super.onDraw(c);
            float cx = getWidth() * 0.5f;
            float cy = getHeight() * 0.5f;
            float s = Math.min(getWidth(), getHeight()) * 0.22f;
            p.setColor(fg);
            p.setStrokeCap(Paint.Cap.ROUND);
            p.setStrokeJoin(Paint.Join.ROUND);

            if (icon == ICON_SPEAKER_ON || icon == ICON_SPEAKER_OFF) {
                p.setStyle(Paint.Style.FILL);
                Path sp = new Path();
                sp.moveTo(cx - s * 0.85f, cy - s * 0.36f);
                sp.lineTo(cx - s * 0.38f, cy - s * 0.36f);
                sp.lineTo(cx + s * 0.12f, cy - s * 0.80f);
                sp.lineTo(cx + s * 0.12f, cy + s * 0.80f);
                sp.lineTo(cx - s * 0.38f, cy + s * 0.36f);
                sp.lineTo(cx - s * 0.85f, cy + s * 0.36f);
                sp.close();
                c.drawPath(sp, p);

                p.setStyle(Paint.Style.STROKE);
                p.setStrokeWidth(Math.max(2f, s * 0.20f));
                if (icon == ICON_SPEAKER_ON) {
                    oval.set(cx - s * 0.08f, cy - s * 0.42f, cx + s * 0.52f, cy + s * 0.42f);
                    c.drawArc(oval, -55, 110, false, p);
                    oval.set(cx - s * 0.14f, cy - s * 0.78f, cx + s * 0.88f, cy + s * 0.78f);
                    c.drawArc(oval, -55, 110, false, p);
                } else {
                    c.drawLine(cx + s * 0.35f, cy - s * 0.38f, cx + s * 0.92f, cy + s * 0.38f, p);
                    c.drawLine(cx + s * 0.92f, cy - s * 0.38f, cx + s * 0.35f, cy + s * 0.38f, p);
                }
            } else if (icon == ICON_RETRY) {
                p.setStyle(Paint.Style.STROKE);
                p.setStrokeWidth(Math.max(2.2f, s * 0.22f));
                oval.set(cx - s * 0.72f, cy - s * 0.72f, cx + s * 0.72f, cy + s * 0.72f);
                c.drawArc(oval, -60, 290, false, p);
                float ax = cx + s * 0.36f;
                float ay = cy - s * 0.62f;
                c.drawLine(ax, ay, ax - s * 0.38f, ay - s * 0.08f, p);
                c.drawLine(ax, ay, ax + s * 0.08f, ay + s * 0.38f, p);
            } else if (icon == ICON_GEAR) {
                p.setStyle(Paint.Style.STROKE);
                p.setStrokeWidth(Math.max(2.1f, s * 0.22f));
                c.drawCircle(cx, cy, s * 0.46f, p);
                for (int i = 0; i < 6; i++) {
                    double a = Math.PI * i / 3.0;
                    float x1 = (float) (cx + Math.cos(a) * s * 0.50f);
                    float y1 = (float) (cy + Math.sin(a) * s * 0.50f);
                    float x2 = (float) (cx + Math.cos(a) * s * 0.86f);
                    float y2 = (float) (cy + Math.sin(a) * s * 0.86f);
                    c.drawLine(x1, y1, x2, y2, p);
                }
            }
        }
    }

    // ===== диалог настроек (сервер + системный/внешний TTS) =====

    void showSettingsDialog() {
        if (busy) return;
        final String[] providers = {Prefs.TTS_SYSTEM, Prefs.TTS_SERVER_DUO, Prefs.TTS_ELEVENLABS, Prefs.TTS_FISHAUDIO, Prefs.TTS_CUSTOM};
        final String[] providerLabels = {
            L.t("Системный TTS", "System TTS"),
            L.t("Сервер / Piper (Duo)", "Server / Piper (Duo)"),
            "ElevenLabs",
            "Fish Audio",
            "Piper / Custom URL"
        };
        final String[] curProvider = {Prefs.getTtsProvider()};
        final String[] curVoiceName = {Prefs.getTtsVoiceName()};
        final float[] curPitch = {Prefs.getTtsPitch()};
        final float[] curRate = {Prefs.getTtsRate()};

        ScrollView sv = new ScrollView(this);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(16), dp(8), dp(16), dp(8));
        sv.addView(box);

        // --- Быстрая настройка с телефона/ПК (QR + локальный HTTP-сервер + PIN) ---
        final Button phoneSetupBtn = pillButton(
                L.t("Настроить с телефона (QR)", "Setup from phone (QR)"),
                COL_LOCAL_BG, COL_LOCAL_FG, 12, true);
        LinearLayout.LayoutParams qrBtnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(40));
        qrBtnLp.bottomMargin = dp(8);
        box.addView(phoneSetupBtn, qrBtnLp);

        // --- Сервер ---
        box.addView(sectionLabel(L.t("Сервер (OpenAI-compatible)", "Server (OpenAI-compatible)")));
        final EditText edUrl = inputField("https://host/v1/chat/completions", Prefs.getServerUrl(),
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        box.addView(edUrl);

        final EditText edKey = inputField(L.t("API Key (необязательно)", "API Key (optional)"), Prefs.getServerKey(),
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        box.addView(edKey);

        final EditText edServerModel = inputField(L.t("Модель сервера (опц., иначе выбранная)", "Server model (opt., else selected)"), Prefs.getServerModel(),
                InputType.TYPE_CLASS_TEXT);
        box.addView(edServerModel);

        final TextView httpWarn = new TextView(this);
        httpWarn.setTextColor(Color.parseColor("#FF8A80"));
        httpWarn.setTextSize(11.5f);
        httpWarn.setText(L.t("⚠ Незащищённый HTTP (без замочка): трафик и API-ключ видны в сети!",
                "⚠ Insecure HTTP (no padlock): traffic and API key are visible on the network!"));
        httpWarn.setPadding(0, dp(4), 0, dp(4));
        httpWarn.setVisibility(View.GONE);
        box.addView(httpWarn);

        // --- Озвучка ---
        box.addView(sectionLabel(L.t("Озвучка (TTS)", "Voice (TTS)")));
        final Button provBtn = pillButton(L.t("Провайдер: ", "Provider: ") + Prefs.getTtsProviderLabel(curProvider[0]),
                COL_SURFACE_ALT, COL_TEXT_PRI, 12, false);
        LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(38));
        pLp.bottomMargin = dp(8);
        box.addView(provBtn, pLp);

        // Блок системного TTS
        final LinearLayout sysBox = new LinearLayout(this);
        sysBox.setOrientation(LinearLayout.VERTICAL);

        final TextView pitchLbl = new TextView(this);
        pitchLbl.setTextColor(COL_TEXT_SEC);
        pitchLbl.setTextSize(12);
        pitchLbl.setText(String.format(Locale.US, L.t("Тон (Pitch): %.2f×", "Pitch: %.2f×"), curPitch[0]));
        sysBox.addView(pitchLbl);

        SeekBar pitchBar = new SeekBar(this);
        pitchBar.setMax(100); // 0.60 .. 1.60
        pitchBar.setProgress(Math.round((curPitch[0] - 0.6f) * 100f));
        pitchBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar sb, int prog, boolean fromUser) {
                curPitch[0] = 0.6f + prog / 100f;
                pitchLbl.setText(String.format(Locale.US, L.t("Тон (Pitch): %.2f×", "Pitch: %.2f×"), curPitch[0]));
            }
            @Override public void onStartTrackingTouch(SeekBar sb) { }
            @Override public void onStopTrackingTouch(SeekBar sb) { }
        });
        sysBox.addView(pitchBar);

        final TextView rateLbl = new TextView(this);
        rateLbl.setTextColor(COL_TEXT_SEC);
        rateLbl.setTextSize(12);
        rateLbl.setText(String.format(Locale.US, L.t("Скорость: %.2f×", "Rate: %.2f×"), curRate[0]));
        sysBox.addView(rateLbl);

        SeekBar rateBar = new SeekBar(this);
        rateBar.setMax(70); // 0.70 .. 1.40
        rateBar.setProgress(Math.round((curRate[0] - 0.7f) * 100f));
        rateBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar sb, int prog, boolean fromUser) {
                curRate[0] = 0.7f + prog / 100f;
                rateLbl.setText(String.format(Locale.US, L.t("Скорость: %.2f×", "Rate: %.2f×"), curRate[0]));
            }
            @Override public void onStartTrackingTouch(SeekBar sb) { }
            @Override public void onStopTrackingTouch(SeekBar sb) { }
        });
        sysBox.addView(rateBar);

        final Button voiceBtn = pillButton(voiceButtonLabel(curVoiceName[0]),
                COL_SURFACE, COL_TEXT_PRI, 12, false);
        voiceBtn.setSingleLine(true);
        voiceBtn.setEllipsize(TextUtils.TruncateAt.END);
        voiceBtn.setOnClickListener(v -> showSystemVoicePicker(curVoiceName, voiceBtn));
        LinearLayout.LayoutParams vLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(36));
        vLp.topMargin = dp(6);
        sysBox.addView(voiceBtn, vLp);

        box.addView(sysBox);

        // Блок внешнего TTS (отдельные поля для каждого провайдера — переключение ничего не затирает!)
        final String[] curSrvVoice = {Prefs.getServerTtsVoice()};
        final String[] bufElKey = {Prefs.getElKey()};
        final String[] bufElVoice = {Prefs.getElVoiceId()};
        final String[] bufElModel = {Prefs.getElModel()};
        final String[] bufFishKey = {Prefs.getFishKey()};
        final String[] bufFishRef = {Prefs.getFishRefId()};
        final String[] bufCustUrl = {Prefs.getCustomTtsUrl()};
        final String[] bufCustKey = {Prefs.getCustomTtsKey()};
        final String[] bufCustVoice = {Prefs.getCustomTtsVoice()};
        final String[] bufCustModel = {Prefs.getCustomTtsModel()};
        final String[] shownExtProv = {""};

        final LinearLayout extBox = new LinearLayout(this);
        extBox.setOrientation(LinearLayout.VERTICAL);

        final EditText edTtsUrl = inputField("TTS URL (Piper / /v1/audio/speech)", "",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        extBox.addView(edTtsUrl);

        final EditText edTtsKey = inputField("TTS API Key", "",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        extBox.addView(edTtsKey);

        final EditText edTtsVoice = inputField("Voice ID / Reference ID", "",
                InputType.TYPE_CLASS_TEXT);
        extBox.addView(edTtsVoice);

        final EditText edTtsModel = inputField(L.t("Модель TTS (опц.)", "TTS Model (opt.)"), "",
                InputType.TYPE_CLASS_TEXT);
        extBox.addView(edTtsModel);

        final Button elVoiceBtn = pillButton(L.t("Выбрать голос ElevenLabs ▾", "Pick ElevenLabs voice ▾"),
                COL_SURFACE, COL_TEXT_PRI, 12, false);
        elVoiceBtn.setSingleLine(true);
        elVoiceBtn.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams evLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(36));
        evLp.topMargin = dp(6);
        extBox.addView(elVoiceBtn, evLp);

        final Button elModelBtn = pillButton(L.t("Выбрать модель ElevenLabs ▾", "Pick ElevenLabs model ▾"),
                COL_SURFACE, COL_TEXT_PRI, 12, false);
        elModelBtn.setSingleLine(true);
        elModelBtn.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams emLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(36));
        emLp.topMargin = dp(6);
        extBox.addView(elModelBtn, emLp);

        box.addView(extBox);

        final LinearLayout duoBox = new LinearLayout(this);
        duoBox.setOrientation(LinearLayout.VERTICAL);
        final Button duoVoiceBtn = pillButton(serverVoiceButtonLabel(curSrvVoice[0]),
                COL_SURFACE, COL_TEXT_PRI, 12, false);
        duoVoiceBtn.setSingleLine(true);
        duoVoiceBtn.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams dvLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(36));
        dvLp.bottomMargin = dp(4);
        duoBox.addView(duoVoiceBtn, dvLp);
        duoVoiceBtn.setOnClickListener(v -> showServerVoicePicker(curSrvVoice, duoVoiceBtn));

        final TextView duoHint = new TextView(this);
        duoHint.setTextColor(COL_TEXT_SEC);
        duoHint.setTextSize(12);
        duoHint.setText(L.t(
                "Озвучка идёт с твоего сервера (в режиме СЕРВЕР — за 1 Duo-запрос, в ЛОКАЛЬНОМ — /v1/audio/speech). Голоса подтягиваются с /v1/audio/voices.",
                "Audio comes from your server (SERVER: single Duo call; LOCAL: /v1/audio/speech). Voices sync from /v1/audio/voices."));
        duoHint.setPadding(0, dp(2), 0, dp(6));
        duoBox.addView(duoHint);
        box.addView(duoBox);

        final Runnable stashExtFields = () -> {
            String sp0 = shownExtProv[0];
            if (Prefs.TTS_ELEVENLABS.equals(sp0)) {
                bufElKey[0] = edTtsKey.getText().toString();
                bufElVoice[0] = edTtsVoice.getText().toString();
                bufElModel[0] = edTtsModel.getText().toString();
            } else if (Prefs.TTS_FISHAUDIO.equals(sp0)) {
                bufFishKey[0] = edTtsKey.getText().toString();
                bufFishRef[0] = edTtsVoice.getText().toString();
            } else if (Prefs.TTS_CUSTOM.equals(sp0)) {
                bufCustUrl[0] = edTtsUrl.getText().toString();
                bufCustKey[0] = edTtsKey.getText().toString();
                bufCustVoice[0] = edTtsVoice.getText().toString();
                bufCustModel[0] = edTtsModel.getText().toString();
            }
        };

        final Runnable updateElLabels = () -> {
            String vid = edTtsVoice.getText().toString().trim();
            String vName = vid;
            for (TtsClient.ElItem item : TtsClient.getCachedElVoices()) {
                if (item.id.equals(vid)) { vName = item.label; break; }
            }
            elVoiceBtn.setText(vName.isEmpty() ? L.t("Голос EL: выбрать ▾", "EL voice: pick ▾") : (L.t("Голос EL: ", "EL voice: ") + vName));

            String mid = edTtsModel.getText().toString().trim();
            if (mid.isEmpty()) mid = "eleven_flash_v2_5";
            elModelBtn.setText(L.t("Модель EL: ", "EL model: ") + mid + " ▾");
        };

        elVoiceBtn.setOnClickListener(v -> showElPicker(true, edTtsKey, edTtsVoice, edTtsModel, updateElLabels));
        elModelBtn.setOnClickListener(v -> showElPicker(false, edTtsKey, edTtsVoice, edTtsModel, updateElLabels));

        final Runnable refreshHttpWarn = () -> {
            String su = edUrl.getText().toString();
            String tu = Prefs.TTS_CUSTOM.equals(curProvider[0]) ? edTtsUrl.getText().toString() : bufCustUrl[0];
            boolean bad = Prefs.isInsecureHttp(su) || Prefs.isInsecureHttp(tu);
            httpWarn.setVisibility(bad ? View.VISIBLE : View.GONE);
        };
        android.text.TextWatcher warnWatcher = new android.text.TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int a, int b, int c) { }
            @Override public void onTextChanged(CharSequence s, int a, int b, int c) { refreshHttpWarn.run(); }
            @Override public void afterTextChanged(android.text.Editable s) { }
        };
        edUrl.addTextChangedListener(warnWatcher);
        edTtsUrl.addTextChangedListener(warnWatcher);

        final Runnable updateVisibility = () -> {
            stashExtFields.run();
            String p = curProvider[0];
            shownExtProv[0] = p;
            provBtn.setText(L.t("Провайдер: ", "Provider: ") + Prefs.getTtsProviderLabel(p));
            boolean isSys = Prefs.TTS_SYSTEM.equals(p);
            boolean isDuo = Prefs.TTS_SERVER_DUO.equals(p);
            sysBox.setVisibility(isSys ? View.VISIBLE : View.GONE);
            extBox.setVisibility((isSys || isDuo) ? View.GONE : View.VISIBLE);
            duoBox.setVisibility(isDuo ? View.VISIBLE : View.GONE);
            boolean isEl = Prefs.TTS_ELEVENLABS.equals(p);
            elVoiceBtn.setVisibility(isEl ? View.VISIBLE : View.GONE);
            elModelBtn.setVisibility(isEl ? View.VISIBLE : View.GONE);
            if (isDuo) {
                duoVoiceBtn.setText(serverVoiceButtonLabel(curSrvVoice[0]));
            } else if (isEl) {
                edTtsUrl.setVisibility(View.GONE);
                edTtsKey.setHint("ElevenLabs API Key");
                edTtsKey.setText(bufElKey[0]);
                edTtsVoice.setHint("ElevenLabs Voice ID");
                edTtsVoice.setText(bufElVoice[0]);
                edTtsModel.setVisibility(View.VISIBLE);
                edTtsModel.setHint(L.t("Модель (по умолч. eleven_flash_v2_5)", "Model (default eleven_flash_v2_5)"));
                edTtsModel.setText(bufElModel[0]);
                updateElLabels.run();
            } else if (Prefs.TTS_FISHAUDIO.equals(p)) {
                edTtsUrl.setVisibility(View.GONE);
                edTtsKey.setHint("Fish Audio API Key");
                edTtsKey.setText(bufFishKey[0]);
                edTtsVoice.setHint(L.t("Reference ID (опционально)", "Reference ID (optional)"));
                edTtsVoice.setText(bufFishRef[0]);
                edTtsModel.setVisibility(View.GONE);
            } else if (Prefs.TTS_CUSTOM.equals(p)) {
                edTtsUrl.setVisibility(View.VISIBLE);
                edTtsUrl.setText(bufCustUrl[0]);
                edTtsKey.setHint(L.t("API Key (опционально)", "API Key (optional)"));
                edTtsKey.setText(bufCustKey[0]);
                edTtsVoice.setHint(L.t("Voice (опционально)", "Voice (optional)"));
                edTtsVoice.setText(bufCustVoice[0]);
                edTtsModel.setVisibility(View.VISIBLE);
                edTtsModel.setHint(L.t("Модель (опц., для /audio/speech)", "Model (opt., for /audio/speech)"));
                edTtsModel.setText(bufCustModel[0]);
            }
            refreshHttpWarn.run();
        };
        updateVisibility.run();

        provBtn.setOnClickListener(v -> {
            int curIdx = 0;
            for (int i = 0; i < providers.length; i++) {
                if (providers[i].equals(curProvider[0])) { curIdx = i; break; }
            }
            new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle(L.t("Провайдер TTS", "TTS Provider"))
                .setSingleChoiceItems(providerLabels, curIdx, (d, which) -> {
                    curProvider[0] = providers[which];
                    updateVisibility.run();
                    d.dismiss();
                })
                .setNegativeButton(L.t("Отмена", "Cancel"), null)
                .show();
        });

        // --- Ядро duckai.js (OTA, выключено по умолчанию) ---
        box.addView(sectionLabel(L.t("Ядро duckai.js (OTA)", "duckai.js Core (OTA)")));
        final boolean[] curCoreAuto = {Prefs.isCoreAutoUpdateEnabled()};
        final TextView coreInfoTv = new TextView(this);
        coreInfoTv.setTextColor(COL_TEXT_SEC);
        coreInfoTv.setTextSize(11.5f);
        coreInfoTv.setText(CoreUpdater.getActiveStatusLabel(this));
        coreInfoTv.setPadding(0, 0, 0, dp(4));
        box.addView(coreInfoTv);

        final Button coreAutoBtn = pillButton("", COL_SURFACE, COL_TEXT_SEC, 12, false);
        final Runnable refreshCoreAutoBtn = () -> {
            if (curCoreAuto[0]) {
                coreAutoBtn.setText(L.t("Обновление с GitHub: ВКЛ (24ч)", "Core update from GitHub: ON (24h)"));
                coreAutoBtn.setTextColor(COL_THINK_FG);
                coreAutoBtn.setBackground(pillDrawable(COL_THINK_BG, false));
            } else {
                coreAutoBtn.setText(L.t("Обновление с GitHub: ВЫКЛ", "Core update from GitHub: OFF"));
                coreAutoBtn.setTextColor(COL_TEXT_SEC);
                coreAutoBtn.setBackground(pillDrawable(COL_SURFACE, false));
            }
        };
        refreshCoreAutoBtn.run();
        coreAutoBtn.setOnClickListener(v -> {
            curCoreAuto[0] = !curCoreAuto[0];
            refreshCoreAutoBtn.run();
        });
        LinearLayout.LayoutParams caLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(36));
        caLp.bottomMargin = dp(6);
        box.addView(coreAutoBtn, caLp);

        final Button coreCheckBtn = pillButton(
                L.t("Проверить обновление ядра", "Check for core update"),
                COL_SURFACE_ALT, COL_TEXT_PRI, 12, false);
        LinearLayout.LayoutParams ccLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(36));
        ccLp.bottomMargin = dp(6);
        box.addView(coreCheckBtn, ccLp);

        final Button coreRollbackBtn = pillButton(
                L.t("Откатить на встроенное", "Rollback to bundled"),
                COL_SURFACE, Color.parseColor("#FFB4AB"), 12, false);
        coreRollbackBtn.setVisibility(CoreUpdater.hasValidOverride(this) ? View.VISIBLE : View.GONE);
        LinearLayout.LayoutParams crLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(36));
        crLp.bottomMargin = dp(4);
        box.addView(coreRollbackBtn, crLp);

        final Runnable refreshCoreUi = () -> {
            coreInfoTv.setText(CoreUpdater.getActiveStatusLabel(MainActivity.this));
            coreRollbackBtn.setVisibility(CoreUpdater.hasValidOverride(MainActivity.this) ? View.VISIBLE : View.GONE);
        };

        coreCheckBtn.setOnClickListener(v -> {
            String checking = L.t("Проверяю duckai-core на GitHub…", "Checking duckai-core on GitHub…");
            setStatus(checking);
            Toast.makeText(MainActivity.this, checking, Toast.LENGTH_SHORT).show();
            CoreUpdater.checkAsync(MainActivity.this, true, new CoreUpdater.CheckCallback() {
                @Override public void onUpdateAvailable(CoreUpdater.UpdateInfo info) {
                    runOnUiThread(() -> {
                        if (!isFinishing() && !isDestroyed()) {
                            showCoreUpdateDialog(info, refreshCoreUi);
                        }
                    });
                }
                @Override public void onUpToDate(String activeSha8, boolean isOta) {
                    runOnUiThread(() -> {
                        String msg = L.t("Ядро актуально · ", "Core is up to date · ") + activeSha8;
                        setStatus(msg);
                        Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
                        refreshCoreUi.run();
                    });
                }
                @Override public void onError(String message) {
                    runOnUiThread(() -> {
                        String msg = L.t("Ошибка проверки ядра: ", "Core check failed: ") + message;
                        setStatus(msg);
                        Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show();
                    });
                }
            });
        });

        coreRollbackBtn.setOnClickListener(v -> {
            CoreUpdater.rollbackToBundled(MainActivity.this);
            duck = null;
            refreshCoreUi.run();
            String msg = L.t("Откат на встроенное ядро выполнен.", "Rolled back to bundled core.");
            setStatus(msg);
            Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
        });

        final Runnable doSave = () -> {
            stashExtFields.run();
            Prefs.saveServer(
                edUrl.getText().toString(),
                edKey.getText().toString(),
                edServerModel.getText().toString()
            );
            Prefs.saveAllTts(
                curProvider[0],
                curPitch[0],
                curRate[0],
                curVoiceName[0],
                curSrvVoice[0],
                bufElKey[0], bufElVoice[0], bufElModel[0],
                bufFishKey[0], bufFishRef[0],
                bufCustUrl[0], bufCustKey[0], bufCustVoice[0], bufCustModel[0]
            );
            Prefs.setCoreAutoUpdateEnabled(curCoreAuto[0]);
            if (Prefs.TTS_SYSTEM.equals(curProvider[0]) && ttsEnabled) {
                ensureTts(this::applySystemTtsParams);
            } else {
                applySystemTtsParams();
            }
            refreshControls();
            String sUrl = Prefs.getServerUrl();
            setStatus(L.t("Сохранено. TTS: ", "Saved. TTS: ") + Prefs.getTtsProviderLabel(curProvider[0])
                    + (sUrl.isEmpty() ? "" : L.t(" · Сервер OK", " · Server OK")));
        };

        AlertDialog dlg = new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(L.t("Настройки", "Settings"))
            .setView(sv)
            .setPositiveButton(L.t("Сохранить", "Save"), (d, w) -> {
                stashExtFields.run();
                String su = edUrl.getText().toString().trim();
                String tu = bufCustUrl[0].trim();
                if (Prefs.isInsecureHttp(su) || Prefs.isInsecureHttp(tu)) {
                    new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                        .setTitle(L.t("Соединение не защищено (HTTP)", "Insecure connection (HTTP)"))
                        .setMessage(L.t("Адрес без замочка (http://) — весь интернет/сеть видит запросы и API-ключ. Заменить на https://?",
                                "No padlock (http://) — network observers can see requests and API key. Switch to https://?"))
                        .setPositiveButton(L.t("Заменить на HTTPS", "Switch to HTTPS"), (d2, w2) -> {
                            if (Prefs.isInsecureHttp(su)) edUrl.setText("https://" + su.substring(7));
                            if (Prefs.isInsecureHttp(tu)) {
                                String fixed = "https://" + tu.substring(7);
                                bufCustUrl[0] = fixed;
                                if (Prefs.TTS_CUSTOM.equals(shownExtProv[0])) edTtsUrl.setText(fixed);
                            }
                            Prefs.setInsecureHttpConfirmed(false);
                            doSave.run();
                        })
                        .setNegativeButton(L.t("Всё равно HTTP", "Keep HTTP"), (d2, w2) -> {
                            Prefs.setInsecureHttpConfirmed(true);
                            doSave.run();
                        })
                        .show();
                    return;
                }
                Prefs.setInsecureHttpConfirmed(false);
                doSave.run();
            })
            .setNeutralButton(L.t("Сбросить сервер", "Reset server"), (d, w) -> {
                Prefs.clearServer();
                refreshControls();
                setStatus(L.t("Настройки сервера очищены.", "Server settings cleared."));
            })
            .setNegativeButton(L.t("Отмена", "Cancel"), null)
            .create();
        dlg.show();
        phoneSetupBtn.setOnClickListener(v -> {
            dlg.dismiss();
            showPhoneSetupDialog();
        });
    }

    void showCoreUpdateDialog(CoreUpdater.UpdateInfo info, Runnable onUpdated) {
        if (info == null) return;
        String kb = info.size > 0 ? String.format(Locale.US, "%.1f KB", info.size / 1024f) : "?";
        String ver = (info.version == null || info.version.isEmpty()) ? info.shortSha() : info.version;
        String msg = L.t(
                "Доступно обновление duckai.js (" + ver + ", " + kb + ", sha256 " + info.shortSha() + ").\n\n"
                        + "Подпись SHA256withRSA будет проверена сертификатом этого APK, "
                        + "после чего выполнится smoke-test в QuickJS. Переустанавливать APK не нужно.",
                "A duckai.js core update is available (" + ver + ", " + kb + ", sha256 " + info.shortSha() + ").\n\n"
                        + "Its SHA256withRSA signature will be verified against this APK certificate, "
                        + "followed by a QuickJS smoke-test. No APK reinstall needed.");
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(L.t("Обновление ядра", "Core update"))
            .setMessage(msg)
            .setPositiveButton(L.t("Обновить", "Update"), (d, w) -> {
                String dlMsg = L.t("Скачиваю и проверяю ядро…", "Downloading & verifying core…");
                setStatus(dlMsg);
                Toast.makeText(MainActivity.this, dlMsg, Toast.LENGTH_SHORT).show();
                CoreUpdater.downloadAndInstallAsync(MainActivity.this, info, new CoreUpdater.InstallCallback() {
                    @Override public void onInstalled(CoreUpdater.UpdateInfo installed) {
                        runOnUiThread(() -> {
                            duck = null;
                            String ok = L.t("Ядро обновлено · ", "Core updated · ") + installed.shortSha();
                            setStatus(ok);
                            Toast.makeText(MainActivity.this, ok, Toast.LENGTH_LONG).show();
                            if (onUpdated != null) onUpdated.run();
                        });
                    }
                    @Override public void onError(String message) {
                        runOnUiThread(() -> {
                            String err = L.t("Обновление отклонено: ", "Update rejected: ") + message;
                            setStatus(err);
                            Toast.makeText(MainActivity.this, err, Toast.LENGTH_LONG).show();
                        });
                    }
                });
            })
            .setNegativeButton(L.t("Позже", "Later"), null)
            .show();
    }

    String serverVoiceButtonLabel(String voiceId) {
        if (voiceId == null || voiceId.trim().isEmpty()) {
            return L.t("Голос сервера: Auto (EN/RU) ▾", "Server voice: Auto (EN/RU) ▾");
        }
        return L.t("Голос сервера: ", "Server voice: ") + voiceId.trim() + " ▾";
    }

    void showServerVoicePicker(String[] curSrvVoice, Button duoVoiceBtn) {
        List<TtsClient.ElItem> cached = TtsClient.getCachedServerVoices();
        if (TtsClient.isServerVoicesCacheFresh() && !cached.isEmpty()) {
            presentServerVoiceList(cached, curSrvVoice, duoVoiceBtn);
            return;
        }
        Toast.makeText(this, L.t("Загружаю голоса с сервера…", "Loading server voices…"), Toast.LENGTH_SHORT).show();
        TtsClient.fetchServerVoicesAsync(false, new TtsClient.ServerVoicesCallback() {
            @Override public void onLoaded(List<TtsClient.ElItem> voices, String def, boolean fromNetwork) {
                runOnUiThread(() -> presentServerVoiceList(voices, curSrvVoice, duoVoiceBtn));
            }
            @Override public void onError(String message) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show());
            }
        });
    }

    void presentServerVoiceList(List<TtsClient.ElItem> voices, String[] curSrvVoice, Button duoVoiceBtn) {
        final String cur = curSrvVoice != null ? curSrvVoice[0] : Prefs.getServerTtsVoice();
        List<String> ids = new ArrayList<>();
        List<String> labels = new ArrayList<>();
        ids.add("");
        labels.add(L.t("Auto (EN=af_heart / RU=irina)", "Auto (EN=af_heart / RU=irina)"));
        for (TtsClient.ElItem it : voices) {
            ids.add(it.id);
            labels.add(it.label);
        }
        int checked = 0;
        for (int i = 0; i < ids.size(); i++) {
            if (ids.get(i).equals(cur)) { checked = i; break; }
        }
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(L.t("Голоса сервера", "Server voices"))
            .setSingleChoiceItems(labels.toArray(new String[0]), checked, (d, which) -> {
                String chosen = ids.get(which);
                if (curSrvVoice != null) curSrvVoice[0] = chosen;
                if (duoVoiceBtn != null) duoVoiceBtn.setText(serverVoiceButtonLabel(chosen));
                Prefs.setServerTtsVoice(chosen);
                if (duoVoiceBtn == null) {
                    Prefs.setTtsProvider(Prefs.TTS_SERVER_DUO);
                    ttsEnabled = true;
                    DuckJS.setTtsEnabled(true);
                    refreshControls();
                    setStatus("TTS: " + (chosen.isEmpty() ? "Duo Auto" : chosen));
                }
                d.dismiss();
            })
            .setNeutralButton(L.t("Обновить", "Refresh"), (d, w) ->
                TtsClient.fetchServerVoicesAsync(true, new TtsClient.ServerVoicesCallback() {
                    @Override public void onLoaded(List<TtsClient.ElItem> v2, String def2, boolean fn) {
                        runOnUiThread(() -> presentServerVoiceList(v2, curSrvVoice, duoVoiceBtn));
                    }
                    @Override public void onError(String message) {
                        runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show());
                    }
                })
            )
            .setNegativeButton(L.t("Отмена", "Cancel"), null)
            .show();
    }

    /** Долгий тап по кнопке динамика: быстрый выбор TTS-провайдера и голосов VPS в 1 тап. */
    void showQuickTtsPicker() {
        final String curProv = Prefs.getTtsProvider();
        final String[] providers = {
            Prefs.TTS_SYSTEM, Prefs.TTS_SERVER_DUO, Prefs.TTS_ELEVENLABS, Prefs.TTS_FISHAUDIO, Prefs.TTS_CUSTOM
        };
        List<String> labels = new ArrayList<>();
        int checked = 0;
        for (int i = 0; i < providers.length; i++) {
            String p = providers[i];
            boolean ok = Prefs.hasTtsConfigured(p);
            String mark = ok ? " ✓" : "";
            String extra = "";
            if (Prefs.TTS_SERVER_DUO.equals(p) && !Prefs.getServerTtsVoice().isEmpty()) {
                extra = " (" + Prefs.getServerTtsVoice() + ")";
            }
            labels.add(Prefs.getTtsProviderLabel(p) + extra + mark);
            if (p.equals(curProv)) checked = i;
        }
        final boolean hasServer = !Prefs.getServerUrl().isEmpty();
        AlertDialog.Builder b = new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(L.t("Быстрый выбор TTS", "Quick TTS switch"))
            .setSingleChoiceItems(labels.toArray(new String[0]), checked, (d, which) -> {
                String p = providers[which];
                Prefs.setTtsProvider(p);
                ttsEnabled = true;
                DuckJS.setTtsEnabled(true);
                if (Prefs.TTS_SYSTEM.equals(p)) ensureTts(this::applySystemTtsParams);
                refreshControls();
                setStatus("TTS: " + Prefs.getTtsProviderLabel(p));
                d.dismiss();
            })
            .setNegativeButton(L.t("Закрыть", "Close"), null);
        if (hasServer) {
            b.setPositiveButton(L.t("Голоса VPS ▾", "VPS voices ▾"), (d, w) -> showServerVoicePicker(null, null));
        }
        b.show();
    }

    void showPhoneSetupDialog() {
        if (setupServer != null) {
            setupServer.stop();
            setupServer = null;
        }
        final boolean compact = isCompactScreen();
        final boolean round = getResources().getConfiguration().isScreenRound();
        final AlertDialog[] holder = new AlertDialog[1];
        final SetupServer srv = new SetupServer(new SetupServer.Listener() {
            @Override public void onSaved(String summary) {
                runOnUiThread(() -> {
                    setupServer = null;
                    if (Prefs.TTS_SYSTEM.equals(Prefs.getTtsProvider()) && ttsEnabled) {
                        ensureTts(MainActivity.this::applySystemTtsParams);
                    } else {
                        applySystemTtsParams();
                    }
                    refreshControls();
                    setStatus(summary);
                    Toast.makeText(MainActivity.this, summary, Toast.LENGTH_LONG).show();
                    if (holder[0] != null && holder[0].isShowing()) holder[0].dismiss();
                });
            }
            @Override public void onError(String message) {
                runOnUiThread(() -> setStatus(message));
            }
            @Override public void onStopped(String reason) {
                runOnUiThread(() -> {
                    setupServer = null;
                    setStatus(reason);
                    if (holder[0] != null && holder[0].isShowing()) holder[0].dismiss();
                });
            }
        });
        try {
            srv.start();
        } catch (Exception e) {
            new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle(L.t("Настройка с телефона", "Setup from phone"))
                .setMessage(L.t("Не удалось запустить локальный сервер: ", "Could not start local server: ")
                        + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName())
                        + L.t("\n\nПодключи часы/телефон к Wi-Fi и попробуй снова.", "\n\nConnect to Wi-Fi and try again."))
                .setPositiveButton("OK", null)
                .show();
            return;
        }
        setupServer = srv;

        ScrollView sv = new ScrollView(this);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(dp(round ? 14 : 18), dp(10), dp(round ? 14 : 18), dp(10));
        sv.addView(box);

        int qrPx = dp(compact ? 144 : 196);
        try {
            ImageView iv = new ImageView(this);
            iv.setImageBitmap(QrLite.encodeBitmap(srv.getQrUrl(), qrPx));
            iv.setScaleType(ImageView.ScaleType.FIT_CENTER);
            iv.setAdjustViewBounds(true);
            GradientDrawable frame = new GradientDrawable();
            frame.setColor(0xFFFFFFFF);
            frame.setCornerRadius(dp(12));
            iv.setBackground(frame);
            iv.setPadding(dp(4), dp(4), dp(4), dp(4));
            LinearLayout.LayoutParams ivLp = new LinearLayout.LayoutParams(qrPx, qrPx);
            ivLp.bottomMargin = dp(8);
            box.addView(iv, ivLp);
        } catch (Throwable ignore) { }

        TextView pinTv = new TextView(this);
        pinTv.setText("PIN: " + srv.getPin());
        pinTv.setTextColor(COL_LOCAL_BG);
        pinTv.setTextSize(round ? 17 : 20);
        pinTv.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        pinTv.setGravity(Gravity.CENTER);
        box.addView(pinTv);

        TextView urlTv = new TextView(this);
        urlTv.setText(srv.getShortUrl());
        urlTv.setTextColor(COL_TEXT_PRI);
        urlTv.setTextSize(round ? 11.5f : 13f);
        urlTv.setTypeface(Typeface.MONOSPACE);
        urlTv.setGravity(Gravity.CENTER);
        urlTv.setPadding(0, dp(2), 0, dp(6));
        box.addView(urlTv);

        TextView hintTv = new TextView(this);
        hintTv.setText(L.t("Отсканируй камерой телефона (один Wi-Fi). Авто-стоп через 3 мин.",
                "Scan with your phone camera (same Wi-Fi). Auto-stops in 3 min."));
        hintTv.setTextColor(COL_TEXT_SEC);
        hintTv.setTextSize(round ? 10.5f : 11.5f);
        hintTv.setGravity(Gravity.CENTER);
        box.addView(hintTv);

        AlertDialog d = new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(round ? null : L.t("Настройка с телефона", "Setup from phone"))
            .setView(sv)
            .setNegativeButton(L.t("Закрыть", "Close"), null)
            .create();
        d.setOnDismissListener(di -> {
            if (setupServer == srv) {
                srv.stop();
                setupServer = null;
            }
        });
        holder[0] = d;
        d.show();
    }

    TextView sectionLabel(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(COL_LOCAL_BG);
        tv.setTextSize(12);
        tv.setTypeface(null, Typeface.BOLD);
        tv.setPadding(0, dp(8), 0, dp(4));
        return tv;
    }

    EditText inputField(String hint, String value, int inputType) {
        EditText et = new EditText(this);
        et.setHint(hint);
        et.setText(value == null ? "" : value);
        et.setTextColor(COL_TEXT_PRI);
        et.setHintTextColor(COL_TEXT_SEC);
        et.setTextSize(13);
        et.setSingleLine(true);
        et.setInputType(inputType);
        return et;
    }

    String voiceButtonLabel(String voiceName) {
        if (voiceName == null || voiceName.isEmpty()) return L.t("Голос: По умолчанию", "Voice: Default");
        String shortName = voiceName.length() > 20 ? voiceName.substring(0, 19) + "…" : voiceName;
        return L.t("Голос: ", "Voice: ") + shortName;
    }

    void showElPicker(boolean pickVoice, EditText edTtsKey, EditText edTtsVoice,
                      EditText edTtsModel, Runnable updateElLabels) {
        List<TtsClient.ElItem> cached = pickVoice ? TtsClient.getCachedElVoices() : TtsClient.getCachedElModels();
        boolean needFetch = (pickVoice && cached.isEmpty()) || !TtsClient.isElCacheFresh();
        String apiKey = edTtsKey.getText().toString().trim();
        if (needFetch && !apiKey.isEmpty()) {
            setStatus(L.t("Загружаю каталог ElevenLabs…", "Loading ElevenLabs catalog…"));
            TtsClient.fetchElevenLabsCatalogAsync(apiKey, cached.isEmpty(), new TtsClient.ElCatalogCallback() {
                @Override public void onLoaded(List<TtsClient.ElItem> models, List<TtsClient.ElItem> voices, boolean fromNet) {
                    runOnUiThread(() -> {
                        setStatus(fromNet ? L.t("Каталог ElevenLabs обновлён (кэш 24 ч).", "ElevenLabs catalog updated (24h cache).") : L.t("Готов.", "Ready."));
                        showElListDialog(pickVoice, pickVoice ? voices : models,
                                edTtsKey, edTtsVoice, edTtsModel, updateElLabels);
                    });
                }
                @Override public void onError(String message) {
                    runOnUiThread(() -> {
                        setStatus(message);
                        android.widget.Toast.makeText(MainActivity.this, message, android.widget.Toast.LENGTH_SHORT).show();
                        if (!cached.isEmpty()) {
                            showElListDialog(pickVoice, cached, edTtsKey, edTtsVoice, edTtsModel, updateElLabels);
                        }
                    });
                }
            });
            return;
        }
        if (pickVoice && cached.isEmpty()) {
            String msg = L.t("Введи ElevenLabs API Key, чтобы загрузить голоса.", "Enter ElevenLabs API Key to load voices.");
            setStatus(msg);
            android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_SHORT).show();
            return;
        }
        showElListDialog(pickVoice, cached, edTtsKey, edTtsVoice, edTtsModel, updateElLabels);
    }

    void showElListDialog(boolean pickVoice, List<TtsClient.ElItem> list,
                          EditText edTtsKey, EditText edTtsVoice, EditText edTtsModel, Runnable updateElLabels) {
        EditText target = pickVoice ? edTtsVoice : edTtsModel;
        String cur = target.getText().toString().trim();
        CharSequence[] items = new CharSequence[list.size() + 1];
        int checked = -1;
        for (int i = 0; i < list.size(); i++) {
            TtsClient.ElItem it = list.get(i);
            items[i] = it.label;
            if (it.id.equals(cur)) checked = i;
        }
        items[list.size()] = L.t("↻ Обновить с ElevenLabs", "↻ Refresh from ElevenLabs");

        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(pickVoice ? L.t("Голос ElevenLabs", "ElevenLabs Voice") : L.t("Модель ElevenLabs", "ElevenLabs Model"))
            .setSingleChoiceItems(items, checked, (d, which) -> {
                d.dismiss();
                if (which == list.size()) {
                    setStatus(L.t("Обновляю ElevenLabs…", "Refreshing ElevenLabs…"));
                    TtsClient.fetchElevenLabsCatalogAsync(edTtsKey.getText().toString().trim(), true,
                        new TtsClient.ElCatalogCallback() {
                            @Override public void onLoaded(List<TtsClient.ElItem> models, List<TtsClient.ElItem> voices, boolean fromNet) {
                                runOnUiThread(() -> {
                                    setStatus(L.t("Каталог ElevenLabs обновлён.", "ElevenLabs catalog updated."));
                                    showElListDialog(pickVoice, pickVoice ? voices : models,
                                            edTtsKey, edTtsVoice, edTtsModel, updateElLabels);
                                });
                            }
                            @Override public void onError(String message) {
                                setStatus(message);
                            }
                        });
                    return;
                }
                target.setText(list.get(which).id);
                updateElLabels.run();
            })
            .setNegativeButton(L.t("Закрыть", "Close"), null)
            .show();
    }

    void showSystemVoicePicker(String[] curVoiceName, Button voiceBtn) {
        ensureTts(() -> runOnUiThread(() -> {
            List<String> names = new ArrayList<>();
            List<String> labels = new ArrayList<>();
            names.add("");
            labels.add(L.t("По умолчанию (ru-RU)", "Default (en-US)"));
            if (tts != null && ttsReady) {
                try {
                    Set<Voice> vs = tts.getVoices();
                    if (vs != null) {
                        List<Voice> ru = new ArrayList<>();
                        List<Voice> other = new ArrayList<>();
                        for (Voice v : vs) {
                            if (v == null || v.getLocale() == null) continue;
                            if ("ru".equalsIgnoreCase(v.getLocale().getLanguage())) ru.add(v);
                            else other.add(v);
                        }
                        Collections.sort(ru, (a, b) -> a.getName().compareTo(b.getName()));
                        for (Voice v : ru) {
                            names.add(v.getName());
                            labels.add(v.getName() + (v.isNetworkConnectionRequired() ? " (online)" : ""));
                        }
                        if (ru.isEmpty()) {
                            Collections.sort(other, (a, b) -> a.getName().compareTo(b.getName()));
                            int lim = Math.min(20, other.size());
                            for (int i = 0; i < lim; i++) {
                                Voice v = other.get(i);
                                names.add(v.getName());
                                labels.add(v.getLocale().toLanguageTag() + " · " + v.getName());
                            }
                        }
                    }
                } catch (Throwable ignore) { }
            }
            int checked = Math.max(0, names.indexOf(curVoiceName[0]));
            CharSequence[] items = labels.toArray(new CharSequence[0]);
            new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle(L.t("Системный голос", "System Voice"))
                .setSingleChoiceItems(items, checked, (d, which) -> {
                    curVoiceName[0] = names.get(which);
                    voiceBtn.setText(voiceButtonLabel(curVoiceName[0]));
                    d.dismiss();
                })
                .setNegativeButton(L.t("Закрыть", "Close"), null)
                .show();
        }));
    }

    // ===== модели и FAST / THINK =====

    DuckJS.ModelInfo findModelInfo(String id) {
        for (DuckJS.ModelInfo m : models) {
            if (m.id.equals(id)) return m;
        }
        return null;
    }

    void normalizeEffortForModel() {
        DuckJS.ModelInfo mi = findModelInfo(selectedModel);
        if (mi == null || !mi.supportsReasoning) {
            selectedEffort = "none";
        } else if (!"none".equals(selectedEffort)) {
            boolean ok = false;
            for (String e : mi.efforts) {
                if (e.equalsIgnoreCase(selectedEffort)) { ok = true; break; }
            }
            if (!ok) selectedEffort = mi.bestReasoningEffort;
        }
    }

    void refreshControls() {
        if (modelBtn == null || effortBtn == null) return;
        DuckJS.ModelInfo mi = findModelInfo(selectedModel);
        String label = mi != null ? mi.name : selectedModel;
        if (label.length() > 16) label = label.substring(0, 15) + "…";
        modelBtn.setText(label + " ▾");

        boolean canThink = mi != null && mi.supportsReasoning;
        boolean thinking = canThink && !"none".equalsIgnoreCase(selectedEffort);
        effortBtn.setEnabled(canThink && !busy);
        effortBtn.setAlpha(canThink ? 1f : 0.45f);
        if (thinking) {
            effortBtn.setText("THINK");
            effortBtn.setTextColor(COL_THINK_FG);
            effortBtn.setBackground(pillDrawable(COL_THINK_BG, false));
        } else {
            effortBtn.setText("FAST");
            effortBtn.setTextColor(canThink ? COL_TEXT_PRI : COL_TEXT_SEC);
            effortBtn.setBackground(pillDrawable(COL_SURFACE, false));
        }

        if (micServer != null) {
            boolean hasSrv = !Prefs.getServerUrl().isEmpty();
            micServer.setAlpha(busy ? 0.55f : (hasSrv ? 1f : 0.72f));
        }

        if (ttsBtn != null) {
            ttsBtn.style(
                ttsEnabled ? COL_THINK_BG : COL_SURFACE,
                ttsEnabled ? COL_THINK_FG : COL_TEXT_SEC,
                ttsEnabled ? IconBtn.ICON_SPEAKER_ON : IconBtn.ICON_SPEAKER_OFF
            );
        }
        if (retryBtn != null) {
            boolean canRetry = lastQuestion != null && !busy;
            retryBtn.setEnabled(canRetry);
            retryBtn.setAlpha(canRetry ? 1f : 0.42f);
            retryBtn.style(COL_SURFACE_ALT, canRetry ? COL_TEXT_PRI : COL_TEXT_SEC, IconBtn.ICON_RETRY);
        }
        if (settingsBtn != null) {
            settingsBtn.setEnabled(!busy);
            settingsBtn.setAlpha(busy ? 0.55f : 1f);
            settingsBtn.style(COL_SURFACE, COL_TEXT_PRI, IconBtn.ICON_GEAR);
        }
    }

    void toggleEffort() {
        DuckJS.ModelInfo mi = findModelInfo(selectedModel);
        if (mi == null || !mi.supportsReasoning) return;
        selectedEffort = "none".equalsIgnoreCase(selectedEffort) ? mi.bestReasoningEffort : "none";
        DuckJS.saveSelection(selectedModel, selectedEffort);
        refreshControls();
        setStatus(L.t("Режим: ", "Mode: ") + ("none".equals(selectedEffort) ? "FAST" : "THINK (" + selectedEffort + ")"));
    }

    void showModelDialog() {
        if (busy) return;
        if (models.isEmpty()) models = DuckJS.getCachedModels();
        CharSequence[] items = new CharSequence[models.size() + 1];
        int checked = -1;
        for (int i = 0; i < models.size(); i++) {
            DuckJS.ModelInfo m = models.get(i);
            String tag = m.supportsReasoning ? " · +Think" : "";
            items[i] = m.name + tag;
            if (m.id.equals(selectedModel)) checked = i;
        }
        items[models.size()] = L.t("↻ Обновить список моделей", "↻ Refresh models");

        AlertDialog.Builder b = new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert);
        b.setTitle(L.t("Модель", "Model"));
        b.setSingleChoiceItems(items, checked, (dialog, which) -> {
            dialog.dismiss();
            if (which == models.size()) {
                setStatus(L.t("Обновляю модели…", "Refreshing models…"));
                DuckJS.fetchModelsAsync(true, new DuckJS.ModelsListener() {
                    @Override public void onModels(List<DuckJS.ModelInfo> list, boolean fromNetwork) {
                        runOnUiThread(() -> {
                            models = list;
                            normalizeEffortForModel();
                            refreshControls();
                            setStatus(L.t("Модели обновлены: ", "Models updated: ") + list.size());
                        });
                    }
                    @Override public void onError(String message) {
                        setStatus(message);
                    }
                });
                return;
            }
            DuckJS.ModelInfo chosen = models.get(which);
            selectedModel = chosen.id;
            normalizeEffortForModel();
            DuckJS.saveSelection(selectedModel, selectedEffort);
            refreshControls();
            setStatus(L.t("Модель: ", "Model: ") + chosen.name);
        });
        b.setNegativeButton(L.t("Закрыть", "Close"), null);
        b.show();
    }

    // ===== TTS (системный с настройкой тона/скорости/голоса + внешний через TtsClient) =====

    void ensureTts(Runnable onReady) {
        if (tts != null) {
            if (ttsReady) {
                applySystemTtsParams();
                if (onReady != null) onReady.run();
            }
            return;
        }
        try {
            tts = new TextToSpeech(this, st -> {
                if (st == TextToSpeech.SUCCESS && tts != null) {
                    ttsReady = true;
                    applySystemTtsParams();
                    if (onReady != null) onReady.run();
                } else {
                    ttsReady = false;
                }
            });
        } catch (Throwable t) {
            ttsReady = false;
        }
    }

    void applySystemTtsParams() {
        if (tts == null || !ttsReady) return;
        try {
            tts.setPitch(Prefs.getTtsPitch());
            tts.setSpeechRate(Prefs.getTtsRate());
            String wanted = Prefs.getTtsVoiceName();
            boolean applied = false;
            if (!wanted.isEmpty()) {
                Set<Voice> vs = tts.getVoices();
                if (vs != null) {
                    for (Voice v : vs) {
                        if (v != null && wanted.equals(v.getName())) {
                            tts.setVoice(v);
                            applied = true;
                            break;
                        }
                    }
                }
            }
            if (!applied) {
                int lr = tts.setLanguage(L.ttsLocale());
                if (lr == TextToSpeech.LANG_MISSING_DATA || lr == TextToSpeech.LANG_NOT_SUPPORTED) {
                    tts.setLanguage(Locale.getDefault());
                }
            }
        } catch (Throwable ignore) { }
    }

    void toggleTts() {
        ttsEnabled = !ttsEnabled;
        DuckJS.setTtsEnabled(ttsEnabled);
        if (ttsEnabled) {
            String prov = Prefs.getTtsProvider();
            if (Prefs.TTS_SYSTEM.equals(prov)) ensureTts(null);
            setStatus(L.t("Озвучка вкл (", "TTS on (") + Prefs.getTtsProviderLabel(prov) + ").");
        } else {
            stopSpeaking();
            setStatus(L.t("Озвучка выключена.", "TTS off."));
        }
        refreshControls();
    }

    void speakIfEnabled(String text) {
        if (!ttsEnabled || text == null || text.isEmpty() || L.t("(пустой ответ)", "(empty reply)").equals(text)) return;
        String prov = Prefs.getTtsProvider();
        if (Prefs.TTS_SYSTEM.equals(prov)) {
            ensureTts(null);
            if (tts != null && ttsReady) {
                try {
                    applySystemTtsParams();
                    tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "duck-" + System.currentTimeMillis());
                } catch (Throwable ignore) { }
            }
        } else {
            TtsClient.speakAsync(getApplicationContext(), prov, text, this::setStatus);
        }
    }

    void stopSpeaking() {
        TtsClient.stop();
        if (tts != null) {
            try { tts.stop(); } catch (Throwable ignore) { }
        }
    }

    // ===== вспомогательные UI-методы =====

    void setStatus(String s) { runOnUiThread(() -> status.setText(s)); }

    void append(String text) {
        runOnUiThread(() -> {
            log.append(text);
            if (log.length() > MAX_LOG_CHARS) {
                int cut = log.length() - MAX_LOG_CHARS;
                int nl = log.indexOf("\n", cut);
                log.delete(0, nl > 0 ? nl + 1 : cut);
            }
            chat.setText(log.toString());
            scroller.post(() -> scroller.fullScroll(View.FOCUS_DOWN));
        });
    }

    int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    // ===== голос =====

    void startVoice(int requestCode) {
        if (busy) return;
        stopSpeaking();
        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, L.speechLang());
        i.putExtra(RecognizerIntent.EXTRA_PROMPT, L.t("Говори, я слушаю", "Speak, I'm listening"));
        try {
            startActivityForResult(i, requestCode);
        } catch (Exception e) {
            setStatus(L.t("Голос недоступен — введи текстом.", "Voice unavailable — type instead."));
            showTextPromptDialog(requestCode);
        }
    }

    /** Текстовый фоллбэк: открывается автоматически без Google Speech или по долгому тапу на МИК. */
    void showTextPromptDialog(int requestCode) {
        if (busy) return;
        final EditText et = inputField(L.t("Введи вопрос…", "Type your question…"), "",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        et.setSingleLine(false);
        et.setMaxLines(3);
        LinearLayout wrap = new LinearLayout(this);
        wrap.setOrientation(LinearLayout.VERTICAL);
        wrap.setPadding(dp(16), dp(8), dp(16), dp(4));
        wrap.addView(et);
        String title = requestCode == REQ_SPEECH_SERVER
                ? L.t("Вопрос (Сервер)", "Ask (Server)")
                : L.t("Вопрос (Локально)", "Ask (Local)");
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(title)
            .setView(wrap)
            .setPositiveButton(L.t("Отправить", "Send"), (d, w) -> {
                String q = et.getText().toString().trim();
                if (q.isEmpty()) return;
                if (requestCode == REQ_SPEECH_LOCAL) askLocal(q);
                else if (requestCode == REQ_SPEECH_SERVER) askServer(q);
            })
            .setNegativeButton(L.t("Отмена", "Cancel"), null)
            .show();
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (res != RESULT_OK || data == null) return;
        List<String> r = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
        if (r == null || r.isEmpty()) return;
        String q = r.get(0);
        if (req == REQ_SPEECH_LOCAL) askLocal(q);
        else if (req == REQ_SPEECH_SERVER) askServer(q);
    }

    void setBusy(boolean b) {
        runOnUiThread(() -> {
            busy = b;
            micLocal.setEnabled(!b);
            micServer.setEnabled(!b);
            micLocal.setAlpha(b ? 0.55f : 1f);
            modelBtn.setEnabled(!b);
            modelBtn.setAlpha(b ? 0.55f : 1f);
            refreshControls();
        });
    }

    static String cleanText(String s) {
        if (s == null) return "";
        String r = RE_CITE_FULL.matcher(s).replaceAll("");
        r = RE_CITE_SELF.matcher(r).replaceAll("");
        r = r.replace("\\(", "").replace("\\)", "")
             .replace("\\[", "").replace("\\]", "")
             .replace("\\times", "×").replace("\\cdot", "·")
             .replace("\\approx", "≈").replace("\\le", "≤").replace("\\ge", "≥");
        r = RE_MD_HEAD.matcher(r).replaceAll("");
        r = r.replace("**", "").replace("__", "");
        r = RE_TRAIL_WS.matcher(r).replaceAll("\n");
        r = RE_MULTI_NL.matcher(r).replaceAll("\n\n").trim();
        return r.isEmpty() ? L.t("(пустой ответ)", "(empty reply)") : r;
    }

    static String formatError(String msg) {
        if (msg == null || msg.isEmpty()) return L.t("неизвестная ошибка", "unknown error");
        String low = msg.toLowerCase(Locale.US);
        if (low.contains("http 400")) {
            if (low.contains("context") || low.contains("length") || low.contains("too long") || low.contains("token")) {
                return L.t("HTTP 400: слишком длинный контекст — нажми «СБРОС». (", "HTTP 400: context too long — tap CLEAR. (") + msg + ")";
            }
            if (low.contains("model")) {
                return L.t("HTTP 400: модель недоступна или не поддерживается. (", "HTTP 400: model unavailable or unsupported. (") + msg + ")";
            }
            return L.t("HTTP 400: запрос отклонён (", "HTTP 400: request rejected (") + msg + ")";
        }
        if (low.contains("http 451")) {
            return L.t("HTTP 451: сервис недоступен в этом регионе/IP.", "HTTP 451: unavailable in this region/IP.");
        }
        if (low.contains("http 418")) {
            String code = "";
            java.util.regex.Matcher cm = java.util.regex.Pattern.compile("overrideCode\\\":\\\"([a-f0-9]+)").matcher(msg);
            if (cm.find()) code = " [" + cm.group(1) + "]";
            if (low.contains("err_bn_limit")) {
                return L.t("HTTP 418 ERR_BN_LIMIT" + code + ": антибот отклонил транспорт/IP. Попробуй MIC: SERVER или сборку Cronet.",
                           "HTTP 418 ERR_BN_LIMIT" + code + ": antibot rejected transport/IP. Try MIC: SERVER or the Cronet build.");
            }
            if (low.contains("err_rate_limit")) {
                return L.t("HTTP 418 ERR_RATE_LIMIT" + code + ": лимит запросов — сделай паузу.",
                           "HTTP 418 ERR_RATE_LIMIT" + code + ": rate limited — wait a bit.");
            }
            return L.t("HTTP 418 ERR_CHALLENGE" + code + ": проверка отклонена — нажми СБРОС и повтори.",
                       "HTTP 418 ERR_CHALLENGE" + code + ": challenge rejected — tap CLEAR and retry.");
        }
        return msg;
    }

    void retryLast() {
        if (lastQuestion == null || busy) return;
        if (lastRequestMode == REQ_SPEECH_SERVER) askServer(lastQuestion);
        else askLocal(lastQuestion);
    }

    // ===== локальный режим: ядро на устройстве =====

    void askLocal(String question) {
        if (busy) return;
        stopSpeaking();
        lastRequestMode = REQ_SPEECH_LOCAL;
        setBusy(true);
        lastQuestion = question;
        append(L.t("Вы: ", "You: ") + question + "\n");
        if (libError != null) {
            fail(L.t("[локально] ", "[local] ") + libError);
            return;
        }
        int cool = DuckJS.cooldownRemainingSec();
        if (cool > 0) {
            fail(L.t("[локально] Лимит 429 — пауза ещё " + cool + " с.", "[local] Rate limit 429 — wait " + cool + "s."));
            return;
        }
        int gap = DuckJS.minIntervalRemainingSec();
        if (gap > 0) {
            fail(L.t("[локально] Подожди " + gap + " с перед следующим запросом.", "[local] Wait " + gap + "s before next request."));
            return;
        }
        setStatus(L.t("Ядро на устройстве: думаю…", "On-device core: thinking…"));
        if (duck == null) {
            try { duck = new DuckJS(); } catch (Throwable t) {
                fail(L.t("[локально] libduckjs.so не загрузился: ", "[local] libduckjs.so failed to load: ") + t.getMessage());
                return;
            }
        }
        final String model = selectedModel;
        final String effort = selectedEffort;
        long t0 = System.currentTimeMillis();
        duck.ask(model, effort, SYSTEM_PROMPT, history, question, new DuckJS.Listener() {
            @Override public void onDone(String text) {
                long ms = System.currentTimeMillis() - t0;
                String clean = cleanText(text);
                runOnUiThread(() -> {
                    history.add(new String[]{"user", question});
                    history.add(new String[]{"assistant", clean});
                    while (history.size() > 12) history.remove(0);
                    append(L.t("Часы: ", "Watch: ") + clean + "\n\n");
                    setStatus(L.t("Готово (локально, " + (ms / 1000) + " с, " + DuckJS.lastRequestCount + " зап.).",
                            "Done (local, " + (ms / 1000) + "s, " + DuckJS.lastRequestCount + " req)."));
                    setBusy(false);
                    speakIfEnabled(clean);
                });
            }
            @Override public void onError(String message) { fail(message); }
        });
    }

    // ===== серверный режим: любой OpenAI-совместимый API из настроек =====

    static class ServerReply {
        final String text;
        final String audioB64;
        final String audioFormat;
        final String audioError;

        ServerReply(String text, String audioB64, String audioFormat, String audioError) {
            this.text = text;
            this.audioB64 = audioB64;
            this.audioFormat = audioFormat;
            this.audioError = audioError;
        }
    }

    void askServer(String question) {
        if (busy) return;
        final String serverUrl = Prefs.getServerUrl();
        if (serverUrl.isEmpty()) {
            setStatus(L.t("Укажи Server URL в настройках.", "Set Server URL in Settings."));
            showSettingsDialog();
            return;
        }
        if (Prefs.isInsecureHttp(serverUrl) && !Prefs.isInsecureHttpConfirmed()) {
            setStatus(L.t("Подтверди или замени http:// на https:// в настройках.", "Confirm or switch http:// to https:// in Settings."));
            showSettingsDialog();
            return;
        }
        final String serverKey = Prefs.getServerKey();
        final String modelOverride = Prefs.getServerModel();
        final String model = modelOverride.isEmpty() ? selectedModel : modelOverride;
        final String effort = selectedEffort;
        final boolean wantDuoAudio = ttsEnabled && Prefs.TTS_SERVER_DUO.equals(Prefs.getTtsProvider());

        stopSpeaking();
        lastRequestMode = REQ_SPEECH_SERVER;
        setBusy(true);
        lastQuestion = question;
        append(L.t("Вы: ", "You: ") + question + "\n");
        setStatus(wantDuoAudio
                ? L.t("Сервер Duo: чат + голос…", "Server Duo: chat + voice…")
                : L.t("Сервер: отправляю…", "Server: sending…"));
        final List<String[]> histCopy = new ArrayList<>(history);
        long t0 = System.currentTimeMillis();
        new Thread(() -> {
            try {
                ServerReply sr = httpChat(serverUrl, serverKey, model, effort, wantDuoAudio, histCopy, question);
                long ms = System.currentTimeMillis() - t0;
                String reply = cleanText(sr.text);
                runOnUiThread(() -> {
                    history.add(new String[]{"user", question});
                    history.add(new String[]{"assistant", reply});
                    while (history.size() > 12) history.remove(0);
                    append(L.t("Сервер: ", "Server: ") + reply + "\n\n");
                    setStatus(L.t("Готово (сервер" + (sr.audioB64 != null ? " Duo" : "") + ", " + (ms / 1000) + " с).",
                            "Done (server" + (sr.audioB64 != null ? " Duo" : "") + ", " + (ms / 1000) + "s)."));
                    setBusy(false);
                    if (sr.audioB64 != null && !sr.audioB64.isEmpty()) {
                        TtsClient.playBase64Audio(getApplicationContext(), sr.audioB64, sr.audioFormat, this::setStatus);
                    } else {
                        if (sr.audioError != null && !sr.audioError.isEmpty()) {
                            setStatus("Duo TTS: " + sr.audioError);
                        }
                        speakIfEnabled(reply);
                    }
                });
            } catch (Exception e) {
                String m = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                fail(L.t("[сервер] ", "[server] ") + m);
            }
        }, "duck-server").start();
    }

    void fail(String message) {
        String nice = formatError(message);
        runOnUiThread(() -> {
            append(L.t("[ошибка: ", "[error: ") + nice + "]\n\n");
            setStatus(L.t("Не вышло. Нажми ↻ чтобы повторить.", "Failed. Tap ↻ to retry."));
            setBusy(false);
        });
    }

    ServerReply httpChat(String serverUrl, String serverKey, String model, String effort, boolean wantAudio,
                         List<String[]> hist, String question) throws Exception {
        JSONObject body = new JSONObject();
        body.put("model", model);
        body.put("stream", false);
        if (wantAudio) {
            body.put("audio", true);
            String sv = Prefs.getServerTtsVoice();
            if (!sv.isEmpty()) body.put("audio_voice", sv);
        }
        boolean sentEffort = effort != null && !effort.isEmpty() && !"none".equalsIgnoreCase(effort);
        if (sentEffort) body.put("reasoning_effort", effort);
        JSONArray msgs = new JSONArray();
        JSONObject sys = new JSONObject();
        sys.put("role", "system");
        sys.put("content", SYSTEM_PROMPT);
        msgs.put(sys);
        for (String[] m : hist) {
            JSONObject o = new JSONObject();
            o.put("role", m[0]);
            o.put("content", m[1]);
            msgs.put(o);
        }
        JSONObject q = new JSONObject();
        q.put("role", "user");
        q.put("content", question);
        msgs.put(q);
        body.put("messages", msgs);

        try {
            return postServerJson(serverUrl, serverKey, body);
        } catch (IllegalStateException e) {
            if (e.getMessage() != null && e.getMessage().contains("HTTP 400") && (sentEffort || wantAudio)) {
                body.remove("reasoning_effort");
                body.remove("audio");
                return postServerJson(serverUrl, serverKey, body);
            }
            throw e;
        }
    }

    ServerReply postServerJson(String serverUrl, String serverKey, JSONObject body) throws Exception {
        Request.Builder rb = new Request.Builder()
                .url(serverUrl)
                .post(RequestBody.create(JSON_TYPE, body.toString()));
        if (serverKey != null && !serverKey.isEmpty()) {
            rb.header("authorization", "Bearer " + serverKey);
        }
        Response resp = DuckJS.CLIENT.newCall(rb.build()).execute();
        try {
            int code = resp.code();
            String raw = resp.body() != null ? resp.body().string() : "";
            if (code >= 400) {
                String msg = "HTTP " + code;
                try {
                    JSONObject j = new JSONObject(raw);
                    String detail = j.optJSONObject("error") != null
                        ? j.getJSONObject("error").optString("message", "")
                        : "";
                    if (!detail.isEmpty()) msg = "HTTP " + code + ": " + detail;
                } catch (Throwable ignore) {
                    if (!raw.isEmpty()) msg = "HTTP " + code + ": " + raw.substring(0, Math.min(180, raw.length()));
                }
                throw new IllegalStateException(msg);
            }
            JSONObject j = new JSONObject(raw);
            String txt = j.getJSONArray("choices").getJSONObject(0)
                .getJSONObject("message").optString("content", L.t("(пусто)", "(empty)"));
            String ab64 = j.optString("audio_b64", null);
            if (ab64 != null && ab64.isEmpty()) ab64 = null;
            String afmt = j.optString("audio_format", "wav");
            String aerr = j.optString("audio_error", null);
            return new ServerReply(txt, ab64, afmt, aerr);
        } finally {
            resp.close();
        }
    }
}
