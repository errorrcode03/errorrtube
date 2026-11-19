package com.errorrtube.firetv

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import com.errorrtube.firetv.databinding.ActivityMainBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayInputStream
import java.io.File
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var preferences: ServerPreferences
    private lateinit var authAttemptStore: AuthAttemptStore

    private var webView: WebView? = null
    private var tvNavigationBridge: TvNavigationBridge? = null
    private var bridgeAttached = false
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null

    private var pendingAuthAttempt: PendingAuthAttempt? = null
    private var currentTarget: ServerTarget? = null
    private var loadGeneration = 0
    private var pendingSessionVerificationOrigin: String? = null
    private var authInProgress = false
    private var authStartedAt = 0L
    private var handoffExchangeInProgress = false
    private var pendingHandoffLookupJob: Job? = null

    private val consumedKeyCodes = mutableSetOf<Int>()
    private var nativeDialogVisible = false
    private var backPending = false

    private var activeUpdateInfo: UpdateManager.UpdateInfo? = null
    private var downloadedApkFile: java.io.File? = null
    private var isDownloadingUpdate = false
    private var updateDownloadJob: kotlinx.coroutines.Job? = null
    private var pendingInstallAfterPermission = false

    private val trustedOrigin: String?
        get() = currentTarget?.origin ?: preferences.serverOrigin

    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        super.onCreate(savedInstanceState)

        // Screen awake flag is managed dynamically with video playback.
        // Setup and idle library browsing do not keep the device awake indefinitely.
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        applyImmersiveFullscreen(true)

        preferences = ServerPreferences(this)
        authAttemptStore = AuthAttemptStore(this)

        setupBackPressHandler()
        setupTvSetupView()

        // Handle cold-start deep link. A pending attempt is restored from disk
        // because Fire OS may have destroyed the activity while the browser was
        // open, so in-memory state alone is not enough.
        if (!handleAuthIntent(intent)) {
            restorePendingAuthAttempt()
            val origin = currentTarget?.origin
                ?: preferences.serverOrigin
                ?: ServerPreferences.DEFAULT_ORIGIN
            loadServer(origin)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleAuthIntent(intent)
    }

    /**
     * Dynamically manages the screen-awake flag during active playback.
     * Released when playback stops/ends, player closes, or app goes to background.
     */
    fun setScreenAwake(awake: Boolean) {
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            if (awake) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }

    private fun setupBackPressHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // Ignore auto-repeat/duplicate Back presses while the async
                // player-state check is in flight.
                if (backPending) return
                backPending = true

                if (nativeDialogVisible) {
                    backPending = false
                    return
                }

                // 1. Let the React remote contract close its top layer: player
                //    menus/dialogs, then the player itself (which also exits
                //    HTML fullscreen before closing).
                tvNavigationBridge?.handleBack { handled ->
                    backPending = false
                    if (handled) return@handleBack

                    // 2. Native fullscreen (WebView custom view) fallback
                    if (customView != null) {
                        hideCustomView()
                        return@handleBack
                    }

                    // 3. Ordinary in-app history (folder navigation).
                    if (webView?.canGoBack() == true) {
                        webView?.goBack()
                        return@handleBack
                    }

                    showExitConfirmation()
                } ?: run {
                    backPending = false
                    if (customView != null) {
                        hideCustomView()
                        return
                    }
                    if (webView?.canGoBack() == true) {
                        webView?.goBack()
                        return
                    }
                    showExitConfirmation()
                }
            }
        })
    }

    private fun showExitConfirmation() {
        showNativeDialog(
            AlertDialog.Builder(this, R.style.Theme_errorrTube_FireTV)
                .setTitle("Exit errorrTube")
                .setMessage("Are you sure you want to exit errorrTube Fire TV?")
                .setPositiveButton("Exit") { _, _ -> finish() }
                .setNegativeButton("Cancel", null)
        )
    }

    /**
     * Native dialogs (exit confirmation, sign-in retry) need the raw D-pad.
     * While one is visible the activity stops forwarding keys to the WebView so
     * its own focus engine cannot steal them.
     */
    private fun showNativeDialog(builder: AlertDialog.Builder) {
        nativeDialogVisible = true
        val dialog = builder.create()
        dialog.setOnDismissListener { nativeDialogVisible = false }
        dialog.show()
    }

    private fun setupTvSetupView() {
        binding.setupView.btnConnect.setOnClickListener {
            val address = binding.setupView.etServerAddress.text?.toString().orEmpty()
            loadServer(address)
        }

        binding.setupView.btnGoogleSignIn.setOnClickListener {
            val address = binding.setupView.etServerAddress.text?.toString().orEmpty()
            startGoogleSignIn(address, null)
        }

        binding.setupView.btnConnect.requestFocus()
    }

    private fun loadServer(inputAddress: String) {
        val parseResult = ServerTargetParser.parse(inputAddress, preferences.serverOrigin)
        if (parseResult !is ParseResult.Success) {
            showSetupError("Invalid server address. Use https://errorrtube.in or a LAN address.")
            return
        }

        val target = parseResult.target
        val previousTarget = currentTarget
        val generation = ++loadGeneration

        binding.setupView.root.visibility = View.GONE
        binding.loadingView.visibility = View.VISIBLE
        binding.loadingText.text = getString(R.string.connecting)

        lifecycleScope.launch(Dispatchers.IO) {
            val health = HealthChecker.check(target)
            withContext(Dispatchers.Main) {
                // A second Connect press or a newer target must win. Without
                // this guard a slow failing health check could replace the
                // WebView that a later successful connection already loaded.
                if (generation != loadGeneration || isFinishing || isDestroyed) return@withContext
                when (health) {
                    is HealthResult.Ok, is HealthResult.NeedsSignIn -> {
                        currentTarget = target
                        preferences.serverOrigin = target.origin
                        initializeWebView(target)
                    }
                    is HealthResult.WrongApp -> {
                        currentTarget = previousTarget
                        showSetupError("Connected, but this is not an errorrTube server.")
                    }
                    is HealthResult.HttpError -> {
                        currentTarget = previousTarget
                        showSetupError("Server returned HTTP ${health.statusCode}.")
                    }
                    is HealthResult.NetworkError -> {
                        currentTarget = previousTarget
                        showSetupError("Cannot reach server. Check network connection.")
                    }
                }
            }
        }
    }

    private fun showSetupError(message: String) {
        binding.loadingView.visibility = View.GONE
        binding.webContainer.visibility = View.GONE
        binding.setupView.root.visibility = View.VISIBLE
        binding.setupView.tvSetupError.visibility = View.VISIBLE
        binding.setupView.tvSetupError.text = message
        binding.setupView.btnConnect.requestFocus()
    }

    private fun attachBridge(view: WebView) {
        if (bridgeAttached) return
        tvNavigationBridge?.let {
            it.updateNavigationState(view.url ?: currentTarget?.origin ?: preferences.serverOrigin, true)
            view.addJavascriptInterface(it, BRIDGE_NAME)
            bridgeAttached = true
        }
    }

    private fun detachBridge() {
        if (!bridgeAttached) return
        try {
            webView?.removeJavascriptInterface(BRIDGE_NAME)
        } catch (_: Exception) {
        }
        bridgeAttached = false
        tvNavigationBridge?.updateNavigationState(null, false)
        tvNavigationBridge?.clearNavigationReady()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun initializeWebView(target: ServerTarget) {
        currentTarget = target

        if (webView == null) {
            val newWebView = WebView(this)
            newWebView.layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            newWebView.setBackgroundColor(0xFF070709.toInt())
            newWebView.isFocusable = true
            newWebView.isFocusableInTouchMode = true

            val settings = newWebView.settings
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.setSupportZoom(false)
            settings.builtInZoomControls = false
            settings.displayZoomControls = false
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            // Security hardening: no local file access, no popups, no mixed
            // content, no geolocation. TLS errors are still cancelled below.
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setSupportMultipleWindows(false)
            settings.setGeolocationEnabled(false)
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                settings.safeBrowsingEnabled = true
            }

            val baseUa = settings.userAgentString
            settings.userAgentString = "$baseUa errorrTube-firetv/${BuildConfig.VERSION_NAME} (FireOS/10ft; AFT; ErrorrTubeFireTV/1.0)"

            CookieManager.getInstance().setAcceptCookie(true)
            // Session cookies stay first-party; third-party cookies are not
            // needed for playback and widen exposure on the TV.
            CookieManager.getInstance().setAcceptThirdPartyCookies(newWebView, false)

            val bridge = TvNavigationBridge(
                context = this,
                webView = newWebView,
                trustedOriginProvider = { trustedOrigin },
                onExitRequested = { finish() },
                onGoogleSignIn = { inviteCode -> startGoogleSignInFromWebView(inviteCode) },
                onSessionStatus = { authenticated -> handleWebViewSessionStatus(authenticated) },
                onNavigationReady = { ready ->
                    if (!ready) consumedKeyCodes.clear()
                },
                onCheckUpdate = { force -> checkAppUpdate(force) },
                onStartUpdateDownload = { startAppUpdateDownload() },
                onCancelUpdateDownload = { cancelAppUpdateDownload() },
                onInstallUpdate = { installDownloadedApk() },
                onSetScreenAwake = { awake -> setScreenAwake(awake) }
            )
            tvNavigationBridge = bridge
            attachBridge(newWebView)

            newWebView.webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                    super.onPageStarted(view, url, favicon)
                    val trusted = WebSecurity.isTrustedNavigation(url, trustedOrigin)
                    tvNavigationBridge?.updateNavigationState(url, trusted)
                    if (trusted) {
                        view?.let { attachBridge(it) }
                    } else {
                        // Privilege removed before any untrusted document runs.
                        detachBridge()
                    }
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    val trusted = WebSecurity.isTrustedNavigation(url, trustedOrigin)
                    tvNavigationBridge?.updateNavigationState(url, trusted)
                    if (!trusted) return

                    binding.loadingView.visibility = View.GONE
                    bridge.injectTvNavigation()
                    newWebView.requestFocus()

                    val verifyOrigin = pendingSessionVerificationOrigin
                    if (verifyOrigin != null) {
                        pendingSessionVerificationOrigin = null
                        verifyWebViewSession(verifyOrigin)
                    }

                    checkAppUpdate(force = false)
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?
                ) {
                    super.onReceivedError(view, request, error)
                    if (request?.isForMainFrame == true) {
                        val description = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                            error?.description
                        } else {
                            null
                        }
                        showSetupError("Failed to load: ${description ?: "Connection error"}")
                    }
                }

                /**
                 * Fire OS 5 (API 21/22) never calls the API 23+ overload above;
                 * it only delivers this legacy main-frame callback. Without it a
                 * failed first load leaves the loading spinner on screen forever.
                 */
                @Deprecated("Deprecated in Java")
                override fun onReceivedError(
                    view: WebView?,
                    errorCode: Int,
                    description: String?,
                    failingUrl: String?
                ) {
                    super.onReceivedError(view, errorCode, description, failingUrl)
                    // API 23+ is handled by the WebResourceRequest overload; the
                    // platform may also route main-frame errors through here.
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) return
                    showSetupError("Failed to load: ${description ?: "Connection error"}")
                }

                override fun onReceivedSslError(
                    view: WebView?,
                    handler: SslErrorHandler?,
                    error: SslError?
                ) {
                    // Never accept an invalid certificate, even on LAN.
                    handler?.cancel()
                    Toast.makeText(this@MainActivity, "Secure connection failed (invalid certificate).", Toast.LENGTH_LONG).show()
                }

                override fun shouldInterceptRequest(
                    view: WebView?,
                    request: WebResourceRequest?
                ): WebResourceResponse? {
                    val url = request?.url?.toString() ?: return null
                    // Block public cleartext subresources from an otherwise
                    // trusted page; LAN/loopback cleartext stays usable.
                    if (WebSecurity.shouldBlockSubresource(url, trustedOrigin)) {
                        return WebResourceResponse(
                            "text/plain",
                            "utf-8",
                            403,
                            "Forbidden",
                            emptyMap(),
                            ByteArrayInputStream(ByteArray(0))
                        )
                    }
                    return null
                }

                private fun handleUrlLoading(url: String): Boolean {
                    if (FireTvAuth.isCallbackUrl(url)) {
                        handleAuthCallback(url)
                        return true
                    }
                    val trustedUrl = WebSecurity.isTrustedNavigation(url, trustedOrigin)
                    if (trustedUrl && url.contains("/api/auth/google")) {
                        // Never hand a Fire TV sign-in to the web client flow: the
                        // external browser would get the session cookie, not this app.
                        val invite = FireTvAuth.normalizeInviteInput(url)
                        startGoogleSignIn(currentTarget?.origin ?: preferences.serverOrigin, invite)
                        return true
                    }
                    if (trustedUrl && (url.contains("download-fire-tv-apk") ||
                            url.contains("errorrtube-firetv.apk") ||
                            url.endsWith("/firetv.apk"))
                    ) {
                        // Direct APK downloads on Fire TV launch the in-app updater
                        startAppUpdateDownload()
                        return true
                    }
                    if (WebSecurity.isTrustedNavigation(url, trustedOrigin)) {
                        return false
                    }
                    if (url.contains("accounts.google.com")) {
                        // Re-route any direct Google OAuth navigation through the native Fire TV flow
                        // so the session cookie is bound to this app and not the external browser.
                        startGoogleSignIn(currentTarget?.origin ?: preferences.serverOrigin, null)
                        return true
                    }
                    if (WebSecurity.isCallbackScheme(url)) {
                        return true
                    }
                    // Everything outside the trusted origin opens externally, so
                    // the privileged bridge never runs on untrusted content.
                    if (WebSecurity.isSafeExternalUrl(url)) {
                        openExternalBrowser(url)
                        return true
                    }
                    return true
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val url = request?.url?.toString() ?: return false
                    return handleUrlLoading(url)
                }

                @Deprecated("Deprecated in Java")
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    url: String?
                ): Boolean {
                    val safeUrl = url ?: return false
                    return handleUrlLoading(safeUrl)
                }
            }

            newWebView.webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                    if (customView != null) {
                        callback?.onCustomViewHidden()
                        return
                    }
                    customView = view
                    customViewCallback = callback
                    binding.webContainer.visibility = View.GONE
                    binding.customViewContainer.visibility = View.VISIBLE
                    binding.customViewContainer.addView(
                        view,
                        FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                        )
                    )
                    applyImmersiveFullscreen(true)
                    view?.requestFocus()
                }

                override fun onHideCustomView() {
                    hideCustomView()
                }

                override fun onPermissionRequest(request: PermissionRequest?) {
                    val req = request ?: return
                    val granted = grantedAndroidPermissions()
                    val trustedPage = WebSecurity.isTrustedNavigation(webView?.url, trustedOrigin)
                    if (WebSecurity.shouldGrantRequest(req.resources, trustedPage, granted)) {
                        req.grant(req.resources)
                    } else {
                        // Deny by default: the TV app streams video and does not
                        // need camera/microphone capture.
                        req.deny()
                    }
                }
            }

            binding.webContainer.addView(newWebView)
            webView = newWebView
        }

        binding.webContainer.visibility = View.VISIBLE
        binding.setupView.root.visibility = View.GONE
        binding.loadingView.visibility = View.VISIBLE

        webView?.loadUrl(target.loadUrl)
    }

    private fun grantedAndroidPermissions(): Set<String> {
        val permissions = mutableSetOf<String>()
        for (permission in listOf(
            android.Manifest.permission.CAMERA,
            android.Manifest.permission.RECORD_AUDIO
        )) {
            if (ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED) {
                permissions.add(permission)
            }
        }
        return permissions
    }

    private fun applyImmersiveFullscreen(enabled: Boolean) {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        if (enabled) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun hideCustomView() {
        if (customView == null) return
        binding.customViewContainer.removeView(customView)
        binding.customViewContainer.visibility = View.GONE
        binding.webContainer.visibility = View.VISIBLE
        applyImmersiveFullscreen(false)
        customViewCallback?.onCustomViewHidden()
        customView = null
        customViewCallback = null
        // Return focus to the WebView so D-pad input keeps working, then let the
        // player restore focus to its fullscreen control.
        webView?.requestFocus()
        tvNavigationBridge?.notifyFullscreenExit()
    }

    /** Called by the JavaScript bridge with the active invite code. */
    private fun startGoogleSignInFromWebView(inviteCode: String?) {
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            val origin = currentTarget?.origin
                ?: preferences.serverOrigin
                ?: ServerPreferences.DEFAULT_ORIGIN
            startGoogleSignIn(origin, inviteCode)
        }
    }

    /**
     * Starts the native Fire TV authorization-code flow. The server URL builder
     * adds client=firetv and a fresh nonce, and the attempt is persisted before
     * the external browser opens so a callback survives process recreation.
     */
    private fun startGoogleSignIn(inputAddress: String?, inviteOverride: String?) {
        val now = System.currentTimeMillis()
        if (authInProgress && now - authStartedAt < 5_000L) {
            Toast.makeText(this, "Sign-in is already starting…", Toast.LENGTH_SHORT).show()
            return
        }

        val prepared = FireTvSignInFlow.prepare(
            inputAddress = inputAddress,
            inviteOverride = inviteOverride,
            currentTarget = currentTarget,
            savedOrigin = preferences.serverOrigin,
            nonce = FireTvAuth.newNonce(),
            now = now
        )
        if (prepared == null) {
            val message = "Enter a valid errorrTube server address before signing in."
            if (webView == null) showSetupError(message) else showAuthRetry(message, null)
            return
        }

        if (!authAttemptStore.save(prepared.attempt)) {
            showAuthRetry("Could not save the sign-in attempt on this TV. Try again.", prepared.attempt)
            return
        }

        pendingAuthAttempt = prepared.attempt
        currentTarget = prepared.target
        authInProgress = true
        authStartedAt = now

        if (!openAuthBrowser(prepared.loginUrl)) {
            clearAuthAttempt()
            showAuthRetry("Could not open a browser for Google sign-in. Try again.", prepared.attempt)
        }
    }

    private fun openAuthBrowser(url: String): Boolean {
        return try {
            CustomTabsIntent.Builder().build().launchUrl(this, Uri.parse(url))
            true
        } catch (_: Exception) {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    private fun openExternalBrowser(url: String) {
        if (!openAuthBrowser(url)) {
            Toast.makeText(this, "Could not open browser for sign-in.", Toast.LENGTH_LONG).show()
        }
    }

    private fun restorePendingAuthAttempt() {
        val restored = authAttemptStore.load() ?: return
        pendingAuthAttempt = restored
        PendingAuthAttemptCodec.restoreTarget(restored, preferences.serverOrigin)?.let { currentTarget = it }
    }

    private fun handleAuthIntent(intent: Intent?): Boolean {
        val data = intent?.data?.toString() ?: return false
        if (!FireTvAuth.isCallbackUrl(data)) return false
        // The callback URL is passed to the handler directly; clear the intent
        // data so a stale launch intent cannot replay it after process restore.
        intent.data = null
        handleAuthCallback(data)
        return true
    }

    private fun handleAuthCallback(callbackUrl: String) {
        pendingHandoffLookupJob?.cancel()
        pendingHandoffLookupJob = null
        val savedAttempt = pendingAuthAttempt ?: authAttemptStore.load()
        val outcome = FireTvAuth.evaluateCallback(callbackUrl, savedAttempt)

        when (outcome) {
            is FireTvAuth.CallbackOutcome.Success -> {
                val target = PendingAuthAttemptCodec.restoreTarget(
                    outcome.attempt,
                    preferences.serverOrigin
                )
                if (target == null) {
                    clearAuthAttempt()
                    showAuthRetry(
                        "The saved server for this sign-in is no longer valid. Start sign-in again.",
                        outcome.attempt
                    )
                    return
                }
                pendingAuthAttempt = outcome.attempt
                currentTarget = target
                showAuthProgress("Completing TV sign-in…")
                exchangeHandoff(target, outcome.handoffCode, outcome.attempt.nonce)
            }
            is FireTvAuth.CallbackOutcome.Cancelled -> {
                clearAuthAttempt()
                showAuthRetry(outcome.message, savedAttempt)
            }
            is FireTvAuth.CallbackOutcome.Retryable -> {
                clearAuthAttempt()
                showAuthRetry(outcome.message, savedAttempt)
            }
        }
    }

    private fun exchangeHandoff(target: ServerTarget, handoffCode: String, nonce: String) {
        if (handoffExchangeInProgress) return
        handoffExchangeInProgress = true
        pendingHandoffLookupJob?.cancel()
        pendingHandoffLookupJob = null
        showAuthProgress("Completing TV sign-in…")
        lifecycleScope.launch(Dispatchers.IO) {
            val exchangeResult = SessionClient.exchange(target.origin, handoffCode, nonce)
            withContext(Dispatchers.Main) {
                handoffExchangeInProgress = false
                when (exchangeResult) {
                    is SessionClient.ExchangeResult.Success -> {
                        clearAuthAttempt()
                        preferences.serverOrigin = target.origin
                        applySessionCookie(target, exchangeResult.setCookie) { applied ->
                            if (!applied) {
                                showAuthRetry(
                                    "The server signed in, but the TV app could not store the session. Try again.",
                                    null
                                )
                                return@applySessionCookie
                            }
                            Toast.makeText(
                                this@MainActivity,
                                "Signed in as ${exchangeResult.email ?: "errorrTube User"}",
                                Toast.LENGTH_SHORT
                            ).show()
                            pendingSessionVerificationOrigin = target.origin
                            if (webView == null) {
                                initializeWebView(target)
                            } else {
                                binding.setupView.root.visibility = View.GONE
                                binding.webContainer.visibility = View.VISIBLE
                                binding.loadingView.visibility = View.VISIBLE
                                webView?.loadUrl(target.loadUrl)
                            }
                        }
                    }
                    is SessionClient.ExchangeResult.Failure -> {
                        clearAuthAttempt()
                        showAuthRetry(exchangeResult.message, null)
                    }
                }
            }
        }
    }

    /** Writes the HttpOnly session cookie, flushes it, and only then reloads. */
    private fun applySessionCookie(target: ServerTarget, setCookie: String, onComplete: (Boolean) -> Unit) {
        val cookieUrl = target.origin.trimEnd('/') + "/"
        val manager = CookieManager.getInstance()
        manager.setCookie(cookieUrl, setCookie) {
            manager.flush()
            val stored = try {
                manager.getCookie(cookieUrl)
            } catch (_: Exception) {
                null
            }
            onComplete(stored?.contains("errorrtube_session=", ignoreCase = true) == true)
        }
    }

    /** Confirms the reloaded WebView can reach an authenticated server session. */
    private fun verifyWebViewSession(origin: String) {
        val originLiteral = org.json.JSONObject.quote(origin)
        val script = """
            (function () {
              try {
                fetch($originLiteral + '/api/session', { credentials: 'include', cache: 'no-store' })
                  .then(function (response) { return response.json(); })
                  .then(function (data) {
                    try { ErrorrTubeFireTVHost.reportSessionState(Boolean(data && data.isAuthenticated)); } catch (e) {}
                  })
                  .catch(function () {
                    try { ErrorrTubeFireTVHost.reportSessionState(false); } catch (e) {}
                  });
              } catch (e) {
                try { ErrorrTubeFireTVHost.reportSessionState(false); } catch (e2) {}
              }
            })();
        """.trimIndent()
        webView?.evaluateJavascript(script, null)
    }

    private fun handleWebViewSessionStatus(authenticated: Boolean) {
        if (isFinishing || isDestroyed) return
        if (!authenticated) {
            showAuthRetry(
                "Signed in, but the TV app could not confirm the WebView session. Try again.",
                null
            )
        }
    }

    private fun showAuthProgress(message: String) {
        binding.setupView.root.visibility = View.GONE
        binding.loadingView.visibility = View.VISIBLE
        binding.loadingText.text = message
    }

    private fun clearAuthAttempt() {
        pendingHandoffLookupJob?.cancel()
        pendingHandoffLookupJob = null
        pendingAuthAttempt = null
        authAttemptStore.clear()
        authInProgress = false
        authStartedAt = 0L
    }

    private fun showAuthRetry(message: String, attempt: PendingAuthAttempt?) {
        clearAuthAttempt()
        binding.loadingView.visibility = View.GONE
        if (webView == null) {
            binding.setupView.root.visibility = View.VISIBLE
            binding.setupView.tvSetupError.visibility = View.VISIBLE
            binding.setupView.tvSetupError.text = message
            binding.setupView.btnGoogleSignIn.requestFocus()
        }

        val retryOrigin = attempt?.origin
            ?: currentTarget?.origin
            ?: preferences.serverOrigin
            ?: ServerPreferences.DEFAULT_ORIGIN
        val retryInvite = attempt?.inviteCode ?: currentTarget?.inviteCode
        showNativeDialog(
            AlertDialog.Builder(this, R.style.Theme_errorrTube_FireTV)
                .setTitle("Sign-in")
                .setMessage(message)
                .setPositiveButton("Try again") { _, _ ->
                    startGoogleSignIn(retryOrigin, retryInvite)
                }
                .setNegativeButton("Cancel", null)
        )
    }

    /**
     * Remote input hub.
     *
     * D-pad and media keys are forwarded to the React remote contract instead of
     * relying on the WebView's implicit key mapping. That removes the classic
     * Fire TV failure where DPAD_CENTER produces no click, or a media key is
     * dropped because the page does not expose a matching control.
     *
     * Long-press semantics: Center activates once per press (repeats consumed but
     * ignored); seek keys repeat so holding rewind/fast-forward scrubs.
     */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        if (!isWebInteractionActive()) {
            if (event.action == KeyEvent.ACTION_UP) consumedKeyCodes.remove(code)
            return super.dispatchKeyEvent(event)
        }
        val bridge = tvNavigationBridge ?: return super.dispatchKeyEvent(event)

        if (event.action == KeyEvent.ACTION_DOWN) {
            val dpadAction = when (code) {
                KeyEvent.KEYCODE_DPAD_UP -> "up"
                KeyEvent.KEYCODE_DPAD_DOWN -> "down"
                KeyEvent.KEYCODE_DPAD_LEFT -> "left"
                KeyEvent.KEYCODE_DPAD_RIGHT -> "right"
                KeyEvent.KEYCODE_DPAD_CENTER,
                KeyEvent.KEYCODE_ENTER,
                KeyEvent.KEYCODE_NUMPAD_ENTER -> "activate"
                else -> null
            }
            if (dpadAction != null) {
                // A held Center must not fire the focused action repeatedly.
                if (dpadAction == "activate" && event.repeatCount > 0) {
                    consumedKeyCodes.add(code)
                    return true
                }
                bridge.sendRemoteAction(dpadAction)
                consumedKeyCodes.add(code)
                return true
            }

            val mediaAction = when (code) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
                KeyEvent.KEYCODE_HEADSETHOOK -> "playPause"
                KeyEvent.KEYCODE_MEDIA_PLAY -> "play"
                KeyEvent.KEYCODE_MEDIA_PAUSE -> "pause"
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD,
                KeyEvent.KEYCODE_MEDIA_NEXT,
                KeyEvent.KEYCODE_MEDIA_STEP_FORWARD -> "seekForward"
                KeyEvent.KEYCODE_MEDIA_REWIND,
                KeyEvent.KEYCODE_MEDIA_PREVIOUS,
                KeyEvent.KEYCODE_MEDIA_STEP_BACKWARD -> "seekBack"
                else -> null
            }
            if (mediaAction != null) {
                // Play/pause is edge-triggered; seek keys intentionally repeat.
                if ((mediaAction == "playPause" || mediaAction == "play" || mediaAction == "pause") && event.repeatCount > 0) {
                    consumedKeyCodes.add(code)
                    return true
                }
                bridge.sendRemoteAction(mediaAction)
                consumedKeyCodes.add(code)
                return true
            }
        } else if (event.action == KeyEvent.ACTION_UP && consumedKeyCodes.remove(code)) {
            // Swallow the matching key-up so the WebView cannot also act on it
            // (this is what used to make Center activate an action twice).
            return true
        }

        return super.dispatchKeyEvent(event)
    }

    private fun isWebInteractionActive(): Boolean {
        if (webView == null) return false
        if (nativeDialogVisible) return false
        if (binding.setupView.root.visibility == View.VISIBLE) return false
        val isViewShown = (binding.webContainer.visibility == View.VISIBLE) || (customView != null && binding.customViewContainer.visibility == View.VISIBLE)
        if (!isViewShown) return false
        return tvNavigationBridge?.isNavigationReady == true && hasWindowFocus()
    }

    private fun checkAppUpdate(force: Boolean) {
        val origin = currentTarget?.origin
            ?: preferences.serverOrigin
            ?: ServerPreferences.DEFAULT_ORIGIN

        lifecycleScope.launch(Dispatchers.IO) {
            val result = UpdateManager.checkForUpdates(origin)
            withContext(Dispatchers.Main) {
                val statusJson = JSONObject()
                when (result) {
                    is UpdateManager.CheckResult.UpdateAvailable -> {
                        activeUpdateInfo = result.info
                        statusJson.put("state", "available")
                        statusJson.put("versionCode", result.info.versionCode)
                        statusJson.put("versionName", result.info.versionName)
                        statusJson.put("downloadUrl", result.info.downloadUrl)
                        statusJson.put("size", result.info.size)
                        statusJson.put("releaseNotes", result.info.releaseNotes)
                        statusJson.put("required", result.info.required)
                        statusJson.put("sha256", result.info.sha256)
                    }
                    is UpdateManager.CheckResult.UpToDate -> {
                        activeUpdateInfo = null
                        statusJson.put("state", "up_to_date")
                        statusJson.put("versionCode", result.currentVersionCode)
                        statusJson.put("versionName", result.currentVersionName)
                    }
                    is UpdateManager.CheckResult.Failure -> {
                        activeUpdateInfo = null
                        statusJson.put("state", "error")
                        statusJson.put("message", result.message)
                    }
                }
                tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
            }
        }
    }

    private fun startAppUpdateDownload() {
        if (isDownloadingUpdate) return
        val origin = currentTarget?.origin
            ?: preferences.serverOrigin
            ?: ServerPreferences.DEFAULT_ORIGIN

        isDownloadingUpdate = true
        updateDownloadJob = lifecycleScope.launch(Dispatchers.IO) {
            var update = activeUpdateInfo
            if (update == null) {
                when (val check = UpdateManager.checkForUpdates(origin)) {
                    is UpdateManager.CheckResult.UpdateAvailable -> {
                        update = check.info
                        activeUpdateInfo = update
                    }
                    is UpdateManager.CheckResult.UpToDate -> {
                        withContext(Dispatchers.Main) {
                            isDownloadingUpdate = false
                            val statusJson = JSONObject().apply {
                                put("state", "up_to_date")
                                put("versionCode", check.currentVersionCode)
                                put("versionName", check.currentVersionName)
                            }
                            tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
                        }
                        return@launch
                    }
                    is UpdateManager.CheckResult.Failure -> {
                        withContext(Dispatchers.Main) {
                            isDownloadingUpdate = false
                            val statusJson = JSONObject().apply {
                                put("state", "error")
                                put("message", check.message)
                            }
                            tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
                        }
                        return@launch
                    }
                }
            }
            val finalUpdate = update
            if (finalUpdate == null) {
                withContext(Dispatchers.Main) {
                    isDownloadingUpdate = false
                }
                return@launch
            }

            val result = UpdateManager.downloadApk(
                context = this@MainActivity,
                serverOrigin = origin,
                updateInfo = finalUpdate,
                onProgress = { percent, bytes, total ->
                    val progressJson = JSONObject().apply {
                        put("state", "downloading")
                        put("progress", percent)
                        put("bytesRead", bytes)
                        put("totalBytes", total)
                        put("versionCode", finalUpdate.versionCode)
                    }
                    tvNavigationBridge?.notifyUpdateStatus(progressJson.toString())
                },
                isCancelled = { !isDownloadingUpdate }
            )

            withContext(Dispatchers.Main) {
                isDownloadingUpdate = false
                val statusJson = JSONObject()
                when (result) {
                    is UpdateManager.DownloadResult.Success -> {
                        downloadedApkFile = result.file
                        statusJson.put("state", "ready_to_install")
                        statusJson.put("versionCode", finalUpdate.versionCode)
                        statusJson.put("file", result.file.name)
                        tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())

                        installDownloadedApk()
                    }
                    is UpdateManager.DownloadResult.Failure -> {
                        statusJson.put("state", "error")
                        statusJson.put("message", result.message)
                        tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
                    }
                    is UpdateManager.DownloadResult.Progress -> {}
                }
            }
        }
    }

    private fun cancelAppUpdateDownload() {
        if (!isDownloadingUpdate) return
        isDownloadingUpdate = false
        updateDownloadJob?.cancel()
        val statusJson = JSONObject().apply {
            put("state", "cancelled")
        }
        tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
    }

    private fun installDownloadedApk() {
        var apk = downloadedApkFile
        if (apk == null || !apk.exists()) {
            val updatesDir = File(cacheDir, "updates")
            val candidate = updatesDir.listFiles()?.filter { it.name.endsWith(".apk") }?.maxByOrNull { it.lastModified() }
            if (candidate != null && candidate.exists()) {
                apk = candidate
                downloadedApkFile = candidate
            }
        }
        if (apk == null || !apk.exists()) {
            val statusJson = JSONObject().apply {
                put("state", "error")
                put("message", "APK file not found on device.")
            }
            tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
            return
        }

        when (val installResult = UpdateManager.startInstallation(this, apk)) {
            is UpdateManager.InstallResult.Started -> {
                val statusJson = JSONObject().apply {
                    put("state", "installing")
                }
                tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
            }
            is UpdateManager.InstallResult.NeedsPermission -> {
                pendingInstallAfterPermission = true
                showNativeDialog(
                    AlertDialog.Builder(this, R.style.Theme_errorrTube_FireTV)
                        .setTitle("Permission Required")
                        .setMessage(installResult.message)
                        .setPositiveButton("Open Settings") { _, _ ->
                            try {
                                startActivity(installResult.intent)
                            } catch (_: Exception) {
                                try {
                                    startActivity(Intent(Settings.ACTION_SETTINGS))
                                } catch (_: Exception) {
                                    Toast.makeText(this, "Could not open Settings. Enable unknown apps in Fire TV Settings.", Toast.LENGTH_LONG).show()
                                }
                            }
                        }
                        .setNegativeButton("Cancel") { _, _ ->
                            pendingInstallAfterPermission = false
                        }
                )
                val statusJson = JSONObject().apply {
                    put("state", "needs_permission")
                    put("message", installResult.message)
                }
                tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
            }
            is UpdateManager.InstallResult.Failure -> {
                val statusJson = JSONObject().apply {
                    put("state", "error")
                    put("message", installResult.message)
                }
                tvNavigationBridge?.notifyUpdateStatus(statusJson.toString())
                Toast.makeText(this, installResult.message, Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onPause() {
        pendingHandoffLookupJob?.cancel()
        pendingHandoffLookupJob = null
        // Release screen-awake flag when app moves to background
        setScreenAwake(false)
        // Fire OS sends the activity to the background when sign-in opens or the
        // user presses Home. Pause media and suspend WebView timers so audio does
        // not keep playing behind the external browser.
        webView?.onPause()
        tvNavigationBridge?.notifyAppPaused()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        applyImmersiveFullscreen(true)
        webView?.onResume()
        if (webView != null && binding.webContainer.visibility == View.VISIBLE && customView == null) {
            webView?.requestFocus()
        }
        tvNavigationBridge?.notifyAppResumed()
        resumePendingHandoffLookup()

        if (pendingInstallAfterPermission) {
            pendingInstallAfterPermission = false
            if (downloadedApkFile?.exists() == true) {
                installDownloadedApk()
            }
        }
    }

    /**
     * Fire OS browsers may keep the completed OAuth page in front instead of
     * delivering its custom URL to this Activity. When the user returns to the
     * TV app, find the one-time handoff by the nonce saved before the browser
     * opened and complete the same native session exchange.
     */
    private fun resumePendingHandoffLookup() {
        if (handoffExchangeInProgress || pendingHandoffLookupJob?.isActive == true) return

        val attempt = pendingAuthAttempt ?: authAttemptStore.load() ?: return
        if (attempt.isExpired()) {
            clearAuthAttempt()
            return
        }
        val target = PendingAuthAttemptCodec.restoreTarget(attempt, preferences.serverOrigin) ?: return
        pendingAuthAttempt = attempt
        currentTarget = target

        pendingHandoffLookupJob = lifecycleScope.launch {
            val stopAt = minOf(attempt.expiresAt, System.currentTimeMillis() + HANDOFF_LOOKUP_WINDOW_MS)
            while (isActive && System.currentTimeMillis() < stopAt && !handoffExchangeInProgress) {
                val handoffCode = withContext(Dispatchers.IO) {
                    SessionClient.findPendingHandoff(target.origin, attempt.nonce)
                }
                if (!isActive) return@launch
                if (handoffCode != null) {
                    if (pendingAuthAttempt?.nonce != attempt.nonce) return@launch
                    showAuthProgress("Completing TV sign-in…")
                    exchangeHandoff(target, handoffCode, attempt.nonce)
                    return@launch
                }
                delay(HANDOFF_LOOKUP_INTERVAL_MS)
            }
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        // Returning from the browser/sign-in flow: give the WebView input back so
        // the D-pad does not target a stale native focus.
        if (hasFocus && webView != null && binding.webContainer.visibility == View.VISIBLE && customView == null) {
            webView?.requestFocus()
        }
    }

    override fun onDestroy() {
        setScreenAwake(false)
        consumedKeyCodes.clear()
        detachBridge()
        webView?.let {
            it.stopLoading()
            it.webChromeClient = null
            it.webViewClient = WebViewClient()
            binding.webContainer.removeView(it)
            it.loadUrl("about:blank")
            it.destroy()
        }
        webView = null
        tvNavigationBridge = null
        try {
            CookieManager.getInstance().flush()
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    private companion object {
        const val BRIDGE_NAME = "ErrorrTubeFireTVHost"
        const val HANDOFF_LOOKUP_INTERVAL_MS = 4_000L
        const val HANDOFF_LOOKUP_WINDOW_MS = 5 * 60 * 1000L
    }
}
