package com.golaso.duckwatch;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Enumeration;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Временный локальный HTTP-сервер для настройки DuckWatch с телефона/ПК.
 * Позволяет заполнить СРАЗУ НЕСКОЛЬКО TTS-провайдеров (без потери полей при переключении)
 * и отправить всё на часы одним сохранением.
 */
final class SetupServer {

    interface Listener {
        void onSaved(String summary);
        void onError(String message);
        void onStopped(String reason);
    }

    static final int TIMEOUT_SEC = 180;
    private static final int MAX_BODY = 24576;
    private static final int MAX_PIN_FAILS = 5;

    private final String pin;
    private final Listener listener;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicInteger pinFails = new AtomicInteger(0);
    private ServerSocket serverSocket;
    private ScheduledExecutorService timer;
    private String lanIp;
    private int port;

    SetupServer(Listener listener) {
        this.listener = listener;
        int n = 1000 + new SecureRandom().nextInt(9000);
        this.pin = String.valueOf(n);
    }

    String getPin() { return pin; }
    String getShortUrl() { return lanIp != null ? ("http://" + lanIp + ":" + port) : ""; }
    String getQrUrl() { return lanIp != null ? ("http://" + lanIp + ":" + port + "/?pin=" + pin) : ""; }

    void start() throws IOException {
        if (!running.compareAndSet(false, true)) return;
        lanIp = findLanIp();
        if (lanIp == null) {
            running.set(false);
            throw new IOException(L.t("Нет Wi-Fi / LAN IPv4 адреса", "No Wi-Fi / LAN IPv4 address found"));
        }
        ServerSocket ss = new ServerSocket();
        ss.setReuseAddress(true);
        try {
            ss.bind(new InetSocketAddress("0.0.0.0", 8765));
        } catch (IOException busy) {
            ss.bind(new InetSocketAddress("0.0.0.0", 0));
        }
        serverSocket = ss;
        port = ss.getLocalPort();

        timer = Executors.newSingleThreadScheduledExecutor();
        timer.schedule(() -> {
            if (running.get()) {
                stop();
                listener.onStopped(L.t("Время вышло (3 мин).", "Timed out (3 min)."));
            }
        }, TIMEOUT_SEC, TimeUnit.SECONDS);

        Thread accept = new Thread(this::acceptLoop, "duck-setup-http");
        accept.setDaemon(true);
        accept.start();
    }

    void stop() {
        if (!running.compareAndSet(true, false)) return;
        if (timer != null) {
            timer.shutdownNow();
            timer = null;
        }
        ServerSocket ss = serverSocket;
        serverSocket = null;
        if (ss != null) {
            try { ss.close(); } catch (IOException ignored) { }
        }
    }

    private void acceptLoop() {
        while (running.get()) {
            final Socket sock;
            try {
                sock = serverSocket.accept();
            } catch (IOException e) {
                break;
            }
            Thread worker = new Thread(() -> handleClient(sock), "duck-setup-req");
            worker.setDaemon(true);
            worker.start();
        }
    }

    private void handleClient(Socket sock) {
        try {
            sock.setSoTimeout(5000);
            InputStream in = sock.getInputStream();
            OutputStream out = sock.getOutputStream();

            String reqLine = readAsciiLine(in, 4096);
            if (reqLine == null || reqLine.isEmpty()) return;
            String[] parts = reqLine.split(" ");
            if (parts.length < 2) {
                sendResp(out, 400, "text/plain; charset=utf-8", "Bad request");
                return;
            }
            String method = parts[0].toUpperCase(Locale.US);
            String target = parts[1];
            String path = target;
            String query = "";
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                query = target.substring(q + 1);
            }

            int contentLen = 0;
            String line;
            int headerCount = 0;
            while ((line = readAsciiLine(in, 4096)) != null && !line.isEmpty()) {
                if (++headerCount > 64) break;
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String k = line.substring(0, colon).trim().toLowerCase(Locale.US);
                    String v = line.substring(colon + 1).trim();
                    if ("content-length".equals(k)) {
                        try { contentLen = Integer.parseInt(v); } catch (NumberFormatException ignored) { }
                    }
                }
            }

            if ("GET".equals(method) && "/".equals(path)) {
                String qPin = extractQueryParam(query, "pin");
                sendResp(out, 200, "text/html; charset=utf-8", buildHtml(qPin));
                return;
            }

            if ("POST".equals(method) && "/save".equals(path)) {
                if (contentLen <= 0 || contentLen > MAX_BODY) {
                    sendJson(out, 400, "{\"ok\":false,\"error\":\"Invalid body size\"}");
                    return;
                }
                byte[] buf = new byte[contentLen];
                int read = 0;
                while (read < contentLen) {
                    int n = in.read(buf, read, contentLen - read);
                    if (n < 0) break;
                    read += n;
                }
                String body = new String(buf, 0, read, StandardCharsets.UTF_8);
                JSONObject j = new JSONObject(body);
                String gotPin = j.optString("pin", "").trim();
                boolean pinOk = MessageDigest.isEqual(
                    gotPin.getBytes(StandardCharsets.UTF_8),
                    pin.getBytes(StandardCharsets.UTF_8)
                );
                if (!pinOk) {
                    int fails = pinFails.incrementAndGet();
                    if (fails >= MAX_PIN_FAILS) {
                        sendJson(out, 403, "{\"ok\":false,\"error\":\"Too many wrong PIN attempts — server stopped\"}");
                        stop();
                        listener.onStopped(L.t("Слишком много неверных PIN — остановлено.", "Too many wrong PINs — stopped."));
                    } else {
                        sendJson(out, 403, "{\"ok\":false,\"error\":\"Wrong PIN (" + fails + "/" + MAX_PIN_FAILS + ")\"}");
                    }
                    return;
                }

                // Server settings
                String sUrl = j.optString("server_url", "").trim();
                String sKey = j.optString("server_key", "").trim();
                boolean clearSKey = j.optBoolean("clear_server_key", false);
                String sModel = j.optString("server_model", "").trim();
                String finalSKey = clearSKey ? "" : (sKey.isEmpty() ? Prefs.getServerKey() : sKey);
                Prefs.saveServer(sUrl, finalSKey, sModel);

                // Active provider
                String prov = j.optString("tts_provider", Prefs.TTS_SYSTEM).trim();
                if (!Prefs.TTS_SYSTEM.equals(prov) && !Prefs.TTS_SERVER_DUO.equals(prov)
                        && !Prefs.TTS_ELEVENLABS.equals(prov) && !Prefs.TTS_FISHAUDIO.equals(prov)
                        && !Prefs.TTS_CUSTOM.equals(prov)) {
                    prov = Prefs.TTS_SYSTEM;
                }

                // Per-provider TTS credentials (all saved at once!)
                String srvVoice = j.optString("server_tts_voice", Prefs.getServerTtsVoice()).trim();

                String elKeyIn = j.optString("el_api_key", "").trim();
                boolean clrEl = j.optBoolean("clear_el_key", false);
                String finalElKey = clrEl ? "" : (elKeyIn.isEmpty() ? Prefs.getElKey() : elKeyIn);
                String elVoice = j.optString("el_voice_id", Prefs.getElVoiceId()).trim();
                String elModel = j.optString("el_model", Prefs.getElModel()).trim();

                String fishKeyIn = j.optString("fish_api_key", "").trim();
                boolean clrFish = j.optBoolean("clear_fish_key", false);
                String finalFishKey = clrFish ? "" : (fishKeyIn.isEmpty() ? Prefs.getFishKey() : fishKeyIn);
                String fishRef = j.optString("fish_ref_id", Prefs.getFishRefId()).trim();

                String custUrl = j.optString("custom_tts_url", Prefs.getCustomTtsUrl()).trim();
                String custKeyIn = j.optString("custom_tts_key", "").trim();
                boolean clrCust = j.optBoolean("clear_custom_key", false);
                String finalCustKey = clrCust ? "" : (custKeyIn.isEmpty() ? Prefs.getCustomTtsKey() : custKeyIn);
                String custVoice = j.optString("custom_tts_voice", Prefs.getCustomTtsVoice()).trim();
                String custModel = j.optString("custom_tts_model", Prefs.getCustomTtsModel()).trim();

                float pitch = (float) j.optDouble("tts_pitch", Prefs.getTtsPitch());
                float rate = (float) j.optDouble("tts_rate", Prefs.getTtsRate());

                Prefs.saveAllTts(
                    prov, pitch, rate, Prefs.getTtsVoiceName(),
                    srvVoice,
                    finalElKey, elVoice, elModel,
                    finalFishKey, fishRef,
                    custUrl, finalCustKey, custVoice, custModel
                );

                boolean allowHttp = Prefs.isInsecureHttp(sUrl) || Prefs.isInsecureHttp(custUrl);
                Prefs.setInsecureHttpConfirmed(allowHttp);

                int readyCount = 0;
                if (!Prefs.getServerUrl().isEmpty()) readyCount++;
                if (!Prefs.getElKey().isEmpty()) readyCount++;
                if (!Prefs.getFishKey().isEmpty()) readyCount++;
                if (!Prefs.getCustomTtsUrl().isEmpty()) readyCount++;

                sendJson(out, 200, "{\"ok\":true}");
                final String summary = L.t("Сохранено! Активен: ", "Saved! Active: ")
                    + Prefs.getTtsProviderLabel(prov)
                    + (readyCount > 0 ? L.t(" · готово профилей: " + readyCount, " · profiles ready: " + readyCount) : "");
                Executors.newSingleThreadScheduledExecutor().schedule(() -> {
                    stop();
                    listener.onSaved(summary);
                }, 350, TimeUnit.MILLISECONDS);
                return;
            }

            if ("GET".equals(method) && "/favicon.ico".equals(path)) {
                sendResp(out, 204, "text/plain", "");
                return;
            }

            sendResp(out, 404, "text/plain; charset=utf-8", "Not found");
        } catch (Exception e) {
            try {
                sendJson(sock.getOutputStream(), 500, "{\"ok\":false,\"error\":\"Server error\"}");
            } catch (Exception ignored) { }
        } finally {
            try { sock.close(); } catch (IOException ignored) { }
        }
    }

    private static String readAsciiLine(InputStream in, int maxLen) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') {
                bos.write(b);
                if (bos.size() > maxLen) throw new IOException("Line too long");
            }
        }
        if (b == -1 && bos.size() == 0) return null;
        return bos.toString("US-ASCII");
    }

    private static String extractQueryParam(String query, String key) {
        if (query == null || query.isEmpty()) return "";
        String prefix = key + "=";
        for (String pair : query.split("&")) {
            if (pair.startsWith(prefix)) {
                return pair.substring(prefix.length()).replaceAll("[^0-9A-Za-z]", "");
            }
        }
        return "";
    }

    private static void sendJson(OutputStream out, int code, String json) throws IOException {
        sendResp(out, code, "application/json; charset=utf-8", json);
    }

    private static void sendResp(OutputStream out, int code, String ct, String body) throws IOException {
        byte[] data = body.getBytes(StandardCharsets.UTF_8);
        String reason = code == 200 ? "OK" : code == 204 ? "No Content" : code == 403 ? "Forbidden" : code == 404 ? "Not Found" : "Error";
        String hdr = "HTTP/1.1 " + code + " " + reason + "\r\n"
            + "Content-Type: " + ct + "\r\n"
            + "Content-Length: " + data.length + "\r\n"
            + "Cache-Control: no-store\r\n"
            + "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.write(data);
        out.flush();
    }

    private static String escHtml(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    private static String sel(String cur, String val) {
        return cur.equals(val) ? " selected" : "";
    }

    private String buildHtml(String prefillPin) {
        boolean ru = L.ru();
        String sUrl = escHtml(Prefs.getServerUrl());
        String sMod = escHtml(Prefs.getServerModel());
        boolean hasSKey = !Prefs.getServerKey().isEmpty();

        String prov = Prefs.getTtsProvider();
        String srvVoice = escHtml(Prefs.getServerTtsVoice());

        boolean hasElKey = !Prefs.getElKey().isEmpty();
        String elVoice = escHtml(Prefs.getElVoiceId());
        String elMod = escHtml(Prefs.getElModel());

        boolean hasFishKey = !Prefs.getFishKey().isEmpty();
        String fishRef = escHtml(Prefs.getFishRefId());

        String custUrl = escHtml(Prefs.getCustomTtsUrl());
        boolean hasCustKey = !Prefs.getCustomTtsKey().isEmpty();
        String custVoice = escHtml(Prefs.getCustomTtsVoice());
        String custMod = escHtml(Prefs.getCustomTtsModel());

        String pitch = String.format(Locale.US, "%.2f", Prefs.getTtsPitch());
        String rate = String.format(Locale.US, "%.2f", Prefs.getTtsRate());
        String pinVal = escHtml(prefillPin);

        String kKeep = ru ? "Оставь пустым, чтобы сохранить текущий" : "Leave blank to keep current";
        String kNone = ru ? "Не задан (вставь API-ключ)" : "Not set (paste API key)";

        return "<!DOCTYPE html><html lang=\"" + (ru ? "ru" : "en") + "\"><head>"
            + "<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
            + "<title>DuckWatch Setup</title><style>"
            + "*{box-sizing:border-box}body{margin:0;padding:18px 14px 36px;background:#111018;color:#f1eefa;"
            + "font-family:system-ui,-apple-system,sans-serif;display:flex;justify-content:center}"
            + ".card{width:100%;max-width:460px;background:#1a1826;border:1px solid #2d2940;border-radius:24px;padding:20px}"
            + "h1{margin:0 0 4px;font-size:20px;color:#d5c2ff}"
            + ".sub{margin:0 0 14px;font-size:13px;color:#a7a1ba;line-height:1.4}"
            + "h2{margin:16px 0 6px;font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#b9d0ff}"
            + ".tip{margin:6px 0 10px;padding:8px 11px;border-radius:12px;background:#231f36;border:1px solid #3c3460;color:#d5c2ff;font-size:12px;line-height:1.4}"
            + ".tabs{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 10px}"
            + ".tab{padding:7px 11px;border-radius:999px;border:1px solid #35304a;background:#111018;color:#cfc9df;font-size:12px;cursor:pointer}"
            + ".tab.act{background:#4f3d8a;border-color:#d5c2ff;color:#fff;font-weight:600}"
            + ".tab .dot{color:#86efac;margin-left:4px}"
            + ".panel{display:none;padding:10px 12px;border-radius:14px;background:#151320;border:1px solid #28243a}"
            + ".panel.act{display:block}"
            + "label{display:block;font-size:12px;color:#a7a1ba;margin:9px 0 4px}"
            + "input,select{width:100%;padding:10px 12px;border-radius:12px;border:1px solid #35304a;"
            + "background:#111018;color:#f1eefa;font-size:14px;outline:none}"
            + "input:focus,select:focus{border-color:#d5c2ff}"
            + ".row{display:flex;gap:10px}.row>div{flex:1}"
            + ".chk{display:flex;align-items:center;gap:6px;font-size:12px;color:#a7a1ba;margin-top:4px}"
            + ".chk input{width:auto}"
            + ".warn{display:none;margin-top:6px;padding:8px 10px;border-radius:12px;background:#3a1d22;color:#ff8a80;font-size:12px}"
            + "button.submit{width:100%;margin-top:18px;padding:13px;border:none;border-radius:999px;background:#d5c2ff;"
            + "color:#241650;font-size:15px;font-weight:700;cursor:pointer}"
            + "button.submit:disabled{opacity:.6}"
            + ".msg{margin-top:12px;font-size:13px;text-align:center;min-height:18px}"
            + ".ok{color:#86efac}.err{color:#ff8a80}"
            + ".pin-box{background:#272438;border:1px solid #4f3d8a;font-size:18px;letter-spacing:.25em;text-align:center;font-weight:700}"
            + "</style></head><body><div class=\"card\">"
            + "<h1>🦆 DuckWatch Setup</h1>"
            + "<p class=\"sub\">" + (ru ? "Заполни настройки и отправь на часы по локальному Wi-Fi. После сохранения сервер на часах выключится."
                                         : "Fill settings and send directly to your watch over local Wi-Fi. The watch server stops after saving.") + "</p>"
            + "<form id=\"f\">"
            + "<label>PIN (" + (ru ? "4 цифры с экрана часов" : "4 digits on watch screen") + ")</label>"
            + "<input class=\"pin-box\" id=\"pin\" inputmode=\"numeric\" maxlength=\"4\" pattern=\"[0-9]{4}\" required value=\"" + pinVal + "\">"

            + "<h2>" + (ru ? "Сервер (OpenAI-compatible)" : "Server (OpenAI-compatible)") + "</h2>"
            + "<label>Server URL</label>"
            + "<input id=\"sUrl\" placeholder=\"https://host/v1/chat/completions\" value=\"" + sUrl + "\">"
            + "<div id=\"hw\" class=\"warn\">⚠ " + (ru ? "Незащищённый HTTP: трафик и ключ видны в сети." : "Insecure HTTP: traffic and key are visible on the network.") + "</div>"
            + "<label>API Key</label>"
            + "<input id=\"sKey\" type=\"password\" placeholder=\"" + (hasSKey ? kKeep : kNone) + "\">"
            + (hasSKey ? "<label class=\"chk\"><input type=\"checkbox\" id=\"clrSKey\"> " + (ru ? "Очистить сохранённый API Key" : "Clear saved API Key") + "</label>" : "")
            + "<label>" + (ru ? "Модель сервера (опционально)" : "Server model (optional)") + "</label>"
            + "<input id=\"sMod\" placeholder=\"gpt-5.4-mini\" value=\"" + sMod + "\">"

            + "<h2>" + (ru ? "Озвучка (TTS)" : "Voice (TTS)") + "</h2>"
            + "<div class=\"tip\">💡 " + (ru ? "Можно заполнить сразу несколько TTS-провайдеров — поля не сбрасываются при переключении вкладок, и все они отправятся на устройство за раз!"
                                             : "You can add several TTS providers — switching tabs keeps all fields, and all of them will be sent to your device at once.") + "</div>"
            + "<label>" + (ru ? "Активный провайдер по умолчанию" : "Active provider") + "</label>"
            + "<select id=\"prov\">"
            + "<option value=\"system\"" + sel(prov, "system") + ">" + (ru ? "Системный TTS" : "System TTS") + "</option>"
            + "<option value=\"server_duo\"" + sel(prov, "server_duo") + ">" + (ru ? "Сервер / Duo (Kokoro / Piper)" : "Server / Duo (Kokoro / Piper)") + "</option>"
            + "<option value=\"elevenlabs\"" + sel(prov, "elevenlabs") + ">ElevenLabs</option>"
            + "<option value=\"fishaudio\"" + sel(prov, "fishaudio") + ">Fish Audio</option>"
            + "<option value=\"custom\"" + sel(prov, "custom") + ">Piper / Custom URL</option>"
            + "</select>"

            + "<div class=\"tabs\" id=\"tabs\">"
            + "<button type=\"button\" class=\"tab\" data-t=\"system\">System</button>"
            + "<button type=\"button\" class=\"tab\" data-t=\"server_duo\">Duo<span class=\"dot\" id=\"d_duo\"></span></button>"
            + "<button type=\"button\" class=\"tab\" data-t=\"elevenlabs\">ElevenLabs<span class=\"dot\" id=\"d_el\"></span></button>"
            + "<button type=\"button\" class=\"tab\" data-t=\"fishaudio\">Fish Audio<span class=\"dot\" id=\"d_fish\"></span></button>"
            + "<button type=\"button\" class=\"tab\" data-t=\"custom\">Piper/Custom<span class=\"dot\" id=\"d_cust\"></span></button>"
            + "</div>"

            // Panel: System
            + "<div class=\"panel\" id=\"p_system\">"
            + "<div class=\"row\"><div><label>Pitch (0.6–1.6)</label><input id=\"pitch\" type=\"number\" step=\"0.05\" min=\"0.6\" max=\"1.6\" value=\"" + pitch + "\"></div>"
            + "<div><label>Rate (0.7–1.4)</label><input id=\"rate\" type=\"number\" step=\"0.05\" min=\"0.7\" max=\"1.4\" value=\"" + rate + "\"></div></div>"
            + "</div>"

            // Panel: Server Duo
            + "<div class=\"panel\" id=\"p_server_duo\">"
            + "<label>" + (ru ? "Голос сервера (опц., пусто = Auto)" : "Server voice (opt., blank = Auto)") + "</label>"
            + "<input id=\"srvVoice\" placeholder=\"af_heart / af_bella / bf_emma / ru_RU-irina-medium\" value=\"" + srvVoice + "\">"
            + "<div class=\"sub\" style=\"margin:6px 0 0\">" + (ru ? "Если на VPS есть /v1/audio/voices, список голосов подтянется на часы автоматически (долгий тап по 🔊)."
                                                                    : "If your VPS exposes /v1/audio/voices, voices auto-sync to your watch (long-press 🔊).") + "</div>"
            + "</div>"

            // Panel: ElevenLabs
            + "<div class=\"panel\" id=\"p_elevenlabs\">"
            + "<label>ElevenLabs API Key</label>"
            + "<input id=\"elKey\" type=\"password\" placeholder=\"" + (hasElKey ? kKeep : kNone) + "\">"
            + (hasElKey ? "<label class=\"chk\"><input type=\"checkbox\" id=\"clrEl\"> " + (ru ? "Очистить ключ ElevenLabs" : "Clear ElevenLabs key") + "</label>" : "")
            + "<label>ElevenLabs Voice ID (" + (ru ? "опц., можно выбрать на часах" : "opt., pickable on watch") + ")</label>"
            + "<input id=\"elVoice\" value=\"" + elVoice + "\">"
            + "<label>Model ID</label>"
            + "<input id=\"elMod\" placeholder=\"eleven_flash_v2_5\" value=\"" + elMod + "\">"
            + "</div>"

            // Panel: Fish Audio
            + "<div class=\"panel\" id=\"p_fishaudio\">"
            + "<label>Fish Audio API Key</label>"
            + "<input id=\"fishKey\" type=\"password\" placeholder=\"" + (hasFishKey ? kKeep : kNone) + "\">"
            + (hasFishKey ? "<label class=\"chk\"><input type=\"checkbox\" id=\"clrFish\"> " + (ru ? "Очистить ключ Fish Audio" : "Clear Fish Audio key") + "</label>" : "")
            + "<label>Reference ID (" + (ru ? "опционально" : "optional") + ")</label>"
            + "<input id=\"fishRef\" value=\"" + fishRef + "\">"
            + "</div>"

            // Panel: Piper / Custom URL
            + "<div class=\"panel\" id=\"p_custom\">"
            + "<label>Piper / Custom TTS URL</label>"
            + "<input id=\"custUrl\" placeholder=\"https://host/v1/audio/speech\" value=\"" + custUrl + "\">"
            + "<label>API Key (" + (ru ? "опционально" : "optional") + ")</label>"
            + "<input id=\"custKey\" type=\"password\" placeholder=\"" + (hasCustKey ? kKeep : kNone) + "\">"
            + (hasCustKey ? "<label class=\"chk\"><input type=\"checkbox\" id=\"clrCust\"> " + (ru ? "Очистить ключ Custom TTS" : "Clear Custom TTS key") + "</label>" : "")
            + "<div class=\"row\"><div><label>Voice (" + (ru ? "опц." : "opt.") + ")</label><input id=\"custVoice\" value=\"" + custVoice + "\"></div>"
            + "<div><label>Model (" + (ru ? "опц." : "opt.") + ")</label><input id=\"custMod\" placeholder=\"tts-1\" value=\"" + custMod + "\"></div></div>"
            + "</div>"

            + "<button class=\"submit\" id=\"btn\" type=\"submit\">" + (ru ? "Сохранить всё на часы" : "Send all to watch") + "</button>"
            + "<div id=\"msg\" class=\"msg\"></div>"
            + "</form></div><script>"
            + "const $=id=>document.getElementById(id);"
            + "const HAS={el:" + hasElKey + ",fish:" + hasFishKey + ",cust:" + hasCustKey + "};"
            + "let tab='" + prov + "';"
            + "function showTab(t){tab=t;document.querySelectorAll('.tab').forEach(b=>b.classList.toggle('act',b.dataset.t===t));"
            + "document.querySelectorAll('.panel').forEach(p=>p.classList.remove('act'));"
            + "const el=$('p_'+t);if(el)el.classList.add('act');}"
            + "function dots(){$('d_duo').textContent=$('sUrl').value.trim()?'✓':'';"
            + "$('d_el').textContent=($('elKey').value.trim()||(HAS.el&&!($('clrEl')&&$('clrEl').checked)))?'✓':'';"
            + "$('d_fish').textContent=($('fishKey').value.trim()||(HAS.fish&&!($('clrFish')&&$('clrFish').checked)))?'✓':'';"
            + "$('d_cust').textContent=$('custUrl').value.trim()?'✓':'';"
            + "const su=$('sUrl').value.trim().toLowerCase(),cu=$('custUrl').value.trim().toLowerCase();"
            + "$('hw').style.display=(su.startsWith('http://')||cu.startsWith('http://'))?'block':'none';}"
            + "document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>showTab(b.dataset.t));"
            + "$('prov').onchange=()=>showTab($('prov').value);"
            + "['sUrl','elKey','fishKey','custUrl'].forEach(id=>$(id).oninput=dots);"
            + "['clrEl','clrFish'].forEach(id=>{if($(id))$(id).onchange=dots;});"
            + "showTab(tab);dots();"
            + "$('f').onsubmit=async e=>{e.preventDefault();$('btn').disabled=true;$('msg').className='msg';$('msg').textContent='...';"
            + "const body={pin:$('pin').value.trim(),"
            + "server_url:$('sUrl').value.trim(),server_key:$('sKey').value.trim(),"
            + "clear_server_key:$('clrSKey')?$('clrSKey').checked:false,server_model:$('sMod').value.trim(),"
            + "tts_provider:$('prov').value,server_tts_voice:$('srvVoice').value.trim(),"
            + "el_api_key:$('elKey').value.trim(),clear_el_key:$('clrEl')?$('clrEl').checked:false,"
            + "el_voice_id:$('elVoice').value.trim(),el_model:$('elMod').value.trim(),"
            + "fish_api_key:$('fishKey').value.trim(),clear_fish_key:$('clrFish')?$('clrFish').checked:false,"
            + "fish_ref_id:$('fishRef').value.trim(),"
            + "custom_tts_url:$('custUrl').value.trim(),custom_tts_key:$('custKey').value.trim(),"
            + "clear_custom_key:$('clrCust')?$('clrCust').checked:false,"
            + "custom_tts_voice:$('custVoice').value.trim(),custom_tts_model:$('custMod').value.trim(),"
            + "tts_pitch:parseFloat($('pitch').value)||1,tts_rate:parseFloat($('rate').value)||1};"
            + "try{const r=await fetch('/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});"
            + "const j=await r.json();if(j.ok){$('msg').className='msg ok';$('msg').textContent='"
            + (ru ? "✓ Все настройки отправлены на часы! Можно закрыть вкладку." : "✓ All settings sent to watch! You can close this tab.")
            + "';}else{$('msg').className='msg err';$('msg').textContent=j.error||'Error';$('btn').disabled=false;}}"
            + "catch(err){$('msg').className='msg err';$('msg').textContent='Connection error';$('btn').disabled=false;}};"
            + "</script></body></html>";
    }

    private static String findLanIp() {
        try {
            String fallback = null;
            Enumeration<NetworkInterface> ifs = NetworkInterface.getNetworkInterfaces();
            if (ifs == null) return null;
            while (ifs.hasMoreElements()) {
                NetworkInterface ni = ifs.nextElement();
                if (!ni.isUp() || ni.isLoopback() || ni.isVirtual()) continue;
                String name = ni.getName() == null ? "" : ni.getName().toLowerCase(Locale.US);
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress a = addrs.nextElement();
                    if (!(a instanceof Inet4Address) || a.isLoopbackAddress() || a.isLinkLocalAddress()) continue;
                    String ip = a.getHostAddress();
                    if (name.startsWith("wlan") || name.startsWith("eth") || name.startsWith("ap")) {
                        return ip;
                    }
                    if (fallback == null) fallback = ip;
                }
            }
            return fallback;
        } catch (Exception e) {
            return null;
        }
    }
}
