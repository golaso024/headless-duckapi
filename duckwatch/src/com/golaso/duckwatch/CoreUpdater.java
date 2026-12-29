package com.golaso.duckwatch;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Locale;

import okhttp3.Request;
import okhttp3.Response;

/**
 * Опциональный OTA-апдейтер только для core/duckai.js (выключен по умолчанию).
 * Загружает duckai.js + duckai.js.sig из релиза GitHub duckai-core, проверяет
 * SHA-256 и цифровую подпись SHA256withRSA публичным ключом самого APK,
 * делает smoke-test загрузки в QuickJS и атомарно подменяет файл.
 */
final class CoreUpdater {

    static final String RELEASE_BASE =
            "https://github.com/golaso024/headless-duckapi/releases/download/duckai-core/";
    static final String META_URL = RELEASE_BASE + "core-meta.json";
    static final String CORE_URL = RELEASE_BASE + "duckai.js";
    static final String SIG_URL = RELEASE_BASE + "duckai.js.sig";

    static final long CHECK_INTERVAL_MS = 24L * 60L * 60L * 1000L;
    private static final int MIN_CORE_BYTES = 1024;
    private static final int MAX_CORE_BYTES = 262_144;
    private static final int MAX_SIG_BYTES = 1024;
    private static final int MAX_META_BYTES = 16_384;

    private static final String CORE_FILE = "duckai.js";
    private static final String CORE_TMP = "duckai.js.tmp";
    private static final String KEY_OTA_SHA = "core_ota_sha256";
    private static final String KEY_OTA_VER = "core_ota_version";
    private static final String KEY_OTA_APK_VER = "core_ota_apk_vc";

    private CoreUpdater() { }

    static final class ActiveCore {
        final byte[] bytes;
        final boolean fromOta;

        ActiveCore(byte[] bytes, boolean fromOta) {
            this.bytes = bytes;
            this.fromOta = fromOta;
        }
    }

    static final class UpdateInfo {
        final String version;
        final String sha256;
        final int size;
        final String updatedAt;

        UpdateInfo(String version, String sha256, int size, String updatedAt) {
            this.version = version;
            this.sha256 = sha256;
            this.size = size;
            this.updatedAt = updatedAt;
        }

        String shortSha() {
            return sha256 != null && sha256.length() >= 8 ? sha256.substring(0, 8) : String.valueOf(sha256);
        }
    }

    interface CheckCallback {
        void onUpdateAvailable(UpdateInfo info);
        void onUpToDate(String activeSha8, boolean isOta);
        void onError(String message);
    }

    interface InstallCallback {
        void onInstalled(UpdateInfo info);
        void onError(String message);
    }

    static int getApkVersionCode(Context ctx) {
        if (ctx == null) return 0;
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= 28) {
                return (int) pi.getLongVersionCode();
            }
            return pi.versionCode;
        } catch (Throwable ignore) {
            return 0;
        }
    }

    private static File coreFile(Context ctx) {
        return new File(ctx.getFilesDir(), CORE_FILE);
    }

    static boolean hasValidOverride(Context ctx) {
        if (ctx == null) return false;
        File f = coreFile(ctx);
        if (!f.exists() || !f.isFile()) return false;
        long len = f.length();
        if (len < MIN_CORE_BYTES || len > MAX_CORE_BYTES) return false;
        SharedPreferences sp = Prefs.get(ctx);
        if (sp == null) return false;
        int savedVc = sp.getInt(KEY_OTA_APK_VER, 0);
        int curVc = getApkVersionCode(ctx);
        if (savedVc < curVc) return false;
        return true;
    }

    static ActiveCore loadActiveCore(Context ctx) throws Exception {
        if (hasValidOverride(ctx)) {
            try {
                byte[] ota = readFileBytes(coreFile(ctx), MAX_CORE_BYTES);
                if (ota.length >= MIN_CORE_BYTES) {
                    return new ActiveCore(ota, true);
                }
            } catch (Throwable ignore) {
                rollbackToBundled(ctx);
            }
        }
        return new ActiveCore(readAssetBytes(ctx, "duckai.js"), false);
    }

    static String getActiveStatusLabel(Context ctx) {
        boolean ota = hasValidOverride(ctx);
        SharedPreferences sp = Prefs.get(ctx);
        String sha = "";
        String ver = "";
        if (ota && sp != null) {
            sha = sp.getString(KEY_OTA_SHA, "");
            ver = sp.getString(KEY_OTA_VER, "");
        }
        if (sha.isEmpty() && ctx != null) {
            try {
                ActiveCore ac = loadActiveCore(ctx);
                sha = sha256Hex(ac.bytes);
            } catch (Throwable ignore) { }
        }
        String sha8 = sha.length() >= 8 ? sha.substring(0, 8) : (sha.isEmpty() ? "?" : sha);
        if (ota) {
            return "OTA" + (ver.isEmpty() ? "" : " " + ver) + " · " + sha8;
        }
        return L.t("Встроенное · ", "Bundled · ") + sha8;
    }

    static void rollbackToBundled(Context ctx) {
        if (ctx != null) {
            try {
                File f = coreFile(ctx);
                if (f.exists()) f.delete();
            } catch (Throwable ignore) { }
            try {
                File tmp = new File(ctx.getFilesDir(), CORE_TMP);
                if (tmp.exists()) tmp.delete();
            } catch (Throwable ignore) { }
            SharedPreferences sp = Prefs.get(ctx);
            if (sp != null) {
                sp.edit()
                  .remove(KEY_OTA_SHA)
                  .remove(KEY_OTA_VER)
                  .remove(KEY_OTA_APK_VER)
                  .apply();
            }
        }
        DuckJS.cachedCoreBytes = null;
    }

    static boolean shouldAutoCheck(Context ctx) {
        if (ctx == null || !Prefs.isCoreAutoUpdateEnabled()) return false;
        long last = Prefs.getCoreLastCheckMs();
        return (System.currentTimeMillis() - last) >= CHECK_INTERVAL_MS;
    }

    static void checkAsync(final Context ctx, final boolean manual, final CheckCallback cb) {
        if (ctx == null || cb == null) return;
        final Context appCtx = ctx.getApplicationContext();
        new Thread(null, () -> {
            try {
                byte[] metaRaw = httpGetBytes(META_URL, MAX_META_BYTES);
                JSONObject meta = new JSONObject(new String(metaRaw, "UTF-8"));
                String remoteSha = meta.optString("sha256", "").trim().toLowerCase(Locale.US);
                String version = meta.optString("version", "").trim();
                int size = meta.optInt("size", 0);
                int minApk = meta.optInt("apk_min_version", 0);
                String updatedAt = meta.optString("updated_at", "").trim();

                if (remoteSha.length() != 64 || !remoteSha.matches("[0-9a-f]{64}")) {
                    throw new IllegalStateException(L.t("Некорректный core-meta.json.", "Invalid core-meta.json."));
                }
                int curVc = getApkVersionCode(appCtx);
                if (minApk > 0 && curVc < minApk) {
                    throw new IllegalStateException(L.t(
                            "Новое ядро требует обновлённый APK (v" + minApk + "+).",
                            "New core requires a newer APK (v" + minApk + "+)."));
                }
                Prefs.setCoreLastCheckMs(System.currentTimeMillis());

                ActiveCore active = loadActiveCore(appCtx);
                String activeSha = sha256Hex(active.bytes);
                if (remoteSha.equalsIgnoreCase(activeSha)) {
                    String s8 = activeSha.length() >= 8 ? activeSha.substring(0, 8) : activeSha;
                    cb.onUpToDate(s8, active.fromOta);
                    return;
                }
                cb.onUpdateAvailable(new UpdateInfo(version, remoteSha, size, updatedAt));
            } catch (Throwable e) {
                if (manual) {
                    String m = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                    cb.onError(m);
                }
            }
        }, "duck-core-check").start();
    }

    static void downloadAndInstallAsync(final Context ctx, final UpdateInfo info, final InstallCallback cb) {
        if (ctx == null || info == null || cb == null) return;
        final Context appCtx = ctx.getApplicationContext();
        new Thread(null, () -> {
            File tmp = new File(appCtx.getFilesDir(), CORE_TMP);
            try {
                byte[] jsBytes = httpGetBytes(CORE_URL, MAX_CORE_BYTES);
                if (jsBytes.length < MIN_CORE_BYTES) {
                    throw new IllegalStateException(L.t("Файл ядра слишком мал.", "Core file too small."));
                }
                String gotSha = sha256Hex(jsBytes);
                if (!gotSha.equalsIgnoreCase(info.sha256)) {
                    throw new IllegalStateException(L.t("SHA-256 не совпал — отмена.", "SHA-256 mismatch — aborted."));
                }

                byte[] sigBytes = httpGetBytes(SIG_URL, MAX_SIG_BYTES);
                if (sigBytes.length < 64) {
                    throw new IllegalStateException(L.t("Пустая или битая подпись ядра.", "Empty or invalid core signature."));
                }
                if (!verifyWithApkCert(appCtx, jsBytes, sigBytes)) {
                    throw new IllegalStateException(L.t(
                            "Подпись duckai.js не совпала с сертификатом APK!",
                            "duckai.js signature does not match this APK certificate!"));
                }

                // Smoke-test inside QuickJS before touching active core file.
                DuckJS.ensureLib();
                DuckJS probe = new DuckJS();
                long h = DuckJS.nativeCreate();
                String lr;
                synchronized (DuckJS.class) {
                    lr = probe.nativeLoadModule(h, jsBytes);
                }
                if (!"OK".equals(lr)) {
                    throw new IllegalStateException(L.t(
                            "Тест загрузки в QuickJS не прошёл: " + lr,
                            "QuickJS smoke-test failed: " + lr));
                }

                try (FileOutputStream fos = new FileOutputStream(tmp)) {
                    fos.write(jsBytes);
                    fos.flush();
                }
                File dst = coreFile(appCtx);
                if (dst.exists()) dst.delete();
                if (!tmp.renameTo(dst)) {
                    try (FileOutputStream fos = new FileOutputStream(dst)) {
                        fos.write(jsBytes);
                        fos.flush();
                    }
                    tmp.delete();
                }

                SharedPreferences sp = Prefs.get(appCtx);
                if (sp != null) {
                    sp.edit()
                      .putString(KEY_OTA_SHA, gotSha)
                      .putString(KEY_OTA_VER, info.version == null ? "" : info.version)
                      .putInt(KEY_OTA_APK_VER, getApkVersionCode(appCtx))
                      .apply();
                }
                DuckJS.cachedCoreBytes = jsBytes;
                cb.onInstalled(new UpdateInfo(info.version, gotSha, jsBytes.length, info.updatedAt));
            } catch (Throwable e) {
                try { if (tmp.exists()) tmp.delete(); } catch (Throwable ignore) { }
                String m = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                cb.onError(m);
            }
        }, "duck-core-install", 8 * 1024 * 1024).start();
    }

    private static boolean verifyWithApkCert(Context ctx, byte[] data, byte[] sigBytes) {
        try {
            PackageManager pm = ctx.getPackageManager();
            Signature[] sigs;
            if (Build.VERSION.SDK_INT >= 28) {
                PackageInfo pi = pm.getPackageInfo(ctx.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
                sigs = (pi.signingInfo != null) ? pi.signingInfo.getApkContentsSigners() : null;
            } else {
                PackageInfo pi = pm.getPackageInfo(ctx.getPackageName(), PackageManager.GET_SIGNATURES);
                sigs = pi.signatures;
            }
            if (sigs == null || sigs.length == 0) return false;
            CertificateFactory cf = CertificateFactory.getInstance("X.509");
            for (Signature s : sigs) {
                if (s == null) continue;
                X509Certificate cert = (X509Certificate) cf.generateCertificate(
                        new ByteArrayInputStream(s.toByteArray()));
                PublicKey pub = cert.getPublicKey();
                java.security.Signature verifier = java.security.Signature.getInstance("SHA256withRSA");
                verifier.initVerify(pub);
                verifier.update(data);
                if (verifier.verify(sigBytes)) return true;
            }
        } catch (Throwable ignore) { }
        return false;
    }

    private static byte[] httpGetBytes(String url, int maxBytes) throws Exception {
        if (url == null || !url.startsWith("https://")) {
            throw new IllegalStateException("HTTPS required");
        }
        Request req = new Request.Builder()
                .url(url)
                .get()
                .header("accept", "*/*")
                .header("cache-control", "no-cache")
                .build();
        Response resp = DuckJS.CLIENT.newCall(req).execute();
        try {
            int code = resp.code();
            if (code < 200 || code >= 300) {
                throw new IllegalStateException("HTTP " + code);
            }
            if (resp.body() == null) {
                throw new IllegalStateException("empty body");
            }
            InputStream in = resp.body().byteStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int total = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > maxBytes) {
                    throw new IllegalStateException("response exceeds " + maxBytes + " bytes");
                }
                bo.write(buf, 0, n);
            }
            return bo.toByteArray();
        } finally {
            resp.close();
        }
    }

    private static byte[] readFileBytes(File f, int maxBytes) throws Exception {
        try (InputStream in = new FileInputStream(f);
             ByteArrayOutputStream bo = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int total = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > maxBytes) throw new IllegalStateException("file too large");
                bo.write(buf, 0, n);
            }
            return bo.toByteArray();
        }
    }

    private static byte[] readAssetBytes(Context ctx, String name) throws Exception {
        try (InputStream in = ctx.getAssets().open(name);
             ByteArrayOutputStream bo = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            return bo.toByteArray();
        }
    }

    static String sha256Hex(byte[] data) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(data);
            char[] hex = "0123456789abcdef".toCharArray();
            char[] out = new char[d.length * 2];
            for (int i = 0; i < d.length; i++) {
                int v = d[i] & 0xFF;
                out[i * 2] = hex[v >>> 4];
                out[i * 2 + 1] = hex[v & 0x0F];
            }
            return new String(out);
        } catch (Throwable e) {
            return "";
        }
    }
}
