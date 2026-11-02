package com.lucio.bishoptv;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.Dns;

/**
 * GET nativo para listas M3U e API Xtream. Substitui o CapacitorHttp porque
 * precisa do mesmo DNS com fallback ({@link FallbackDns}) que o player usa.
 *
 * A resposta é gravada direto num arquivo em cache e o WebView a lê pelo
 * servidor local do Capacitor (convertFileSrc). Ela nunca passa inteira pela
 * memória Java nem pela ponte JS: listas chegam a dezenas de MB e o heap de um
 * Firestick tem 128–256 MB — com o corpo numa String o app morria ao carregar.
 */
@CapacitorPlugin(name = "NativeHttp")
public class NativeHttpPlugin extends Plugin {

    private static final String DEFAULT_UA = "VLC/3.0.20 LibVLC/3.0.20";
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private File dir;

    @Override
    public void load() {
        dir = new File(getContext().getCacheDir(), "http");
        // Sobras de uma sessão que fechou no meio de um download.
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) f.delete();
        dir.mkdirs();
    }

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("URL vazia");
            return;
        }
        String userAgent = call.getString("userAgent", DEFAULT_UA);
        Object t = call.getData().opt("timeoutMs");
        long timeoutMs = t instanceof Number ? ((Number) t).longValue() : 30000L;
        boolean epg = call.getBoolean("epg", false);

        pool.execute(() -> {
            // Timeout por leitura, não da chamada inteira: listas grandes demoram a baixar.
            OkHttpClient base = Net.client();
            OkHttpClient.Builder clientBuilder = base.newBuilder()
                .readTimeout(timeoutMs, TimeUnit.MILLISECONDS);
            if (epg) {
                clientBuilder
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .dns(hostname -> {
                        List<InetAddress> addresses = base.dns().lookup(hostname);
                        if (addresses.isEmpty()) throw new UnknownHostException(hostname);
                        for (InetAddress address : addresses) {
                            if (!isPublicAddress(address)) {
                                throw new UnknownHostException("EPG URL resolves to a private or reserved address");
                            }
                        }
                        return addresses;
                    });
            }
            OkHttpClient client = clientBuilder.build();
            Request request;
            try {
                request = new Request.Builder()
                    .url(url.trim())
                    .header("User-Agent", userAgent)
                    .header("Accept", "*/*")
                    .build();
            } catch (IllegalArgumentException e) {
                call.reject("Failed to parse URL: " + url);
                return;
            }
            if (epg && (!"http".equals(request.url().scheme()) && !"https".equals(request.url().scheme()) ||
                isLocalHostname(request.url().host()))) {
                call.reject("O endereço do guia deve usar HTTP/HTTPS e não pode apontar para uma rede local.");
                return;
            }
            File out = new File(dir, UUID.randomUUID().toString());
            try (Response res = client.newCall(request).execute()) {
                JSObject ret = new JSObject();
                ret.put("status", res.code());
                ret.put("url", res.request().url().toString());
                ResponseBody body = res.body();
                if (res.isSuccessful() && body != null) {
                    try (InputStream in = body.byteStream(); OutputStream os = new FileOutputStream(out)) {
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) != -1) os.write(buf, 0, n);
                    }
                    ret.put("path", out.getAbsolutePath());
                    ret.put("size", out.length());
                }
                call.resolve(ret);
            } catch (Exception e) {
                // Não só IOException: um erro de execução nesta thread do pool
                // não teria quem o capturasse e derrubaria o app inteiro.
                out.delete();
                call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
            }
        });
    }

    private static boolean isLocalHostname(String host) {
        String value = host.toLowerCase(java.util.Locale.ROOT);
        for (String suffix : new String[] { ".localhost", ".local", ".internal", ".test", ".invalid", ".example", ".home.arpa" }) {
            if (value.endsWith(suffix)) return true;
        }
        return value.equals("localhost") || value.equals("local") || value.equals("internal");
    }

    private static boolean isPublicAddress(InetAddress address) {
        if (address.isAnyLocalAddress() || address.isLoopbackAddress() || address.isLinkLocalAddress() ||
            address.isSiteLocalAddress() || address.isMulticastAddress()) return false;
        byte[] bytes = address.getAddress();
        if (bytes.length == 4) return isPublicIPv4(bytes, 0);

        boolean mapped = true;
        for (int i = 0; i < 10; i++) mapped &= bytes[i] == 0;
        mapped &= (bytes[10] & 0xff) == 0xff && (bytes[11] & 0xff) == 0xff;
        if (mapped) return isPublicIPv4(bytes, 12);

        int first = bytes[0] & 0xff;
        int second = bytes[1] & 0xff;
        if (first < 0x20 || first > 0x3f ||
            (first == 0x20 && second == 0x01 &&
                ((bytes[2] & 0xff) == 0x0d && (bytes[3] & 0xff) == 0xb8 ||
                 bytes[2] == 0 && bytes[3] == 2)) ||
            (first == 0x20 && second == 0x02)) return false;
        return true;
    }

    private static boolean isPublicIPv4(byte[] bytes, int offset) {
        int a = bytes[offset] & 0xff;
        int b = bytes[offset + 1] & 0xff;
        int c = bytes[offset + 2] & 0xff;
        return !(a == 0 || a == 10 || a == 127 || a >= 224 ||
            (a == 100 && b >= 64 && b <= 127) ||
            (a == 169 && b == 254) ||
            (a == 172 && b >= 16 && b <= 31) ||
            (a == 192 && b == 0) ||
            (a == 192 && b == 88 && c == 99) ||
            (a == 192 && b == 168) ||
            (a == 198 && (b == 18 || b == 19)) ||
            (a == 198 && b == 51 && c == 100) ||
            (a == 203 && b == 0 && c == 113));
    }

    /** Apaga um arquivo criado por {@link #download} depois que o JS o leu. */
    @PluginMethod
    public void discard(PluginCall call) {
        String path = call.getString("path");
        if (path != null) {
            File f = new File(path);
            if (dir.equals(f.getParentFile())) f.delete();
        }
        call.resolve();
    }
}
