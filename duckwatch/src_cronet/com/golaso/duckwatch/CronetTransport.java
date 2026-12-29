package com.golaso.duckwatch;

import android.content.Context;

import org.chromium.net.CronetEngine;
import org.chromium.net.CronetException;
import org.chromium.net.UploadDataProviders;
import org.chromium.net.UrlRequest;
import org.chromium.net.UrlResponseInfo;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Автономный сетевой стек Chromium 143 (cronet-embedded) без WebView-рендерера и без GMS.
 * Работает на любых часах Wear OS 3-6 и Android 8+, занимает ~5-15 МБ RAM вместо 25-60 МБ WebView.
 * Вызывается из DuckJS через reflection, поэтому стандартный slim-APK от Cronet не зависит.
 */
public final class CronetTransport {

    private static volatile CronetEngine sEngine;
    private static volatile boolean sInitFailed = false;
    private static volatile String sInitError = "";
    private static final ExecutorService sExec = Executors.newCachedThreadPool();

    private CronetTransport() { }

    public static boolean ensureReady(Context ctx) {
        if (sEngine != null) return true;
        if (sInitFailed || ctx == null) return false;
        synchronized (CronetTransport.class) {
            if (sEngine != null) return true;
            if (sInitFailed) return false;
            try {
                CronetEngine.Builder b = new CronetEngine.Builder(ctx.getApplicationContext());
                b.enableHttp2(true);
                b.enableQuic(true);
                b.enableBrotli(true);
                b.enableHttpCache(CronetEngine.Builder.HTTP_CACHE_IN_MEMORY, 2 * 1024 * 1024);
                sEngine = b.build();
                return true;
            } catch (Throwable t) {
                sInitFailed = true;
                sInitError = t.getClass().getSimpleName() + ": " + t.getMessage();
                return false;
            }
        }
    }

    public static String getInitError() {
        return sInitError;
    }

    /** Возвращает String[5]: { status, headersJson, body, err, proto }. */
    public static String[] fetchSync(Context ctx, String url, String method, String headersJson, String body, long timeoutMs) {
        if (!ensureReady(ctx)) {
            return new String[]{"0", "{}", "", "cronet unavailable: " + sInitError, ""};
        }
        final CountDownLatch latch = new CountDownLatch(1);
        final int[] status = {0};
        final String[] headersOut = {"{}"};
        final String[] errOut = {""};
        final String[] protoOut = {""};
        final ByteArrayOutputStream buf = new ByteArrayOutputStream();

        UrlRequest.Callback cb = new UrlRequest.Callback() {
            @Override
            public void onRedirectReceived(UrlRequest request, UrlResponseInfo info, String newLocationUrl) {
                request.followRedirect();
            }

            @Override
            public void onResponseStarted(UrlRequest request, UrlResponseInfo info) {
                status[0] = info.getHttpStatusCode();
                protoOut[0] = info.getNegotiatedProtocol() == null ? "" : info.getNegotiatedProtocol();
                try {
                    JSONObject hj = new JSONObject();
                    Map<String, List<String>> hdrs = info.getAllHeaders();
                    if (hdrs != null) {
                        for (Map.Entry<String, List<String>> e : hdrs.entrySet()) {
                            String k = e.getKey().toLowerCase(Locale.US);
                            List<String> vs = e.getValue();
                            if (vs == null || vs.isEmpty()) continue;
                            StringBuilder sb = new StringBuilder();
                            for (int i = 0; i < vs.size(); i++) {
                                if (i > 0) sb.append(", ");
                                sb.append(vs.get(i));
                            }
                            hj.put(k, sb.toString());
                        }
                    }
                    headersOut[0] = hj.toString();
                } catch (Throwable ignore) { }
                request.read(ByteBuffer.allocateDirect(32 * 1024));
            }

            @Override
            public void onReadCompleted(UrlRequest request, UrlResponseInfo info, ByteBuffer byteBuffer) {
                byteBuffer.flip();
                int len = byteBuffer.remaining();
                if (len > 0) {
                    byte[] tmp = new byte[len];
                    byteBuffer.get(tmp);
                    buf.write(tmp, 0, len);
                }
                byteBuffer.clear();
                request.read(byteBuffer);
            }

            @Override
            public void onSucceeded(UrlRequest request, UrlResponseInfo info) {
                latch.countDown();
            }

            @Override
            public void onFailed(UrlRequest request, UrlResponseInfo info, CronetException error) {
                errOut[0] = error != null && error.getMessage() != null ? error.getMessage() : "cronet failed";
                latch.countDown();
            }

            @Override
            public void onCanceled(UrlRequest request, UrlResponseInfo info) {
                if (errOut[0].isEmpty()) errOut[0] = "cronet canceled";
                latch.countDown();
            }
        };

        String m = (method == null || method.isEmpty()) ? "GET" : method.toUpperCase(Locale.US);
        UrlRequest.Builder rb = sEngine.newUrlRequestBuilder(url, cb, sExec);
        rb.setHttpMethod(m);
        boolean hasBody = body != null && !body.isEmpty() && !"GET".equals(m) && !"HEAD".equals(m);
        String contentType = null;
        try {
            JSONObject hs = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
            Iterator<String> it = hs.keys();
            while (it.hasNext()) {
                String k = it.next();
                String low = k.toLowerCase(Locale.US);
                if (low.equals("host") || low.equals("connection") || low.equals("content-length")
                        || low.equals("transfer-encoding") || low.equals("accept-encoding")) {
                    continue;
                }
                String v = hs.getString(k);
                if (low.equals("content-type")) {
                    contentType = v;
                    if (!hasBody) continue;
                }
                rb.addHeader(low, v);
            }
        } catch (Throwable ignore) { }
        if (hasBody) {
            if (contentType == null) rb.addHeader("content-type", "application/json");
            rb.setUploadDataProvider(UploadDataProviders.create(body.getBytes(StandardCharsets.UTF_8)), sExec);
        }

        UrlRequest req = rb.build();
        req.start();
        try {
            if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
                req.cancel();
                return new String[]{"0", "{}", "", "cronet timeout", ""};
            }
        } catch (InterruptedException e) {
            req.cancel();
            return new String[]{"0", "{}", "", "cronet interrupted", ""};
        }
        String bodyStr = new String(buf.toByteArray(), StandardCharsets.UTF_8);
        return new String[]{String.valueOf(status[0]), headersOut[0], bodyStr, errOut[0], protoOut[0]};
    }
}
