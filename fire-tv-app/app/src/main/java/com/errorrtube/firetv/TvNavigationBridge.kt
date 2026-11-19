package com.errorrtube.firetv

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader

/**
 * Bridges native Fire TV remote input with the React streaming player running
 * inside the WebView.
 *
 * Every method is origin-gated: the bridge only acts while the WebView is on the
 * validated errorrTube origin, so a page that somehow renders in the same
 * WebView cannot drive playback, navigation, or native sign-in.
 */
class TvNavigationBridge(
    private val context: Context,
    private val webView: WebView,
    private val trustedOriginProvider: () -> String?,
    private val onExitRequested: () -> Unit,
    private val onGoogleSignIn: (String?) -> Unit = {},
    private val onSessionStatus: (Boolean) -> Unit = {},
    private val onNavigationReady: (Boolean) -> Unit = {},
    private val onCheckUpdate: (Boolean) -> Unit = {},
    private val onStartUpdateDownload: () -> Unit = {},
    private val onCancelUpdateDownload: () -> Unit = {},
    private val onInstallUpdate: () -> Unit = {},
    private val onSetScreenAwake: (Boolean) -> Unit = {}
) {

    private val mainHandler = Handler(Looper.getMainLooper())
    private var tvNavJsContent: String? = null

    @Volatile
    private var navigationReady = false

    @Volatile
    private var currentUrl: String? = null

    @Volatile
    private var isPageTrusted: Boolean = false

    /** True once the React TV remote contract has registered itself. */
    val isNavigationReady: Boolean
        get() = navigationReady

    init {
        loadAssetScript()
    }

    fun updateNavigationState(url: String?, trusted: Boolean) {
        currentUrl = url
        isPageTrusted = trusted
    }

    private fun loadAssetScript() {
        try {
            context.assets.open("tv-nav.js").use { inputStream ->
                val reader = BufferedReader(InputStreamReader(inputStream, Charsets.UTF_8))
                tvNavJsContent = reader.readText()
            }
        } catch (e: Exception) {
            tvNavJsContent = null
        }
    }

    private fun isTrustedPage(): Boolean {
        if (isPageTrusted) return true
        val trusted = trustedOriginProvider() ?: return false
        val url = currentUrl
        if (!url.isNullOrEmpty()) {
            return WebSecurity.isTrustedNavigation(url, trusted)
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return try {
                WebSecurity.isTrustedNavigation(webView.url, trusted)
            } catch (_: Exception) {
                false
            }
        }
        return false
    }

    private inline fun runIfTrusted(crossinline action: () -> Unit): Boolean {
        if (!isTrustedPage()) return false
        mainHandler.post { action() }
        return true
    }

    /** Injects the TV host bootstrap and re-arms navigation readiness. */
    fun injectTvNavigation() {
        navigationReady = false
        val script = tvNavJsContent ?: return
        webView.evaluateJavascript(script, null)
    }

    fun sendRemoteAction(action: String) {
        if (!isTrustedPage()) return
        val quoted = JSONObject.quote(action)
        webView.evaluateJavascript(
            "Boolean(window.ErrorrTubeTvRemote && window.ErrorrTubeTvRemote.handle($quoted));",
            null
        )
    }

    /**
     * Asks the React remote contract to close its top layer (player menu, player,
     * fullscreen). `onResult(true)` means the page consumed Back.
     */
    fun handleBack(onResult: (Boolean) -> Unit) {
        if (!isTrustedPage()) {
            onResult(false)
            return
        }
        webView.evaluateJavascript(
            "Boolean(window.ErrorrTubeTvRemote && window.ErrorrTubeTvRemote.handleBack());"
        ) { raw ->
            val handled = raw?.trim()?.equals("true", ignoreCase = true) == true
            mainHandler.post { onResult(handled) }
        }
    }

    fun notifyAppPaused() {
        if (!isTrustedPage()) return
        webView.evaluateJavascript(
            "window.ErrorrTubeTvRemote && window.ErrorrTubeTvRemote.onHostPause && window.ErrorrTubeTvRemote.onHostPause();",
            null
        )
    }

    fun notifyAppResumed() {
        if (!isTrustedPage()) return
        webView.evaluateJavascript(
            "window.ErrorrTubeTvRemote && window.ErrorrTubeTvRemote.onHostResume && window.ErrorrTubeTvRemote.onHostResume();",
            null
        )
    }

    fun notifyFullscreenExit() {
        if (!isTrustedPage()) return
        webView.evaluateJavascript(
            "window.ErrorrTubeTvRemote && window.ErrorrTubeTvRemote.onFullscreenExit && window.ErrorrTubeTvRemote.onFullscreenExit();",
            null
        )
    }

    @JavascriptInterface
    fun setScreenAwake(awake: Boolean) {
        if (!isTrustedPage()) return
        mainHandler.post { onSetScreenAwake(awake) }
    }

    @JavascriptInterface
    fun reportNavigationReady(ready: Boolean) {
        if (!isTrustedPage()) return
        navigationReady = ready
        mainHandler.post { onNavigationReady(ready) }
    }

    @JavascriptInterface
    fun requestExit() {
        if (!isTrustedPage()) return
        mainHandler.post { onExitRequested() }
    }

    @JavascriptInterface
    fun getPlatformEdition(): String {
        return "Amazon Fire TV Edition"
    }

    /**
     * Starts the native Fire TV Google sign-in flow. The website calls this
     * before any web OAuth fallback so the session is created for this app's
     * WebView cookie store rather than for the external browser.
     */
    @JavascriptInterface
    fun startGoogleSignIn(inviteCode: String?) {
        if (!isTrustedPage()) return
        val safeInvite = inviteCode?.trim()?.take(2048)?.takeIf { it.isNotEmpty() }
        mainHandler.post { onGoogleSignIn(safeInvite) }
    }

    /**
     * Receives only a boolean from the post-reload /api/session check. The
     * session token itself stays inside the WebView's HttpOnly cookie jar.
     */
    @JavascriptInterface
    fun reportSessionState(authenticated: Boolean) {
        if (!isTrustedPage()) return
        mainHandler.post { onSessionStatus(authenticated) }
    }

    fun notifyUpdateStatus(statusJson: String) {
        if (!isTrustedPage()) return
        val escaped = JSONObject.quote(statusJson)
        webView.evaluateJavascript(
            "window.ErrorrTubeTvRemote && window.ErrorrTubeTvRemote.onUpdateStatus && window.ErrorrTubeTvRemote.onUpdateStatus(JSON.parse($escaped));",
            null
        )
    }

    @JavascriptInterface
    fun checkForUpdate(force: Boolean) {
        if (!isTrustedPage()) return
        mainHandler.post { onCheckUpdate(force) }
    }

    @JavascriptInterface
    fun startUpdateDownload() {
        if (!isTrustedPage()) return
        mainHandler.post { onStartUpdateDownload() }
    }

    @JavascriptInterface
    fun cancelUpdateDownload() {
        if (!isTrustedPage()) return
        mainHandler.post { onCancelUpdateDownload() }
    }

    @JavascriptInterface
    fun installUpdate() {
        if (!isTrustedPage()) return
        mainHandler.post { onInstallUpdate() }
    }

    @JavascriptInterface
    fun getInstalledVersion(): String {
        val obj = JSONObject()
        obj.put("versionCode", BuildConfig.VERSION_CODE)
        obj.put("versionName", BuildConfig.VERSION_NAME)
        obj.put("applicationId", BuildConfig.APPLICATION_ID)
        return obj.toString()
    }

    /** Allows the activity to force the bridge back to an unready state. */
    fun clearNavigationReady() {
        navigationReady = false
    }
}
