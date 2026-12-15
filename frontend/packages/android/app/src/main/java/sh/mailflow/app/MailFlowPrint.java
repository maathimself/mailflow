package sh.mailflow.app;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.pdf.PdfDocument;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.print.PageRange;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintDocumentInfo;
import android.print.PrintManager;
import android.print.pdf.PrintedPdfDocument;
import android.util.Log;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

// Printing a PDF or an image from the attachment preview (#890). Android's WebView ignores
// window.print(), so the page hands the file over the download bridge (MailFlowDownloads, with
// print set) and the system print dialog takes it from here: a PDF as it is, an image drawn to fit
// one page. The file is a cache file, deleted when the print job is done with it.
final class MailFlowPrint {
    private static final String TAG = "MailFlowPrint";
    // An image is decoded no larger than this on its long side: a letter or A4 page at 300 dpi is
    // about 2500 px, and a photo from a phone camera does not take the memory of its full size.
    private static final int MAX_IMAGE_SIDE = 2560;

    private MailFlowPrint() {}

    // The power-of-two decode step that keeps an image's long side within MAX_IMAGE_SIDE.
    static int sampleSize(int width, int height) {
        int sample = 1;
        while (Math.max(width, height) / sample > MAX_IMAGE_SIDE) sample *= 2;
        return sample;
    }

    static boolean isPrintable(String mime) {
        return "application/pdf".equals(mime) || (mime != null && mime.startsWith("image/"));
    }

    // Opens the print dialog for the file. False when there is no activity to show it from.
    static boolean print(File file, String name, String mime) {
        MainActivity activity = MainActivity.current();
        if (activity == null) return false;
        PrintManager manager = (PrintManager) activity.getSystemService(Context.PRINT_SERVICE);
        if (manager == null) return false;
        Context app = activity.getApplicationContext();
        PrintDocumentAdapter adapter = "application/pdf".equals(mime)
            ? new PdfAdapter(file, name)
            : new ImageAdapter(app, file, name);
        manager.print(name, adapter, null);
        return true;
    }

    private abstract static class FileAdapter extends PrintDocumentAdapter {
        final File file;
        final String name;
        final Handler main = new Handler(Looper.getMainLooper());

        FileAdapter(File file, String name) {
            this.file = file;
            this.name = name;
        }

        @Override
        public void onFinish() {
            if (file.exists() && !file.delete()) Log.w(TAG, "Could not delete " + file.getName());
        }

        // Writes on a worker thread, then answers on the main thread, as the print framework calls.
        void writeInBackground(ParcelFileDescriptor destination, CancellationSignal cancel, WriteResultCallback callback, Writer writer) {
            new Thread(() -> {
                String failure = null;
                try (OutputStream out = new FileOutputStream(destination.getFileDescriptor())) {
                    writer.write(out, cancel);
                } catch (Throwable error) {
                    // Throwable, not Exception: an OutOfMemoryError decoding a large image on this
                    // thread would otherwise end the app instead of failing the print job.
                    Log.w(TAG, "Could not write the print document", error);
                    failure = error.getMessage() == null ? "Could not prepare the document" : error.getMessage();
                }
                String failed = failure;
                main.post(() -> {
                    if (cancel != null && cancel.isCanceled()) callback.onWriteCancelled();
                    else if (failed != null) callback.onWriteFailed(failed);
                    else callback.onWriteFinished(new PageRange[] { PageRange.ALL_PAGES });
                });
            }, "mailflow-print").start();
        }
    }

    interface Writer {
        void write(OutputStream out, CancellationSignal cancel) throws Exception;
    }

    private static final class PdfAdapter extends FileAdapter {
        PdfAdapter(File file, String name) {
            super(file, name);
        }

        @Override
        public void onLayout(PrintAttributes oldAttributes, PrintAttributes newAttributes, CancellationSignal cancel, LayoutResultCallback callback, Bundle extras) {
            if (cancel != null && cancel.isCanceled()) {
                callback.onLayoutCancelled();
                return;
            }
            PrintDocumentInfo info = new PrintDocumentInfo.Builder(name)
                .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
                .setPageCount(PrintDocumentInfo.PAGE_COUNT_UNKNOWN)
                .build();
            // The PDF is the same whatever the paper, so only the first layout changes anything.
            callback.onLayoutFinished(info, oldAttributes == null);
        }

        @Override
        public void onWrite(PageRange[] pages, ParcelFileDescriptor destination, CancellationSignal cancel, WriteResultCallback callback) {
            writeInBackground(destination, cancel, callback, (out, signal) -> {
                try (InputStream in = new FileInputStream(file)) {
                    byte[] buffer = new byte[64 * 1024];
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        if (signal != null && signal.isCanceled()) return;
                        out.write(buffer, 0, read);
                    }
                }
            });
        }
    }

    private static final class ImageAdapter extends FileAdapter {
        private final Context context;
        private PrintAttributes attributes;

        ImageAdapter(Context context, File file, String name) {
            super(file, name);
            this.context = context;
        }

        @Override
        public void onLayout(PrintAttributes oldAttributes, PrintAttributes newAttributes, CancellationSignal cancel, LayoutResultCallback callback, Bundle extras) {
            if (cancel != null && cancel.isCanceled()) {
                callback.onLayoutCancelled();
                return;
            }
            boolean changed = attributes == null || !attributes.equals(newAttributes);
            attributes = newAttributes;
            PrintDocumentInfo info = new PrintDocumentInfo.Builder(name)
                .setContentType(PrintDocumentInfo.CONTENT_TYPE_PHOTO)
                .setPageCount(1)
                .build();
            callback.onLayoutFinished(info, changed);
        }

        @Override
        public void onWrite(PageRange[] pages, ParcelFileDescriptor destination, CancellationSignal cancel, WriteResultCallback callback) {
            PrintAttributes current = attributes;
            writeInBackground(destination, cancel, callback, (out, signal) -> {
                Bitmap bitmap = decode(file);
                if (bitmap == null) throw new IOException("The image could not be read");
                PrintedPdfDocument document = new PrintedPdfDocument(context, current);
                try {
                    PdfDocument.Page page = document.startPage(0);
                    drawToFit(page.getCanvas(), page.getInfo().getContentRect(), bitmap);
                    document.finishPage(page);
                    if (signal != null && signal.isCanceled()) return;
                    document.writeTo(out);
                } finally {
                    document.close();
                    bitmap.recycle();
                }
            });
        }

        private static Bitmap decode(File file) {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(file.getPath(), bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight);
            return BitmapFactory.decodeFile(file.getPath(), options);
        }

        // Scaled to fill the printable area, keeping its proportions, and centered.
        private static void drawToFit(Canvas canvas, Rect content, Bitmap bitmap) {
            float scale = Math.min((float) content.width() / bitmap.getWidth(), (float) content.height() / bitmap.getHeight());
            float width = bitmap.getWidth() * scale;
            float height = bitmap.getHeight() * scale;
            float left = content.left + (content.width() - width) / 2f;
            float top = content.top + (content.height() - height) / 2f;
            canvas.drawBitmap(bitmap, null, new RectF(left, top, left + width, top + height), null);
        }
    }
}
