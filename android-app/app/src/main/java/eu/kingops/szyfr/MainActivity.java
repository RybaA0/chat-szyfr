package eu.kingops.szyfr;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.CalendarContract;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Size;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

public class MainActivity extends Activity {
    private WebView web;
    private ValueCallback<Uri[]> filePathCallback;
    private Uri pendingCamUri; // cel zdjęcia z aparatu (wybór plików z opcją aparatu)
    private PermissionRequest pendingWebPerm; // żądanie mikrofonu z WebView czekające na zgodę systemową
    private static final int FILE_REQ = 1001;
    private static final int MIC_REQ = 1002;
    private static final int GALLERY_REQ = 1003;
    private static final int NATIVE_MIC_REQ = 1004;
    private CallEngine callEngine;              // natywny silnik rozmów WebRTC
    private String[] pendingNativeStart;        // parametry start() czekające na zgodę mikrofonu
    private static final String START = "https://chat.kingops.eu/app";
    private static final String HOST = "chat.kingops.eu";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        web.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);      // wymagane przez IndexedDB (klucze E2EE!)
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " SzyfrApp/1.0");

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true);

        web.addJavascriptInterface(new DownloadBridge(), "AndroidDownload");
        web.addJavascriptInterface(new GalleryBridge(), "AndroidGallery");
        web.addJavascriptInterface(new CalendarBridge(), "AndroidCalendar");
        web.addJavascriptInterface(new AudioBridge(), "AndroidAudio");
        web.addJavascriptInterface(new NativeCallBridge(), "AndroidCall");

        // Natywny silnik rozmów; zdarzenia (SDP/ICE/stan) wraca do strony przez evaluateJavascript.
        callEngine = new CallEngine(this, js -> runOnUiThread(() -> { if (web != null) web.evaluateJavascript(js, null); }));

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                String host = u.getHost();
                if (host != null && host.equals(HOST)) return false; // zostań w apce
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = cb;
                pendingCamUri = null;
                // Czy strona prosi o zdjęcie? Jeśli tak — dołóż aparat do wyboru (działa też na tablecie).
                boolean wantsImage = false;
                try {
                    String[] types = params.getAcceptTypes();
                    if (types != null) for (String t : types) if (t != null && t.contains("image")) wantsImage = true;
                } catch (Exception ignored) {}
                Intent capture = null;
                if (wantsImage) {
                    try {
                        ContentValues cv = new ContentValues();
                        cv.put(MediaStore.Images.Media.DISPLAY_NAME, "szyfr_" + System.currentTimeMillis() + ".jpg");
                        cv.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                        pendingCamUri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cv);
                        if (pendingCamUri != null) {
                            capture = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                            capture.putExtra(MediaStore.EXTRA_OUTPUT, pendingCamUri);
                        }
                    } catch (Exception e) { capture = null; pendingCamUri = null; }
                }
                try {
                    // Strona wymusza aparat (capture) → od razu aparat.
                    if (params.isCaptureEnabled() && capture != null) {
                        startActivityForResult(capture, FILE_REQ);
                        return true;
                    }
                    Intent content = params.createIntent();
                    content.addCategory(Intent.CATEGORY_OPENABLE);
                    Intent chooser = Intent.createChooser(content, "Wybierz lub zrób zdjęcie");
                    if (capture != null) chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{ capture });
                    startActivityForResult(chooser, FILE_REQ);
                } catch (Exception e) {
                    filePathCallback = null;
                    pendingCamUri = null;
                    return false;
                }
                return true;
            }
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    boolean wantsMic = false;
                    for (String r : request.getResources()) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsMic = true;
                    }
                    if (!wantsMic) { request.deny(); return; } // mikrofon do głosówek; reszty nie przyznajemy
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(new String[]{ PermissionRequest.RESOURCE_AUDIO_CAPTURE });
                    } else {
                        pendingWebPerm = request;
                        requestPermissions(new String[]{ Manifest.permission.RECORD_AUDIO }, MIC_REQ);
                    }
                });
            }
        });

        if (savedInstanceState != null) web.restoreState(savedInstanceState);
        else web.loadUrl(START);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_REQ) {
            if (filePathCallback == null) return;
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK) {
                if (data != null && data.getDataString() != null) {
                    results = new Uri[]{ Uri.parse(data.getDataString()) };
                } else if (data != null && data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    results = new Uri[n];
                    for (int i = 0; i < n; i++) results[i] = data.getClipData().getItemAt(i).getUri();
                } else if (pendingCamUri != null) {
                    results = new Uri[]{ pendingCamUri }; // zdjęcie z aparatu
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
            pendingCamUri = null;
        } else {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == MIC_REQ) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (pendingWebPerm != null) {
                if (granted) pendingWebPerm.grant(new String[]{ PermissionRequest.RESOURCE_AUDIO_CAPTURE });
                else pendingWebPerm.deny();
                pendingWebPerm = null;
            }
        } else if (requestCode == NATIVE_MIC_REQ) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted && pendingNativeStart != null && callEngine != null) {
                callEngine.start(pendingNativeStart[0], pendingNativeStart[1]);
            }
            pendingNativeStart = null;
        } else if (requestCode == GALLERY_REQ) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            web.evaluateJavascript("window.__szyfrGalleryPerm && window.__szyfrGalleryPerm(" + granted + ")", null);
        } else {
            super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    protected void onPause() {
        super.onPause();
        // Zapisz cookie (sesję) na dysk — bez tego WebView gubi je po ubiciu procesu apki.
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onStop() {
        super.onStop();
        CookieManager.getInstance().flush();
    }

    // Podgląd ostatnich zdjęć z galerii w panelu załączników (jak WhatsApp) — bez wchodzenia w aplikację galerii.
    class GalleryBridge {
        private String permName() { return Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_IMAGES : Manifest.permission.READ_EXTERNAL_STORAGE; }
        @JavascriptInterface
        public boolean available() { return checkSelfPermission(permName()) == PackageManager.PERMISSION_GRANTED; }
        @JavascriptInterface
        public void request() { runOnUiThread(() -> requestPermissions(new String[]{ permName() }, GALLERY_REQ)); }
        @JavascriptInterface
        public void recent(final int limit) {
            new Thread(() -> {
                final String json = buildRecentJson(limit > 0 && limit <= 60 ? limit : 24);
                runOnUiThread(() -> web.evaluateJavascript("window.__szyfrGallery && window.__szyfrGallery(" + json + ")", null));
            }).start();
        }
        @JavascriptInterface
        public String pick(String id) {
            try {
                Uri uri = Uri.withAppendedPath(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id);
                return readScaledDataUrl(uri, 1600);
            } catch (Exception e) { return ""; }
        }
    }

    private String buildRecentJson(int limit) {
        StringBuilder sb = new StringBuilder("[");
        Cursor c = null;
        try {
            String[] proj = { MediaStore.Images.Media._ID };
            c = getContentResolver().query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, proj, null, null, MediaStore.Images.Media.DATE_ADDED + " DESC");
            if (c == null) return "[]";
            int idCol = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID);
            int n = 0; boolean first = true;
            while (c.moveToNext() && n < limit) {
                long id = c.getLong(idCol);
                String thumb = thumbDataUrl(id);
                if (thumb == null) continue;
                if (!first) sb.append(",");
                first = false;
                sb.append("{\"id\":\"").append(id).append("\",\"thumb\":\"").append(thumb).append("\"}");
                n++;
            }
        } catch (Exception ignored) {
        } finally { if (c != null) c.close(); }
        sb.append("]");
        return sb.toString();
    }

    private String thumbDataUrl(long id) {
        try {
            Bitmap bmp;
            if (Build.VERSION.SDK_INT >= 29) {
                Uri uri = Uri.withAppendedPath(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, String.valueOf(id));
                bmp = getContentResolver().loadThumbnail(uri, new Size(160, 160), null);
            } else {
                bmp = MediaStore.Images.Thumbnails.getThumbnail(getContentResolver(), id, MediaStore.Images.Thumbnails.MINI_KIND, null);
            }
            if (bmp == null) return null;
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            bmp.compress(Bitmap.CompressFormat.JPEG, 70, bos);
            bmp.recycle();
            return "data:image/jpeg;base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
        } catch (Exception e) { return null; }
    }

    private String readScaledDataUrl(Uri uri, int maxDim) throws Exception {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        InputStream in = getContentResolver().openInputStream(uri);
        BitmapFactory.decodeStream(in, null, bounds);
        if (in != null) in.close();
        int big = Math.max(bounds.outWidth, bounds.outHeight);
        int sample = 1;
        while (big / sample > maxDim) sample *= 2;
        BitmapFactory.Options opt = new BitmapFactory.Options();
        opt.inSampleSize = sample;
        InputStream in2 = getContentResolver().openInputStream(uri);
        Bitmap bmp = BitmapFactory.decodeStream(in2, null, opt);
        if (in2 != null) in2.close();
        if (bmp == null) return "";
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        bmp.compress(Bitmap.CompressFormat.JPEG, 85, bos);
        bmp.recycle();
        return "data:image/jpeg;base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
    }

    // Dodawanie do kalendarza TELEFONU (domyślna aplikacja kalendarza, nie Google web).
    class CalendarBridge {
        @JavascriptInterface
        public void add(String title, String desc, double start, double end) {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_INSERT)
                            .setData(CalendarContract.Events.CONTENT_URI)
                            .putExtra(CalendarContract.Events.TITLE, title == null ? "" : title)
                            .putExtra(CalendarContract.Events.DESCRIPTION, desc == null ? "" : desc)
                            .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, (long) start)
                            .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, (long) end);
                    startActivity(i);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Brak aplikacji kalendarza", Toast.LENGTH_SHORT).show();
                }
            });
        }
    }

    // Natywny silnik rozmów (WebRTC). JS steruje sygnalizacją, media robi natywny WebRTC.
    class NativeCallBridge {
        @JavascriptInterface public boolean available() { return true; }
        @JavascriptInterface public boolean canScreen() { return false; } // ekran dojdzie w E2
        @JavascriptInterface public void start(final String selfId, final String iceJson) {
            runOnUiThread(() -> {
                CallService.start(MainActivity.this, false);
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    callEngine.start(selfId, iceJson);
                } else {
                    pendingNativeStart = new String[]{ selfId, iceJson };
                    requestPermissions(new String[]{ Manifest.permission.RECORD_AUDIO }, NATIVE_MIC_REQ);
                }
            });
        }
        @JavascriptInterface public void onPeers(String json) { callEngine.onPeers(json); }
        @JavascriptInterface public void onPeerJoin(String id) { callEngine.onPeerJoin(id); }
        @JavascriptInterface public void onPeerLeave(String id) { callEngine.onPeerLeave(id); }
        @JavascriptInterface public void onSignal(String from, String data) { callEngine.onSignal(from, data); }
        @JavascriptInterface public void setMic(boolean on) { callEngine.setMic(on); }
        @JavascriptInterface public void startScreen() {} // E2
        @JavascriptInterface public void stopScreen() {}  // E2
        @JavascriptInterface public void leave() {
            callEngine.leave();
            runOnUiThread(() -> CallService.stop(MainActivity.this));
        }
    }

    // Routing dźwięku rozmowy: głośnik (speakerphone) lub słuchawka (earpiece).
    class AudioBridge {
        @JavascriptInterface
        public void setSpeaker(final boolean on) {
            runOnUiThread(() -> {
                try {
                    AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
                    am.setMode(AudioManager.MODE_IN_COMMUNICATION);
                    am.setSpeakerphoneOn(on); // true = głośnik, false = słuchawka przy uchu
                } catch (Exception ignored) {}
            });
        }
        @JavascriptInterface
        public void reset() {
            runOnUiThread(() -> {
                try {
                    AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
                    am.setSpeakerphoneOn(false);
                    am.setMode(AudioManager.MODE_NORMAL); // po rozmowie — zwykły tryb
                } catch (Exception ignored) {}
            });
        }
    }

    class DownloadBridge {
        @JavascriptInterface
        public void save(String base64, String filename, String mime) {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                if (mime == null || mime.isEmpty()) mime = "application/octet-stream";
                if (filename == null || filename.isEmpty()) filename = "plik";
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues cv = new ContentValues();
                    cv.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                    cv.put(MediaStore.Downloads.MIME_TYPE, mime);
                    cv.put(MediaStore.Downloads.IS_PENDING, 1);
                    ContentResolver r = getContentResolver();
                    Uri uri = r.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                    OutputStream os = r.openOutputStream(uri);
                    os.write(bytes); os.close();
                    cv.clear(); cv.put(MediaStore.Downloads.IS_PENDING, 0);
                    r.update(uri, cv, null, null);
                    toast("Zapisano w Pobranych: " + filename);
                } else {
                    File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    File f = new File(dir, filename);
                    FileOutputStream fos = new FileOutputStream(f);
                    fos.write(bytes); fos.close();
                    toast("Zapisano: " + f.getAbsolutePath());
                }
            } catch (Exception e) {
                toast("Blad zapisu pliku");
            }
        }
        private void toast(final String msg) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show());
        }
    }
}
