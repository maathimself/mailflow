package sh.mailflow.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import java.lang.ref.WeakReference;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private String lastHandledIntentKey = null;
    private MailFlowWebViewClient webViewClient = null;
    private static WeakReference<MainActivity> current = new WeakReference<>(null);
    // Android 9 and older: where to save a download (MailFlowDownloads).
    private ActivityResultLauncher<Intent> saveDocument;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(MailFlowNativePlugin.class);
        super.onCreate(savedInstanceState);
        current = new WeakReference<>(this);
        saveDocument = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(),
            result -> MailFlowDownloads.onLocationChosen(
                this,
                result.getResultCode() == RESULT_OK && result.getData() != null ? result.getData().getData() : null
            )
        );
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                handleAndroidBack();
            }
        });

        if (bridge != null) {
            configureCookies();
            webViewClient = new MailFlowWebViewClient(bridge, this);
            bridge.setWebViewClient(webViewClient);
            String savedHost = MailFlowNativePlugin.getSavedHost(this);
            configureNativeMessageBridge(savedHost);
            if (savedHost != null) {
                MailFlowBackgroundSync.schedule(this);
                bridge.getWebView().post(() -> loadHost(savedHost));
            }
        }

        handleNativeIntent(getIntent());
    }

    @Override
    public void onPause() {
        flushCookies();
        super.onPause();
    }

    @Override
    public void onResume() {
        super.onResume();
        if (MailFlowClientCertificate.clearMissing(this)) {
            // A running WebView keeps using the removed key for this host and never asks again, so the
            // page fails without a picker. Forget its choice and reload so the request comes back.
            WebView.clearClientCertPreferences(() -> {
                if (getBridge() != null && getBridge().getWebView() != null) getBridge().getWebView().reload();
            });
        }
        MailFlowNativePlugin.resumePendingUpdateInstall();
    }

    @Override
    public void onStop() {
        flushCookies();
        MailFlowBackgroundSync.schedule(this);
        super.onStop();
    }

    @Override
    public void onDestroy() {
        if (current.get() == this) current = new WeakReference<>(null);
        flushCookies();
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleNativeIntent(intent);
    }

    static MainActivity current() {
        MainActivity activity = current.get();
        return activity == null || activity.isFinishing() ? null : activity;
    }

    boolean launchSaveDocument(Intent intent) {
        if (saveDocument == null) return false;
        try {
            saveDocument.launch(intent);
            return true;
        } catch (android.content.ActivityNotFoundException error) {
            return false;
        }
    }

    private void handleAndroidBack() {
        if (bridge == null || bridge.getWebView() == null) {
            moveTaskToBack(true);
            return;
        }

        WebView webView = bridge.getWebView();
        webView.evaluateJavascript(
            "(function(){try{"
                + "if(typeof window.__mailflowHandleAndroidBack==='function'){return !!window.__mailflowHandleAndroidBack();}"
                + "}catch(e){}"
                + "return false;"
                + "})()",
            (handled) -> {
                if ("true".equals(handled)) return;

                runOnUiThread(() -> moveTaskToBack(true));
            }
        );
    }

    private void handleNativeIntent(Intent intent) {
        if (intent == null) return;

        String action = intent.getAction();
        Uri data = intent.getData();
        if (MailFlowNativePlugin.isPrivilegedNativeAction(action)
            && !MailFlowNativePlugin.isTrustedNativeIntent(this, intent)) return;
        if (!markIntentHandled(intent)) return;

        if (MailFlowNativePlugin.ACTION_OPEN_MESSAGE.equals(action)) {
            MailFlowNativePlugin.sendOpenMessageAction(intent);
            return;
        }

        if (MailFlowNativePlugin.ACTION_REPLY_MESSAGE.equals(action)) {
            MailFlowNativePlugin.sendReplyMessageAction(intent);
            return;
        }

        if (MailFlowNativePlugin.ACTION_DELETE_MESSAGE.equals(action)) {
            MailFlowNativePlugin.sendDeleteMessageAction(intent);
            return;
        }

        if (MailFlowNativePlugin.ACTION_STAR_MESSAGE.equals(action)) {
            MailFlowNativePlugin.sendStarMessageAction(intent);
            return;
        }

        if (MailFlowNativePlugin.ACTION_COMPOSE.equals(action)) {
            MailFlowNativePlugin.sendComposeAction();
            return;
        }

        if (MailFlowNativePlugin.ACTION_SYNC.equals(action)) {
            MailFlowNativePlugin.sendSyncAction();
            return;
        }

        if (MailFlowNativePlugin.ACTION_INSTALL_UPDATE.equals(action)) {
            MailFlowNativePlugin.installDownloadedUpdateFromIntent();
            return;
        }

        if (Intent.ACTION_VIEW.equals(action) && data != null && "mailflow".equalsIgnoreCase(data.getScheme())) {
            String route = data.getHost();
            if (route == null || route.isEmpty()) {
                route = data.getPath() == null ? "" : data.getPath().replaceFirst("^/", "");
            }

            if ("compose".equalsIgnoreCase(route)) {
                MailFlowNativePlugin.sendComposeAction();
                return;
            }

            if ("sync".equalsIgnoreCase(route)) {
                MailFlowNativePlugin.sendSyncAction();
                return;
            }
        }

        if ((Intent.ACTION_SENDTO.equals(action) || Intent.ACTION_VIEW.equals(action)) && data != null && "mailto".equalsIgnoreCase(data.getScheme())) {
            MailFlowNativePlugin.sendMailtoAction(data);
        }
    }

    private boolean markIntentHandled(Intent intent) {
        String action = intent.getAction();
        Uri data = intent.getData();
        String messageId = intent.getStringExtra("messageId");
        String key = String.valueOf(action) + "|" + String.valueOf(data) + "|" + String.valueOf(messageId);

        if (key.equals(lastHandledIntentKey)) return false;
        lastHandledIntentKey = key;
        return true;
    }

    private void configureCookies() {
        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP && bridge != null && bridge.getWebView() != null) {
            cookieManager.setAcceptThirdPartyCookies(bridge.getWebView(), false);
        }
    }

    // On the UI thread: the bridge for the host first, so the page loaded next has it.
    void openConfiguredHost(String host) {
        configureNativeMessageBridge(host);
        loadHost(host);
    }

    // On the UI thread. A WebView too old for the web app gets the explanation, not a blank page.
    private void loadHost(String host) {
        if (bridge == null || bridge.getWebView() == null) return;
        if (webViewClient != null && MailFlowWebViewClient.isWebViewTooOld(this)) {
            webViewClient.loadFallback(bridge.getWebView(), MailFlowWebViewClient.REASON_WEBVIEW);
            return;
        }
        bridge.getWebView().loadUrl(host);
    }

    void configureNativeMessageBridge(String configuredHost) {
        if (bridge == null || bridge.getWebView() == null) return;
        MailFlowNativeMessageBridge.configure(bridge.getWebView(), this, configuredHost);
    }

    private void flushCookies() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            CookieManager.getInstance().flush();
        }
    }
}
