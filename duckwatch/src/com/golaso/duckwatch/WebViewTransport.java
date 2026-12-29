package com.golaso.duckwatch;

import android.app.Activity;
import android.os.Build;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Ленивый скрытый системный WebView на origin https://duck.ai/ (реальный Chromium TLS/JA3/HTTP/2).
 * Поднимается только при первом нажатии MIC: LOCAL (0 МБ RAM в режиме MIC: SERVER).
 * +4 КБ к APK; при отсутствии WebView (часы Wear OS без WebView) безопасно откатывается на OkHttp.
 */
final class WebViewTransport {

    static final class Resp {
        final int status;
        final String headersJson;
        final String body;
        final String err;
        final String origin;

        Resp(int status, String headersJson, String body, String err, String origin) {
            this.status = status;
            this.headersJson = headersJson == null ? "{}" : headersJson;
            this.body = body == null ? "" : body;
            this.err = err;
            this.origin = origin == null ? "" : origin;
        }
    }

    private static final class Pending {
        final CountDownLatch latch = new CountDownLatch(1);
        volatile Resp resp;
    }

    private static volatile Activity sActivity;
    private static volatile WebView sWebView;
    private static volatile boolean sInitAttempted = false;
    private static volatile boolean sInitFailed = false;
    private static volatile boolean sPageLoaded = false;
    private static volatile String sRealUa = "";
    private static volatile String sInitError = "";
    private static volatile CountDownLatch sReadyLatch = new CountDownLatch(1);
    private static final AtomicInteger sSeq = new AtomicInteger(0);
    private static final ConcurrentHashMap<Integer, Pending> sPending = new ConcurrentHashMap<>();

    private WebViewTransport() { }

    static void bindActivity(Activity activity) {
        sActivity = activity;
    }

    /** Ленивая инициализация (вызывать только из фонового потока при первом MIC: LOCAL). */
    static boolean ensureReady() {
        final Activity activity = sActivity;
        if (activity == null || sInitFailed) return false;
        if (sPageLoaded && sWebView != null) return true;
        synchronized (WebViewTransport.class) {
            if (sInitFailed) return false;
            if (!sInitAttempted) {
                sInitAttempted = true;
                sReadyLatch = new CountDownLatch(1);
                activity.runOnUiThread(() -> {
                    if (sWebView != null || sInitFailed) {
                        sReadyLatch.countDown();
                        return;
                    }
                    try {
                        WebView wv = new WebView(activity);
                        WebSettings ws = wv.getSettings();
                        ws.setJavaScriptEnabled(true);
                        ws.setDomStorageEnabled(true);
                        ws.setDatabaseEnabled(false);
                        ws.setAllowFileAccess(false);
                        ws.setAllowContentAccess(false);
                        ws.setCacheMode(WebSettings.LOAD_DEFAULT);
                        if (Build.VERSION.SDK_INT >= 21) {
                            ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
                        }
                        String ua = ws.getUserAgentString();
                        sRealUa = ua == null ? "" : ua;

                        CookieManager cm = CookieManager.getInstance();
                        cm.setAcceptCookie(true);
                        if (Build.VERSION.SDK_INT >= 21) {
                            cm.setAcceptThirdPartyCookies(wv, true);
                        }
                        cm.setCookie("https://duck.ai", "dcm=3; path=/; domain=duck.ai");
                        if (Build.VERSION.SDK_INT >= 21) cm.flush();

                        wv.addJavascriptInterface(new Bridge(), "__dwBridge");
                        wv.setWebViewClient(new WebViewClient() {
                            @Override
                            public void onPageFinished(WebView view, String url) {
                                if (url != null && url.startsWith("https://duck.ai")) {
                                    sPageLoaded = true;
                                    sReadyLatch.countDown();
                                }
                            }
                        });
                        wv.setAlpha(0f);
                        wv.setVisibility(View.INVISIBLE);
                        wv.setFocusable(false);
                        wv.setClickable(false);
                        activity.addContentView(wv, new ViewGroup.LayoutParams(1, 1));
                        sWebView = wv;
                        // Пустая оболочка на origin https://duck.ai/ (без React-бандла!).
                        wv.loadDataWithBaseURL(
                                "https://duck.ai/",
                                "<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>",
                                "text/html",
                                "utf-8",
                                "https://duck.ai/"
                        );
                    } catch (Throwable t) {
                        sInitFailed = true;
                        sInitError = t.getClass().getSimpleName() + ": " + t.getMessage();
                        sReadyLatch.countDown();
                    }
                });
            }
        }
        try {
            sReadyLatch.await(8, TimeUnit.SECONDS);
        } catch (InterruptedException ignore) { }
        return !sInitFailed && sPageLoaded && sWebView != null;
    }

    static void detach(Activity activity) {
        if (sActivity != activity && activity != null) return;
        for (Pending p : sPending.values()) {
            p.resp = new Resp(0, "{}", "", "webview detached", "");
            p.latch.countDown();
        }
        sPending.clear();
        final WebView wv = sWebView;
        sWebView = null;
        sPageLoaded = false;
        sInitAttempted = false;
        sInitFailed = false;
        sActivity = null;
        sReadyLatch = new CountDownLatch(1);
        if (wv != null && activity != null) {
            activity.runOnUiThread(() -> {
                try {
                    ViewGroup vg = (ViewGroup) wv.getParent();
                    if (vg != null) vg.removeView(wv);
                    wv.stopLoading();
                    wv.removeJavascriptInterface("__dwBridge");
                    wv.destroy();
                } catch (Throwable ignore) { }
            });
        }
    }

    static String getUserAgent() {
        return sRealUa == null ? "" : sRealUa;
    }

    static String getInitError() {
        return sInitError;
    }

    private static String filterFetchHeaders(String headersJson) {
        JSONObject out = new JSONObject();
        try {
            JSONObject in = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
            Iterator<String> it = in.keys();
            while (it.hasNext()) {
                String k = it.next();
                String low = k.toLowerCase(Locale.US);
                if (low.equals("accept")
                        || low.equals("accept-language")
                        || low.equals("content-type")
                        || low.equals("cache-control")
                        || low.startsWith("x-")) {
                    out.put(low, in.getString(k));
                }
            }
        } catch (Throwable ignore) { }
        return out.toString();
    }

    static Resp fetchSync(String url, String method, String headersJson, String body, long timeoutMs) {
        if (!ensureReady()) {
            return new Resp(0, "{}", "", "webview unavailable: " + sInitError, "");
        }
        final Activity a = sActivity;
        final WebView wv = sWebView;
        if (a == null || wv == null) {
            return new Resp(0, "{}", "", "webview missing", "");
        }

        final int id = sSeq.incrementAndGet();
        final Pending p = new Pending();
        sPending.put(id, p);

        final String urlB64 = b64(url);
        final String methodB64 = b64(method == null || method.isEmpty() ? "GET" : method.toUpperCase(Locale.US));
        final String hdrB64 = b64(filterFetchHeaders(headersJson));
        final String bodyB64 = b64(body == null ? "" : body);

        final String js =
                "(function(){" +
                "var dec=function(s){if(!s)return '';var bin=atob(s);var u=new Uint8Array(bin.length);" +
                "for(var i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);" +
                "return new TextDecoder('utf-8').decode(u);};" +
                "var url=dec('" + urlB64 + "');" +
                "var method=dec('" + methodB64 + "');" +
                "var hdr=JSON.parse(dec('" + hdrB64 + "')||'{}');" +
                "var bodyStr=dec('" + bodyB64 + "');" +
                "var opts={method:method,headers:hdr,credentials:'include',cache:'no-store'};" +
                "if(method!=='GET'&&method!=='HEAD'&&bodyStr.length>0)opts.body=bodyStr;" +
                "var ctrl=typeof AbortController==='function'?new AbortController():null;" +
                "if(ctrl){opts.signal=ctrl.signal;setTimeout(function(){try{ctrl.abort();}catch(e){}}," + Math.max(10000L, timeoutMs) + ");}" +
                "var orig=String(window.location&&window.location.origin||'');" +
                "fetch(url,opts).then(function(r){" +
                "var ho={};r.headers.forEach(function(v,k){ho[String(k).toLowerCase()]=String(v);});" +
                "return r.text().then(function(t){" +
                "__dwBridge.onResult(" + id + ",r.status,JSON.stringify(ho),t,'',orig);" +
                "});" +
                "}).catch(function(e){" +
                "__dwBridge.onResult(" + id + ",0,'{}','',String(e&&e.message||e),orig);" +
                "});" +
                "})();";

        a.runOnUiThread(() -> {
            try {
                wv.evaluateJavascript(js, null);
            } catch (Throwable t) {
                Pending rem = sPending.remove(id);
                if (rem != null) {
                    rem.resp = new Resp(0, "{}", "", "eval failed: " + t.getMessage(), "");
                    rem.latch.countDown();
                }
            }
        });

        try {
            if (!p.latch.await(timeoutMs + 5000L, TimeUnit.MILLISECONDS)) {
                sPending.remove(id);
                return new Resp(0, "{}", "", "webview fetch timeout", "");
            }
        } catch (InterruptedException e) {
            sPending.remove(id);
            return new Resp(0, "{}", "", "webview fetch interrupted", "");
        }
        return p.resp != null ? p.resp : new Resp(0, "{}", "", "webview empty resp", "");
    }

    private static String b64(String s) {
        return Base64.encodeToString(s.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
    }

    private static final class Bridge {
        @JavascriptInterface
        public void onResult(int id, int status, String headersJson, String body, String err, String origin) {
            Pending p = sPending.remove(id);
            if (p == null) return;
            String e = (err == null || err.isEmpty()) ? null : err;
            p.resp = new Resp(status, headersJson, body, e, origin);
            p.latch.countDown();
        }
    }
}
