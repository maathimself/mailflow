package sh.mailflow.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.webkit.MimeTypeMap;
import android.widget.Toast;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;
import org.json.JSONObject;

// Saving a file the page hands over (#857). Android's WebView ignores download links, so the page
// fetches the file itself (with the WebView's cookies, trust and client certificate) and sends the
// bytes here in base64 pieces over the MailFlowAndroid message bridge, which only the configured
// host's main frame can reach: begin, chunk..., finish (or cancel).
//
// Android 10 and newer: the pieces go straight into a pending entry in the shared Downloads
// collection, which needs no permission and shows up only once finished. Android 9 and older
// would need the storage permission for that, so the pieces go to a cache file and the system
// "save as" screen asks where to put it.
//
// For printing (#890), begin carries print: true and the pieces always go to a cache file, which
// print (in place of finish) hands to the system print dialog; see MailFlowPrint.
//
// All calls arrive on the main thread (the web message listener's thread).
final class MailFlowDownloads {
    private static final String TAG = "MailFlowDownloads";
    static final long MAX_BYTES = 1024L * 1024L * 1024L;
    private static final int MAX_OPEN = 4;
    private static final long STALE_CACHE_MS = 60L * 60L * 1000L;
    private static final String CACHE_DIR = "downloads";
    private static final String CHANNEL_DOWNLOADS = "mailflow_downloads";
    private static final Pattern MIME_PATTERN = Pattern.compile("^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*$");
    private static final Pattern UNSAFE_NAME_CHARS = Pattern.compile("[\\\\/:*?\"<>|\\x00-\\x1f\\x7f]");
    private static final int MAX_NAME_LENGTH = 150;

    private static final class Download {
        final String id;
        final String name;
        final String mime;
        final long expected;
        final boolean forPrint;
        long written = 0;
        OutputStream out;
        Uri pending;
        File cacheFile;

        Download(String id, String name, String mime, long expected, boolean forPrint) {
            this.id = id;
            this.name = name;
            this.mime = mime;
            this.expected = expected;
            this.forPrint = forPrint;
        }
    }

    private static final Map<String, Download> open = new LinkedHashMap<>();
    // Android 9 and older: the finished file waiting for the "save as" screen to answer.
    private static Download awaitingLocation = null;

    private MailFlowDownloads() {}

    static JSObject begin(Context context, JSONObject args) {
        if (args == null) return failure("Missing download details");
        long size = args.optLong("size", -1);
        if (size < 0 || size > MAX_BYTES) return failure("The file is too large to save");

        String name = safeName(args.optString("name", ""));
        boolean forPrint = args.optBoolean("print", false);
        // A print goes by the type the page found in the bytes, not by the name's extension.
        String mime = forPrint ? printType(args.optString("type", "")) : mimeFor(name, args.optString("type", ""));
        if (forPrint && !MailFlowPrint.isPrintable(mime)) return failure("Only PDF files and images can be printed");
        Download download = new Download(UUID.randomUUID().toString(), name, mime, size, forPrint);

        while (open.size() >= MAX_OPEN) {
            Iterator<Download> oldest = open.values().iterator();
            Download dropped = oldest.next();
            oldest.remove();
            discard(context, dropped);
        }

        try {
            if (!forPrint && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                ContentResolver resolver = context.getContentResolver();
                download.pending = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (download.pending == null) return failure("Downloads is not available");
                download.out = resolver.openOutputStream(download.pending, "w");
            } else {
                File dir = cacheDir(context);
                download.cacheFile = new File(dir, download.id);
                download.out = new FileOutputStream(download.cacheFile);
            }
            if (download.out == null) throw new IOException("No output stream");
        } catch (Exception error) {
            Log.w(TAG, "Could not start a download", error);
            discard(context, download);
            return failure("Could not start the download");
        }

        open.put(download.id, download);
        JSObject result = new JSObject();
        result.put("id", download.id);
        return result;
    }

    static JSObject chunk(Context context, JSONObject args) {
        Download download = args == null ? null : open.get(args.optString("id", ""));
        if (download == null) return failure("Unknown download");
        try {
            byte[] bytes = Base64.decode(args.optString("data", ""), Base64.DEFAULT);
            if (download.written + bytes.length > download.expected) {
                throw new IOException("More bytes than announced");
            }
            download.out.write(bytes);
            download.written += bytes.length;
        } catch (Exception error) {
            Log.w(TAG, "Could not write a download", error);
            open.remove(download.id);
            discard(context, download);
            return failure("Could not write the download");
        }
        JSObject result = new JSObject();
        result.put("ok", true);
        return result;
    }

    static JSObject finish(Context context, JSONObject args) {
        Download download = args == null ? null : open.remove(args.optString("id", ""));
        if (download == null) return failure("Unknown download");
        if (download.forPrint) {
            discard(context, download);
            return failure("A print download is printed, not saved");
        }
        try {
            download.out.close();
            download.out = null;
            if (download.written != download.expected) throw new IOException("Fewer bytes than announced");

            if (download.pending != null) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.IS_PENDING, 0);
                context.getContentResolver().update(download.pending, values, null, null);
                // Downloads renames a file whose name is taken ("report (1).pdf").
                String savedName = displayName(context, download.pending, download.name);
                notifySaved(context, download.pending, savedName, download.mime);
                JSObject result = new JSObject();
                result.put("saved", true);
                result.put("name", savedName);
                return result;
            }

            if (!chooseLocation(download)) throw new IOException("No activity to ask where to save");
            JSObject result = new JSObject();
            result.put("choosing", true);
            return result;
        } catch (Exception error) {
            Log.w(TAG, "Could not finish a download", error);
            discard(context, download);
            return failure("Could not save the download");
        }
    }

    // Like finish, for a download begun with print: the file goes to the print dialog, which
    // deletes it once the job is done with it.
    static JSObject print(Context context, JSONObject args) {
        Download download = args == null ? null : open.remove(args.optString("id", ""));
        if (download == null) return failure("Unknown download");
        if (!download.forPrint) {
            discard(context, download);
            return failure("Not a print download");
        }
        try {
            download.out.close();
            download.out = null;
            if (download.written != download.expected) throw new IOException("Fewer bytes than announced");
            if (!MailFlowPrint.print(download.cacheFile, download.name, download.mime)) throw new IOException("No activity to print from");
            JSObject result = new JSObject();
            result.put("printing", true);
            return result;
        } catch (Exception error) {
            Log.w(TAG, "Could not print", error);
            discard(context, download);
            return failure("Could not open the print dialog");
        }
    }

    static JSObject cancel(Context context, JSONObject args) {
        Download download = args == null ? null : open.remove(args.optString("id", ""));
        if (download != null) discard(context, download);
        JSObject result = new JSObject();
        result.put("cancelled", download != null);
        return result;
    }

    // Android 9 and older. MainActivity opens the system "save as" screen and calls
    // onLocationChosen with where the user picked, or null when they backed out.
    private static boolean chooseLocation(Download download) {
        MainActivity activity = MainActivity.current();
        if (activity == null) return false;
        if (awaitingLocation != null) deleteQuietly(awaitingLocation.cacheFile);
        awaitingLocation = download;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(download.mime)
            .putExtra(Intent.EXTRA_TITLE, download.name);
        return activity.launchSaveDocument(intent);
    }

    static void onLocationChosen(Context context, Uri target) {
        Download download = awaitingLocation;
        awaitingLocation = null;
        if (download == null || download.cacheFile == null) return;
        if (target == null) {
            deleteQuietly(download.cacheFile);
            return;
        }

        Context app = context.getApplicationContext();
        Handler main = new Handler(Looper.getMainLooper());
        new Thread(() -> {
            boolean saved = false;
            try (InputStream in = new FileInputStream(download.cacheFile);
                 OutputStream out = app.getContentResolver().openOutputStream(target, "w")) {
                if (out == null) throw new IOException("No output stream");
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
                saved = true;
            } catch (Exception error) {
                Log.w(TAG, "Could not copy a download", error);
            } finally {
                deleteQuietly(download.cacheFile);
            }
            boolean done = saved;
            main.post(() -> {
                Toast.makeText(app, (done ? "Saved " : "Could not save ") + download.name, Toast.LENGTH_SHORT).show();
                if (done) notifySaved(app, target, download.name, download.mime);
            });
        }, "mailflow-download-copy").start();
    }

    static String printType(String given) {
        String type = given == null ? "" : given.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        return MIME_PATTERN.matcher(type).matches() ? type : "";
    }

    static String safeName(String raw) {
        String name = UNSAFE_NAME_CHARS.matcher(raw == null ? "" : raw).replaceAll("_").trim();
        // No hidden files, and nothing that reads as "." or "..".
        name = name.replaceFirst("^[.\\s]+", "");
        if (name.length() > MAX_NAME_LENGTH) {
            int dot = name.lastIndexOf('.');
            String extension = dot > 0 && name.length() - dot <= 16 ? name.substring(dot) : "";
            name = name.substring(0, MAX_NAME_LENGTH - extension.length()) + extension;
        }
        return name.isEmpty() ? "download" : name;
    }

    // From the name's extension when Android knows it, so Downloads does not add a second
    // extension to match a different type. A name with an extension Android does not know keeps
    // it as a plain binary; one with none takes the type the page gave.
    static String mimeFor(String name, String given) {
        int dot = name.lastIndexOf('.');
        String extension = dot > 0 ? name.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
        if (!extension.isEmpty()) {
            String known = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
            return known != null ? known : "application/octet-stream";
        }
        String type = given == null ? "" : given.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        return MIME_PATTERN.matcher(type).matches() ? type : "application/octet-stream";
    }

    private static String displayName(Context context, Uri uri, String fallback) {
        try (Cursor cursor = context.getContentResolver().query(
            uri, new String[] { MediaStore.MediaColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (Exception ignored) {}
        return fallback;
    }

    // A notification that opens the file, as a browser's download does. Without notification
    // permission the page's own "Saved to Downloads" notice is what the user sees.
    private static void notifySaved(Context context, Uri uri, String name, String mime) {
        if (!MailFlowNativePlugin.hasNotificationPermission(context)) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationManager manager = context.getSystemService(NotificationManager.class);
                if (manager != null && manager.getNotificationChannel(CHANNEL_DOWNLOADS) == null) {
                    NotificationChannel channel = new NotificationChannel(
                        CHANNEL_DOWNLOADS, "Downloads", NotificationManager.IMPORTANCE_LOW);
                    channel.setDescription("Attachments and files saved from MailFlow.");
                    manager.createNotificationChannel(channel);
                }
            }
            int id = uri.toString().hashCode();
            Intent view = new Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, mime)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            PendingIntent open = PendingIntent.getActivity(
                context, id, view, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_DOWNLOADS)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle(name)
                .setContentText("Download complete")
                .setContentIntent(open)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_LOW);
            NotificationManagerCompat.from(context).notify(CHANNEL_DOWNLOADS, id, builder.build());
        } catch (SecurityException error) {
            Log.w(TAG, "Could not post the download notification", error);
        }
    }

    private static File cacheDir(Context context) {
        File dir = new File(context.getCacheDir(), CACHE_DIR);
        if (!dir.isDirectory() && !dir.mkdirs()) return context.getCacheDir();
        // Leftovers from a download the app was closed during.
        File[] leftovers = dir.listFiles();
        long now = System.currentTimeMillis();
        if (leftovers != null) {
            for (File file : leftovers) {
                if (now - file.lastModified() > STALE_CACHE_MS) deleteQuietly(file);
            }
        }
        return dir;
    }

    private static void discard(Context context, Download download) {
        if (download.out != null) {
            try { download.out.close(); } catch (IOException ignored) {}
            download.out = null;
        }
        if (download.pending != null) {
            try { context.getContentResolver().delete(download.pending, null, null); } catch (Exception ignored) {}
        }
        deleteQuietly(download.cacheFile);
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists() && !file.delete()) Log.w(TAG, "Could not delete " + file.getName());
    }

    private static JSObject failure(String message) {
        JSObject result = new JSObject();
        result.put("error", message);
        return result;
    }
}
