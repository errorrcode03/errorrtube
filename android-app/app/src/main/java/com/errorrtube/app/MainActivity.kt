package com.errorrtube.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.provider.Settings
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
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
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import com.errorrtube.app.databinding.ActivityMainBinding
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayInputStream
import java.util.Locale

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var preferences: ServerPreferences
    private lateinit var authAttemptStore: AuthAttemptStore
    private val mainHandler = Handler(Looper.getMainLooper())

    private var webView: WebView? = null
    private var currentTarget: ServerTarget? = null
    private var pendingTarget: ServerTarget? = null
    private var connectJob: Job? = null
    private var connectGeneration = 0
    private var isSetupVisible = false
    private var isResumed = false
    private var webViewPaused = false
    private var awaitingPageLoad = false
    private var mainFrameFailed = false
    private var pageHadHttpError = false
    private var pageLoadTimeout: Runnable? = null
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var previousOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    private val popupWebViews = mutableListOf<WebView>()

    // Direct Google sign-in state. The nonce binds the one-time handoff to this
    // login attempt; the invite is kept in memory only and never persisted.
    private var pendingAuthNonce: String? = null
    private var pendingInviteCode: String? = null
    private var authInProgress = false
    private var authStartedAt = 0L
    private var signedInEmail: String? = null
    private var isVideoPlaying = false

    private val scanLauncher = registerForActivityResult(ScanContract()) { result ->
        val contents = result.contents?.trim().orEmpty()
        if (contents.isEmpty()) {
            Toast.makeText(this, R.string.scan_empty, Toast.LENGTH_SHORT).show()
        } else {
            handleInput(contents)
        }
    }

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            launchScanner()
        } else {
            showCameraPermissionDialog()
        }
    }

    private val backCallback = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
            handleBack()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        preferences = ServerPreferences(this)
        authAttemptStore = AuthAttemptStore(this)

        setSupportActionBar(binding.toolbar)
        supportActionBar?.setDisplayShowTitleEnabled(true)
        supportActionBar?.setDisplayUseLogoEnabled(true)
        supportActionBar?.setDisplayHomeAsUpEnabled(false)
        supportActionBar?.setLogo(R.drawable.ic_toolbar_logo)
        supportActionBar?.setTitle(R.string.app_name)

        WindowCompat.setDecorFitsSystemWindows(window, true)
        window.statusBarColor = ContextCompat.getColor(this, R.color.app_background)
        window.navigationBarColor = ContextCompat.getColor(this, R.color.app_background)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        onBackPressedDispatcher.addCallback(this, backCallback)
        setupViews()

        if (!handleIncomingIntent(intent)) {
            val saved = preferences.serverOrigin
            if (saved != null) {
                when (val parsed = ServerTargetParser.parse(saved, null)) {
                    is ParseResult.Success -> {
                        binding.toolbar.visibility = View.GONE
                        connectTo(parsed.target)
                    }
                    is ParseResult.Failure -> {
                        preferences.serverOrigin = null
                        showSetup(null)
                    }
                }
            } else {
                showSetup(null)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    /**
     * Handles app deep links and normal text/URL input. Returns true when the
     * intent was an OAuth callback and must not be treated as a server address.
     */
    private fun handleIncomingIntent(intent: Intent?): Boolean {
        val data = intent?.dataString?.takeIf { it.isNotBlank() }
        if (data != null && AndroidAuth.isCallbackUrl(data)) {
            completeAuthCallback(data)
            return true
        }
        val incoming = data
            ?: intent?.getStringExtra(Intent.EXTRA_TEXT)?.takeIf { it.isNotBlank() }
        if (!incoming.isNullOrBlank()) {
            handleInput(incoming)
            // The launch intent was a server/pairing/invite link. Do not let
            // onCreate fall through and overwrite that navigation with the
            // previously saved origin.
            return true
        }
        return false
    }

    private fun setupViews() {
        binding.setup.connectButton.setOnClickListener { handleInputFromField() }
        binding.setup.signInButton.setOnClickListener { startOAuth() }
        binding.setup.scanButton.setOnClickListener { requestCameraAndScan() }
        binding.setup.pasteButton.setOnClickListener { pasteFromClipboard() }
        binding.setup.closeButton.setOnClickListener { hideSetup() }
        binding.setup.forgetButton.setOnClickListener { confirmForgetServer() }
        binding.setup.serverUrlInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                handleInputFromField()
                true
            } else {
                false
            }
        }
        binding.setup.inviteInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                startOAuth()
                true
            } else {
                false
            }
        }

        binding.error.retryButton.setOnClickListener { retryLastTarget() }
        binding.error.changeServerButton.setOnClickListener {
            showSetup(pendingTarget?.origin ?: currentTarget?.origin ?: preferences.serverOrigin)
        }
        binding.error.openBrowserButton.setOnClickListener {
            val target = pendingTarget ?: currentTarget
            if (target != null) {
                openExternally(Uri.parse("${target.origin}/"))
            }
        }
        binding.loading.cancelButton.setOnClickListener { cancelConnection() }
        binding.toolbar.setOnClickListener { goHome() }
    }

    private fun handleInputFromField() {
        binding.setup.serverUrlInput.error = null
        handleInput(binding.setup.serverUrlInput.text?.toString().orEmpty())
    }

    private fun handleInput(raw: String) {
        // A pasted invitation link or code is captured for the next OAuth start.
        AndroidAuth.normalizeInviteInput(raw)?.let { invite ->
            if (AndroidAuth.isCallbackUrl(raw).not()) {
                pendingInviteCode = invite
                binding.setup.inviteInput.setText(invite)
                binding.setup.inviteInput.setSelection(invite.length)
            }
        }
        when (val result = ServerTargetParser.parse(raw, preferences.serverOrigin)) {
            is ParseResult.Failure -> {
                val message = getString(parseErrorString(result.reason))
                if (!isSetupVisible) showSetup(raw)
                binding.setup.serverUrlInput.setText(raw)
                binding.setup.serverUrlInput.setSelection(raw.length)
                binding.setup.serverUrlInput.error = message
                binding.setup.serverUrlInput.requestFocus()
            }
            is ParseResult.Success -> {
                val target = result.target
                // Strip one-time fragments from the visible field. Pairing tokens
                // remain only in the in-memory WebView load URL; invite codes are
                // held in memory for the OAuth start request.
                pendingInviteCode = target.inviteCode ?: pendingInviteCode
                if (!target.inviteCode.isNullOrBlank()) {
                    binding.setup.inviteInput.setText(target.inviteCode)
                    binding.setup.inviteInput.setSelection(target.inviteCode.length)
                }
                binding.setup.serverUrlInput.setText(target.origin)
                binding.setup.serverUrlInput.setSelection(target.origin.length)
                binding.setup.serverUrlInput.error = null
                hideKeyboard()
                connectTo(target)
            }
        }
    }

    private fun connectTo(target: ServerTarget) {
        pendingTarget = target
        connectJob?.cancel()
        val generation = ++connectGeneration
        mainFrameFailed = false
        pageHadHttpError = false
        awaitingPageLoad = false
        removePageLoadTimeout()
        hideError()
        binding.loading.root.visibility = View.VISIBLE
        binding.loading.loadingHost.text = target.hostPort

        connectJob = lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { HealthChecker.check(target) }
            if (generation != connectGeneration) return@launch
            handleHealthResult(target, result)
        }
    }

    private fun handleHealthResult(target: ServerTarget, result: HealthResult) {
        when (result) {
            HealthResult.Ok -> openTarget(target)
            is HealthResult.NeedsSignIn -> {
                Toast.makeText(this, R.string.health_sign_in_continuing, Toast.LENGTH_LONG).show()
                openTarget(target)
            }
            is HealthResult.WrongApp -> showError(
                getString(R.string.error_wrong_app_title),
                getString(R.string.error_wrong_app_message, target.hostPort),
                getString(R.string.error_detail_http, result.statusCode),
                target
            )
            is HealthResult.HttpError -> when {
                result.statusCode == 404 -> showError(
                    getString(R.string.error_http_404_title),
                    getString(R.string.error_http_404_message),
                    getString(R.string.error_detail_http, result.statusCode),
                    target
                )
                result.statusCode == 429 -> showError(
                    getString(R.string.error_http_429_title),
                    getString(R.string.error_http_429_message),
                    getString(R.string.error_detail_http, result.statusCode),
                    target
                )
                result.statusCode in 500..599 -> showError(
                    getString(R.string.error_http_5xx_title),
                    getString(R.string.error_http_5xx_message),
                    getString(R.string.error_detail_http, result.statusCode),
                    target
                )
                else -> showError(
                    getString(R.string.error_http_other_title),
                    getString(R.string.error_http_other_message),
                    getString(R.string.error_detail_http, result.statusCode),
                    target
                )
            }
            is HealthResult.NetworkError -> {
                val (title, message) = when (result.kind) {
                    NetworkErrorKind.UNKNOWN_HOST ->
                        R.string.error_network_unknown_host_title to R.string.error_network_unknown_host_message
                    NetworkErrorKind.CONNECT ->
                        R.string.error_network_connect_title to R.string.error_network_connect_message
                    NetworkErrorKind.TIMEOUT ->
                        R.string.error_network_timeout_title to R.string.error_network_timeout_message
                    NetworkErrorKind.TLS ->
                        R.string.error_network_tls_title to R.string.error_network_tls_message
                    NetworkErrorKind.IO ->
                        R.string.error_network_io_title to R.string.error_network_io_message
                    NetworkErrorKind.OTHER ->
                        R.string.error_network_other_title to R.string.error_network_other_message
                }
                showError(
                    getString(title),
                    getString(message, target.hostPort),
                    getString(R.string.error_detail_network, target.hostPort),
                    target
                )
            }
        }
    }

    private fun openTarget(target: ServerTarget) {
        currentTarget = target
        if (!target.inviteCode.isNullOrBlank()) {
            pendingInviteCode = target.inviteCode
            binding.setup.inviteInput.setText(target.inviteCode)
        }
        pendingTarget = null
        preferences.serverOrigin = target.origin
        supportActionBar?.subtitle = target.hostPort
        hideError()
        binding.loading.root.visibility = View.VISIBLE
        binding.loading.loadingHost.text = target.hostPort
        ensureWebView()
        // The setup screen pauses the existing WebView. Resume it before a new
        // load, otherwise a page loaded from Change server can sit paused past
        // the page-load timeout and never run the website's pairing effect.
        resumeWebView()
        mainFrameFailed = false
        pageHadHttpError = false
        awaitingPageLoad = true
        removePageLoadTimeout()
        // A pairing link can be entered while the WebView is already showing
        // this origin. A hash-only load would not remount the website, so use
        // a unique navigation URL for pairing targets.
        val navigationUrl = if (target.isPairing) {
            target.freshPairingLoadUrl()
        } else {
            target.loadUrl
        }
        webView?.loadUrl(navigationUrl)
    }

    /**
     * Starts direct Google sign-in in the system browser / Custom Tabs.
     * Google's consent page is never embedded in the WebView.
     */
    private fun startOAuth(inviteOverride: String? = null) {
        if (authInProgress && System.currentTimeMillis() - authStartedAt < 5_000L) {
            Toast.makeText(this, R.string.auth_in_progress, Toast.LENGTH_SHORT).show()
            return
        }
        val target = if (isSetupVisible) {
            val typed = binding.setup.serverUrlInput.text?.toString()?.trim().orEmpty()
            if (typed.isNotEmpty()) {
                when (val parsed = ServerTargetParser.parse(typed, preferences.serverOrigin)) {
                    is ParseResult.Success -> parsed.target
                    is ParseResult.Failure -> {
                        binding.setup.serverUrlInput.error = getString(parseErrorString(parsed.reason))
                        binding.setup.serverUrlInput.requestFocus()
                        return
                    }
                }
            } else {
                currentTarget ?: savedOrEnteredTarget()
            }
        } else {
            currentTarget ?: savedOrEnteredTarget()
        }
        if (target == null) {
            showSetup(pendingTarget?.origin ?: preferences.serverOrigin)
            binding.setup.serverUrlInput.error = getString(R.string.auth_server_required)
            binding.setup.serverUrlInput.requestFocus()
            return
        }

        val typedInvite = binding.setup.inviteInput.text?.toString()
        val invite = AndroidAuth.normalizeInviteInput(inviteOverride)
            ?: AndroidAuth.normalizeInviteInput(typedInvite)
            ?: pendingInviteCode
        if (!invite.isNullOrBlank()) {
            pendingInviteCode = invite
            binding.setup.inviteInput.setText(invite)
        }
        if (typedInvite != null && typedInvite.isNotBlank() && invite == null && inviteOverride == null) {
            binding.setup.inviteInput.error = getString(R.string.auth_invite_invalid)
            binding.setup.inviteInput.requestFocus()
            return
        }

        val nonce = AndroidAuth.newNonce()
        // Persist only the nonce/origin/invite so a callback can still be
        // completed after Android kills the activity while the browser is open.
        val attempt = PendingAndroidAuthCodec.create(target.origin, nonce, invite)
        if (attempt == null || !authAttemptStore.save(attempt)) {
            authInProgress = false
            pendingAuthNonce = null
            showAuthDialog(getString(R.string.auth_failed_title), getString(R.string.auth_failed_message))
            return
        }
        pendingAuthNonce = nonce
        authInProgress = true
        authStartedAt = System.currentTimeMillis()
        val url = try {
            AndroidAuth.buildLoginUrl(target.origin, invite, nonce)
        } catch (_: Exception) {
            authInProgress = false
            authAttemptStore.clear()
            showAuthDialog(getString(R.string.auth_failed_title), getString(R.string.auth_failed_message))
            return
        }

        try {
            CustomTabsIntent.Builder()
                .setShowTitle(true)
                .setUrlBarHidingEnabled(true)
                .build()
                .launchUrl(this, Uri.parse(url))
        } catch (_: Exception) {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            } catch (_: ActivityNotFoundException) {
                authInProgress = false
                pendingAuthNonce = null
                authAttemptStore.clear()
                Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
            } catch (_: SecurityException) {
                authInProgress = false
                pendingAuthNonce = null
                authAttemptStore.clear()
                Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun savedOrEnteredTarget(): ServerTarget? {
        val typed = binding.setup.serverUrlInput.text?.toString()?.trim().orEmpty()
        if (typed.isNotEmpty()) {
            val parsed = ServerTargetParser.parse(typed, preferences.serverOrigin)
            if (parsed is ParseResult.Success) return parsed.target
        }
        val saved = preferences.serverOrigin
        if (saved != null) {
            val parsed = (ServerTargetParser.parse(saved, null) as? ParseResult.Success)?.target
            if (parsed != null) return parsed
        }
        return (ServerTargetParser.parse("https://errorrtube.in", null) as? ParseResult.Success)?.target
    }

    /**
     * Completes the app deep-link callback. The handoff code is short-lived and
     * single-use; the nonce must match the login this app started.
     */
    private fun completeAuthCallback(raw: String) {
        val callback = AndroidAuth.parseCallbackUrl(raw) ?: return
        val storedAttempt = authAttemptStore.load()
        val expectedNonce = pendingAuthNonce ?: storedAttempt?.nonce
        pendingAuthNonce = null
        authInProgress = false

        if (!callback.errorMessage.isNullOrBlank()) {
            authAttemptStore.clear()
            showAuthDialog(getString(R.string.auth_failed_title), callback.errorMessage)
            return
        }
        if (callback.handoffCode.isNullOrBlank()) {
            authAttemptStore.clear()
            showAuthDialog(getString(R.string.auth_failed_title), getString(R.string.auth_failed_message))
            return
        }
        if (!AndroidAuth.isValidNonce(callback.appNonce) ||
            !AndroidAuth.isValidNonce(expectedNonce) ||
            callback.appNonce != expectedNonce
        ) {
            authAttemptStore.clear()
            showAuthDialog(getString(R.string.auth_failed_title), getString(R.string.auth_nonce_mismatch))
            return
        }

        val target = currentTarget
            ?: storedAttempt?.let { PendingAndroidAuthCodec.restoreTarget(it) }
            ?: savedOrEnteredTarget()
        if (target == null) {
            authAttemptStore.clear()
            showAuthDialog(getString(R.string.auth_failed_title), getString(R.string.auth_server_required))
            return
        }

        val nonce = callback.appNonce ?: return
        val handoff = callback.handoffCode ?: return
        binding.loading.root.visibility = View.VISIBLE
        binding.loading.loadingHost.text = target.hostPort
        binding.loading.loadingHost.postDelayed({
            lifecycleScope.launch {
                val result = withContext(Dispatchers.IO) {
                    SessionClient.exchange(target.origin, handoff, nonce)
                }
                when (result) {
                    is SessionClient.ExchangeResult.Success -> {
                        authAttemptStore.clear()
                        if (!SessionClient.storeSessionCookie(target.origin, result.setCookie)) {
                            hideLoading()
                            showAuthDialog(getString(R.string.auth_failed_title), getString(R.string.auth_cookie_failed))
                            return@launch
                        }
                        signedInEmail = result.email
                        pendingInviteCode = null
                        binding.setup.inviteInput.setText("")
                        binding.setup.inviteInput.error = null
                        showToast(getString(R.string.auth_success))
                        openTarget(
                            ServerTarget(
                                origin = target.origin,
                                host = target.host,
                                port = target.port,
                                isPairing = false,
                                loadUrl = "${target.origin}/"
                            )
                        )
                    }
                    is SessionClient.ExchangeResult.Failure -> {
                        authAttemptStore.clear()
                        hideLoading()
                        showAuthDialog(
                            getString(R.string.auth_failed_title),
                            result.message.ifBlank { getString(R.string.auth_failed_message) },
                            retry = true
                        )
                    }
                }
            }
        }, 120L)
    }

    private fun showAuthDialog(title: String, message: String, retry: Boolean = true) {
        val builder = AlertDialog.Builder(this)
            .setTitle(title)
            .setMessage(message)
            .setNegativeButton(R.string.close, null)
        if (retry) {
            builder.setPositiveButton(R.string.auth_retry) { _, _ -> startOAuth() }
        }
        builder.show()
    }

    private fun signOut() {
        authAttemptStore.clear()
        val target = currentTarget ?: savedOrEnteredTarget() ?: return
        val cookie = try {
            CookieManager.getInstance().getCookie(target.origin)
        } catch (_: Exception) {
            null
        }
        binding.loading.root.visibility = View.VISIBLE
        binding.loading.loadingHost.text = target.hostPort
        lifecycleScope.launch {
            withContext(Dispatchers.IO) {
                SessionClient.logout(target.origin, cookie)
            }
            SessionClient.clearSessionCookie(target.origin)
            signedInEmail = null
            supportActionBar?.subtitle = target.hostPort
            hideLoading()
            Toast.makeText(this@MainActivity, R.string.auth_signed_out, Toast.LENGTH_SHORT).show()
            webView?.loadUrl("${target.origin}/")
        }
    }

    private fun refreshAccountState() {
        val target = currentTarget ?: return
        val cookie = try {
            CookieManager.getInstance().getCookie(target.origin)
        } catch (_: Exception) {
            null
        }
        lifecycleScope.launch {
            val info = withContext(Dispatchers.IO) {
                SessionClient.sessionInfo(target.origin, cookie)
            }
            if (info == null) return@launch
            if (info.isAuthenticated) {
                signedInEmail = info.email
                supportActionBar?.subtitle = target.hostPort
            } else {
                signedInEmail = null
                supportActionBar?.subtitle = target.hostPort
            }
        }
    }

    private fun showToast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun ensureWebView(): WebView {
        webView?.let { return it }

        val view = WebView(this)
        view.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        view.setBackgroundColor(ContextCompat.getColor(this, R.color.app_background))
        view.overScrollMode = View.OVER_SCROLL_NEVER
        view.isVerticalScrollBarEnabled = false
        view.isHorizontalScrollBarEnabled = false

        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            @Suppress("DEPRECATION")
            saveFormData = false
            @Suppress("DEPRECATION")
            savePassword = false
            builtInZoomControls = false
            displayZoomControls = false
            loadWithOverviewMode = true
            useWideViewPort = true
            cacheMode = WebSettings.LOAD_DEFAULT
            setSupportZoom(false)
        }

        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(view, false)
        }

        view.addJavascriptInterface(VideoPlaybackBridge(), "ErrorrTubeAndroid")
        view.webViewClient = createWebViewClient()
        view.webChromeClient = createWebChromeClient()
        view.setDownloadListener { _, _, _, _, _ ->
            Toast.makeText(this, R.string.downloads_unsupported, Toast.LENGTH_SHORT).show()
        }
        // Local-only WebView DevTools access in debug builds. Release builds keep
        // remote debugging disabled; it is used by the Android test harness to
        // inspect media/seek/fullscreen state through the Chrome DevTools Protocol.
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        binding.webContainer.addView(view)
        webView = view
        if (!isResumed) {
            view.onPause()
            view.pauseTimers()
            webViewPaused = true
        } else {
            webViewPaused = false
        }
        return view
    }

    private fun createWebViewClient(): WebViewClient {
        return object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                return handleNavigation(
                    request.url,
                    request.isForMainFrame,
                    request.hasGesture()
                )
            }

            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val uri = request.url
                val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
                if (scheme == "http") {
                    val host = uri.host.orEmpty()
                    if (!ServerTargetParser.isPrivateNetworkHost(host)) {
                        return blockedResponse()
                    }
                }
                return null
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                if (view != webView) return
                mainFrameFailed = false
                if (awaitingPageLoad) startPageLoadTimeout()
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                if (view != webView) return
                if (url.isNullOrEmpty() || url == "about:blank") return

                removePageLoadTimeout()
                awaitingPageLoad = false
                if (mainFrameFailed || pageHadHttpError) return

                updateTargetFromFinalUrl(url)
                hideLoading()
                hideError()
                hideSetup()
                binding.toolbar.visibility = View.VISIBLE
                supportActionBar?.subtitle = currentTarget?.hostPort
                injectPlaybackBridge(view)
                refreshAccountState()
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                super.onReceivedError(view, request, error)
                if (!request.isForMainFrame || view != webView) return
                mainFrameFailed = true
                awaitingPageLoad = false
                removePageLoadTimeout()
                showPageError(error.errorCode, currentTarget ?: pendingTarget)
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                if (!request.isForMainFrame || view != webView) return
                val code = errorResponse.statusCode
                if (BuildConfig.DEBUG) {
                    android.util.Log.w(
                        "errorrTube",
                        "onReceivedHttpError code=$code main=${request.isForMainFrame}"
                    )
                }
                if (code == 404 || code >= 500) {
                    pageHadHttpError = true
                    mainFrameFailed = true
                    awaitingPageLoad = false
                    removePageLoadTimeout()
                    showError(
                        getString(R.string.error_http_title),
                        getString(R.string.error_http_page_message, code),
                        getString(R.string.error_detail_http, code),
                        currentTarget ?: pendingTarget
                    )
                }
            }

            override fun onReceivedSslError(
                view: WebView,
                handler: SslErrorHandler,
                error: SslError
            ) {
                // Never bypass a certificate error. The app trusts system CAs
                // only and leaves the server's TLS hardening intact.
                handler.cancel()
                if (view != webView) return
                if (!isSameOrigin(Uri.parse(error.url))) return
                mainFrameFailed = true
                awaitingPageLoad = false
                removePageLoadTimeout()
                showError(
                    getString(R.string.error_ssl_title),
                    getString(R.string.error_ssl_message, currentTarget?.hostPort.orEmpty()),
                    getString(R.string.error_ssl_detail),
                    currentTarget ?: pendingTarget
                )
            }

            override fun onRenderProcessGone(
                view: WebView,
                detail: RenderProcessGoneDetail
            ): Boolean {
                if (view != webView) return true
                mainHandler.post { handleRendererGone(view) }
                return true
            }
        }
    }

    private fun createWebChromeClient(): WebChromeClient {
        return object : WebChromeClient() {
            override fun onShowCustomView(
                view: View,
                callback: WebChromeClient.CustomViewCallback
            ) {
                enterFullscreen(view, callback)
            }

            override fun onHideCustomView() {
                restoreFromFullscreen()
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                request.deny()
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback
            ) {
                callback.invoke(origin, false, false)
            }

            override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
                // Do not mirror page console output into Android logs: it may
                // include addresses. The app never logs pairing URLs.
                return true
            }

            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message
            ): Boolean {
                if (!isUserGesture) return false
                val popup = WebView(this@MainActivity)
                popup.settings.javaScriptEnabled = false
                popup.settings.setSupportMultipleWindows(false)
                popup.tag = false
                popup.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        popupView: WebView,
                        request: WebResourceRequest
                    ): Boolean {
                        if (request.url.scheme == "about") return false
                        handlePopup(popup, request.url)
                        return true
                    }

                    override fun onPageStarted(
                        popupView: WebView,
                        url: String?,
                        favicon: Bitmap?
                    ) {
                        super.onPageStarted(popupView, url, favicon)
                        if (url.isNullOrEmpty() || url == "about:blank") return
                        handlePopup(popup, Uri.parse(url))
                    }
                }
                popup.layoutParams = FrameLayout.LayoutParams(1, 1)
                popup.visibility = View.INVISIBLE
                popupWebViews.add(popup)
                binding.webContainer.addView(popup)
                popup.postDelayed({
                    if (popupWebViews.contains(popup)) destroyPopup(popup)
                }, 2_500)

                val transport = resultMsg.obj as WebView.WebViewTransport
                transport.webView = popup
                resultMsg.sendToTarget()
                return true
            }
        }
    }

    private fun handlePopup(popup: WebView, uri: Uri) {
        if (popup.tag == true) return
        popup.tag = true
        popup.stopLoading()
        openExternally(uri)
        popup.post { destroyPopup(popup) }
    }

    private fun destroyPopup(popup: WebView) {
        (popup.parent as? ViewGroup)?.removeView(popup)
        popupWebViews.remove(popup)
        popup.destroy()
    }

    private fun handleRendererGone(oldView: WebView) {
        if (webView !== oldView) return
        webView = null
        webViewPaused = false
        (oldView.parent as? ViewGroup)?.removeView(oldView)
        oldView.destroy()

        val target = currentTarget
        if (isSetupVisible || target == null) {
            showSetup(target?.origin ?: pendingTarget?.origin ?: preferences.serverOrigin)
            return
        }
        // Reload the origin, not a one-time pairing URL.
        openTarget(
            ServerTarget(
                origin = target.origin,
                host = target.host,
                port = target.port,
                isPairing = false,
                loadUrl = "${target.origin}/"
            )
        )
    }

    private fun blockedResponse(): WebResourceResponse {
        val message = "errorrTube: this app only loads HTTP from private LAN, " +
            "link-local, or Tailscale addresses. Use HTTPS for public remote access."
        return WebResourceResponse(
            "text/plain",
            "utf-8",
            403,
            "Forbidden",
            mapOf("Cache-Control" to "no-store"),
            ByteArrayInputStream(message.toByteArray(Charsets.UTF_8))
        )
    }

    private fun updateTargetFromFinalUrl(url: String) {
        val active = currentTarget ?: return
        val finalTarget = targetFromUrl(url) ?: return
        if (!finalTarget.host.equals(active.host, ignoreCase = true)) return
        if (finalTarget.origin != active.origin) {
            currentTarget = finalTarget
            preferences.serverOrigin = finalTarget.origin
        } else if (active.isPairing && isAppPage(url)) {
            // The app no longer needs the one-time fragment after the real site
            // has loaded; the website strips it before claiming it. Keep it in
            // memory while a Cloudflare Access/login page is still in front.
            currentTarget = active.copy(isPairing = false, loadUrl = "${active.origin}/")
        } else if (active.inviteCode != null) {
            currentTarget = active.copy(loadUrl = "${active.origin}/")
        }
    }

    private fun isAppPage(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val uri = try {
            Uri.parse(url)
        } catch (_: Exception) {
            return false
        }
        if (uri.path.orEmpty().contains("/cdn-cgi/access", ignoreCase = true)) return false
        return webView?.title?.contains("errorrTube", ignoreCase = true) == true
    }

    private fun targetFromUrl(url: String?): ServerTarget? {
        if (url.isNullOrBlank()) return null
        val uri = try {
            Uri.parse(url)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != "http" && scheme != "https") return null
        val authority = uri.encodedAuthority ?: return null
        if (authority.contains('@')) return null
        val origin = "$scheme://$authority"
        return (ServerTargetParser.parse(origin, null) as? ParseResult.Success)?.target
    }

    private fun handleNavigation(uri: Uri, isForMainFrame: Boolean, hasGesture: Boolean): Boolean {
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return true
        when (scheme) {
            "about" -> return false
            "http", "https" -> {
                val host = uri.host.orEmpty()
                val path = uri.path.orEmpty()
                // Google OAuth must NEVER be loaded in a WebView (Google blocks WebViews with 403 disallowed_useragent).
                // Intercept both server OAuth start and direct Google OAuth endpoints, delegating them to Custom Tabs.
                if ((path.startsWith("/api/auth/google") && matchesOrigin(uri, currentTarget?.origin)) ||
                    (host.endsWith("google.com") && path.contains("oauth"))
                ) {
                    val invite = uri.getQueryParameter("invite")
                    startOAuth(invite)
                    return true
                }
                if (isSameOrigin(uri)) return false
                if (isForMainFrame) {
                    if (hasGesture && isOnConfiguredServer()) {
                        // A user clicked an unrelated external link from the
                        // errorrTube page. Open it in the browser.
                        openExternally(uri)
                        return true
                    }
                    // Server/script navigations (Cloudflare Access, SSO, OAuth
                    // redirects) and external links reached from a login page
                    // must continue in the WebView so access control is never
                    // bypassed and a login is never cut in half.
                    return false
                }
                // Allow trusted HTTPS subframes such as Google Identity Services,
                // but never let a frame pull public cleartext content into the app.
                if (scheme == "http" && !ServerTargetParser.isPrivateNetworkHost(uri.host.orEmpty())) {
                    return true
                }
                return false
            }
            "blob" -> return false
            "data" -> return true
            else -> {
                if (isForMainFrame) openExternally(uri)
                return true
            }
        }
    }

    private fun isSameOrigin(uri: Uri): Boolean {
        if (matchesOrigin(uri, currentTarget?.origin)) return true
        // Login/SSO pages may temporarily replace the main page with another
        // origin. Treat that page as the same session so its form posts and
        // redirects are not thrown into an external browser mid-login.
        return matchesOrigin(uri, webView?.url)
    }

    private fun isOnConfiguredServer(): Boolean {
        val target = currentTarget ?: return false
        val current = webView?.url ?: return false
        val currentUri = try {
            Uri.parse(current)
        } catch (_: Exception) {
            return false
        }
        if (!matchesOrigin(currentUri, target.origin)) return false
        val path = currentUri.path.orEmpty()
        if (path.contains("/cdn-cgi/access", ignoreCase = true)) return false
        val title = webView?.title.orEmpty()
        if (title.contains("Cloudflare Access", ignoreCase = true)) return false
        if (title.contains("Sign in", ignoreCase = true) &&
            title.contains("Access", ignoreCase = true)
        ) {
            return false
        }
        return true
    }

    private fun matchesOrigin(uri: Uri, reference: String?): Boolean {
        if (reference.isNullOrBlank()) return false
        val referenceUri = try {
            Uri.parse(reference)
        } catch (_: Exception) {
            return false
        }
        if (!uri.scheme.equals(referenceUri.scheme, ignoreCase = true)) return false
        if (!uri.host.equals(referenceUri.host, ignoreCase = true)) return false
        return effectivePort(uri) == effectivePort(referenceUri)
    }

    private fun effectivePort(uri: Uri): Int {
        if (uri.port != -1) return uri.port
        return if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
    }

    private fun openExternally(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return false
        val supported = when (scheme) {
            "http", "https", "mailto", "tel", "sms", "smsto", "geo", "market" -> true
            else -> false
        }
        if (!supported) return false

        val intent = when (scheme) {
            "mailto" -> Intent(Intent.ACTION_SENDTO, uri)
            "tel" -> Intent(Intent.ACTION_DIAL, uri)
            "sms", "smsto" -> Intent(Intent.ACTION_SENDTO, uri)
            else -> Intent(Intent.ACTION_VIEW, uri)
        }
        return try {
            startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
            false
        } catch (_: SecurityException) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
            false
        }
    }

    private fun injectPlaybackBridge(view: WebView) {
        view.evaluateJavascript(PLAYBACK_BRIDGE_SCRIPT, null)
    }

    /**
     * The JavaScript bridge is installed once on the WebView and therefore
     * remains callable after an external/SSO page loads. Only expose playback
     * and sign-in actions while the document is on the configured server.
     */
    private fun isTrustedBridgePage(): Boolean {
        val target = currentTarget ?: return false
        val current = webView?.url ?: return false
        val uri = try {
            Uri.parse(current)
        } catch (_: Exception) {
            return false
        }
        return matchesOrigin(uri, target.origin)
    }

    private fun showPageError(code: Int, target: ServerTarget?) {
        val (title, message) = when (code) {
            WebViewClient.ERROR_HOST_LOOKUP ->
                R.string.error_weberror_host_lookup_title to R.string.error_weberror_host_lookup_message
            WebViewClient.ERROR_CONNECT ->
                R.string.error_weberror_connect_title to R.string.error_weberror_connect_message
            WebViewClient.ERROR_TIMEOUT ->
                R.string.error_weberror_timeout_title to R.string.error_weberror_timeout_message
            WebViewClient.ERROR_FAILED_SSL_HANDSHAKE ->
                R.string.error_weberror_ssl_title to R.string.error_weberror_ssl_message
            WebViewClient.ERROR_UNSUPPORTED_SCHEME, WebViewClient.ERROR_BAD_URL ->
                R.string.error_weberror_scheme_title to R.string.error_weberror_scheme_message
            else ->
                R.string.error_weberror_generic_title to R.string.error_weberror_generic_message
        }
        showError(
            getString(title),
            getString(message),
            getString(R.string.error_detail_weberror, code),
            target
        )
    }

    private fun showError(
        title: String,
        message: String,
        detail: String?,
        target: ServerTarget?
    ) {
        mainFrameFailed = true
        awaitingPageLoad = false
        removePageLoadTimeout()
        if (currentTarget == null && pendingTarget == null && target != null) {
            pendingTarget = target
        }
        binding.loading.root.visibility = View.GONE
        binding.error.root.visibility = View.VISIBLE
        binding.error.errorTitle.text = title
        binding.error.errorMessage.text = message
        binding.error.errorDetail.text = detail.orEmpty()
        binding.error.errorDetail.visibility =
            if (detail.isNullOrBlank()) View.GONE else View.VISIBLE
        val canRetry = pendingTarget != null || currentTarget != null
        binding.error.retryButton.visibility = if (canRetry) View.VISIBLE else View.GONE
        binding.error.openBrowserButton.visibility = if (canRetry) View.VISIBLE else View.GONE
    }

    private fun startPageLoadTimeout() {
        removePageLoadTimeout()
        val runnable = Runnable {
            if (!awaitingPageLoad) return@Runnable
            awaitingPageLoad = false
            mainFrameFailed = true
            webView?.stopLoading()
            showError(
                getString(R.string.page_timeout_title),
                getString(
                    R.string.page_timeout_message,
                    currentTarget?.hostPort ?: pendingTarget?.hostPort.orEmpty()
                ),
                getString(R.string.page_timeout_detail),
                currentTarget ?: pendingTarget
            )
        }
        pageLoadTimeout = runnable
        mainHandler.postDelayed(runnable, PAGE_LOAD_TIMEOUT_MS)
    }

    private fun removePageLoadTimeout() {
        pageLoadTimeout?.let { mainHandler.removeCallbacks(it) }
        pageLoadTimeout = null
    }

    private fun retryLastTarget() {
        val target = pendingTarget ?: currentTarget
        if (target == null) {
            showSetup(null)
            return
        }
        hideError()
        connectTo(target)
    }

    private fun cancelConnection() {
        val failedOrigin = pendingTarget?.origin
        abortPendingConnection()
        if (!isSetupVisible && currentTarget == null) {
            showSetup(failedOrigin)
        }
    }

    private fun abortPendingConnection() {
        if (binding.loading.root.visibility != View.VISIBLE) return
        connectGeneration++
        connectJob?.cancel()
        connectJob = null
        pendingTarget = null
        awaitingPageLoad = false
        removePageLoadTimeout()
        webView?.stopLoading()
        hideLoading()
    }

    private fun showSetup(prefill: String?) {
        abortPendingConnection()
        isSetupVisible = true
        binding.toolbar.visibility = View.GONE
        binding.error.root.visibility = View.GONE
        binding.loading.root.visibility = View.GONE
        binding.setup.root.visibility = View.VISIBLE

        binding.setup.closeButton.visibility =
            if (currentTarget != null && webView != null) View.VISIBLE else View.GONE
        binding.setup.forgetButton.visibility =
            if (preferences.serverOrigin != null) View.VISIBLE else View.GONE

        val text = prefill?.takeIf { it.isNotBlank() }
            ?: currentTarget?.origin
            ?: preferences.serverOrigin
            ?: ""
        binding.setup.serverUrlInput.setText(text)
        binding.setup.serverUrlInput.setSelection(text.length)
        binding.setup.serverUrlInput.error = null
        binding.setup.inviteInput.setText(pendingInviteCode.orEmpty())
        binding.setup.inviteInput.error = null
        if (webView != null) pauseWebView()
    }

    private fun hideSetup() {
        if (!isSetupVisible) return
        isSetupVisible = false
        binding.setup.root.visibility = View.GONE
        if (currentTarget != null) binding.toolbar.visibility = View.VISIBLE
        resumeWebView()
    }

    private fun hideLoading() {
        binding.loading.root.visibility = View.GONE
    }

    private fun hideError() {
        binding.error.root.visibility = View.GONE
    }

    private fun pauseWebView() {
        if (webViewPaused) return
        webViewPaused = true
        isVideoPlaying = false
        // WebView.onPause() does not pause HTML5 media. Pause page media before
        // backgrounding so Home, screen lock, the scanner, and permission
        // dialogs do not leave audio/video running behind the lock screen.
        webView?.evaluateJavascript(PAUSE_MEDIA_SCRIPT, null)
        webView?.onPause()
        webView?.pauseTimers()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun resumeWebView() {
        if (!isResumed) return
        if (!webViewPaused) return
        webViewPaused = false
        webView?.onResume()
        webView?.resumeTimers()
    }

    private fun goHome() {
        val target = currentTarget ?: return
        abortPendingConnection()
        hideError()
        hideSetup()
        binding.loading.root.visibility = View.VISIBLE
        binding.loading.loadingHost.text = target.hostPort
        ensureWebView()
        mainFrameFailed = false
        pageHadHttpError = false
        awaitingPageLoad = true
        removePageLoadTimeout()
        webView?.loadUrl("${target.origin}/")
    }

    private fun reconnect() {
        val target = currentTarget
        if (target == null) {
            showSetup(preferences.serverOrigin)
            return
        }
        hideError()
        connectTo(
            ServerTarget(
                origin = target.origin,
                host = target.host,
                port = target.port,
                isPairing = false,
                loadUrl = "${target.origin}/"
            )
        )
    }

    private fun handleBack() {
        when {
            customView != null -> exitFullscreen()
            binding.loading.root.visibility == View.VISIBLE -> cancelConnection()
            binding.error.root.visibility == View.VISIBLE ->
                showSetup(pendingTarget?.origin ?: currentTarget?.origin ?: preferences.serverOrigin)
            isSetupVisible -> {
                if (currentTarget != null) hideSetup() else finish()
            }
            webView?.canGoBack() == true -> webView?.goBack()
            else -> finish()
        }
    }

    private fun enterFullscreen(view: View, callback: WebChromeClient.CustomViewCallback) {
        if (customView != null) {
            callback.onCustomViewHidden()
            return
        }
        customView = view
        customViewCallback = callback
        binding.fullscreenContainer.addView(
            view,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        binding.fullscreenContainer.visibility = View.VISIBLE
        binding.fullscreenContainer.bringToFront()

        previousOrientation = requestedOrientation
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR

        WindowCompat.getInsetsController(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun restoreFromFullscreen() {
        val view = customView ?: return
        customView = null
        customViewCallback = null
        binding.fullscreenContainer.removeView(view)
        binding.fullscreenContainer.visibility = View.GONE
        requestedOrientation = previousOrientation
        previousOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        WindowCompat.getInsetsController(window, window.decorView)
            .show(WindowInsetsCompat.Type.systemBars())
        if (!isVideoPlaying) {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    private fun exitFullscreen() {
        if (customView == null) return
        webView?.evaluateJavascript(
            "(function(){if(document.fullscreenElement){document.exitFullscreen();}" +
                "else if(document.webkitFullscreenElement){document.webkitExitFullscreen();}})()",
            null
        )
        mainHandler.postDelayed({
            if (customView != null) {
                val callback = customViewCallback
                restoreFromFullscreen()
                try {
                    callback?.onCustomViewHidden()
                } catch (_: Exception) {
                    // The WebView may already have ended the fullscreen session.
                }
            }
        }, 600L)
    }

    private fun requestCameraAndScan() {
        abortPendingConnection()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            launchScanner()
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    private fun launchScanner() {
        val options = ScanOptions()
            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setPrompt(getString(R.string.scan_prompt))
            .setBeepEnabled(false)
            .setOrientationLocked(false)
            .setBarcodeImageEnabled(false)
        scanLauncher.launch(options)
    }

    private fun pasteFromClipboard() {
        val clipboard = getSystemService(ClipboardManager::class.java)
        val clip = clipboard?.primaryClip
        if (clip == null || clip.itemCount == 0) {
            Toast.makeText(this, R.string.clipboard_empty, Toast.LENGTH_SHORT).show()
            return
        }
        val text = clip.getItemAt(0).coerceToText(this)?.toString()?.trim().orEmpty()
        if (text.isEmpty()) {
            Toast.makeText(this, R.string.clipboard_empty, Toast.LENGTH_SHORT).show()
            return
        }
        binding.setup.serverUrlInput.setText(text)
        binding.setup.serverUrlInput.setSelection(text.length)
        binding.setup.serverUrlInput.requestFocus()
    }

    private fun hideKeyboard() {
        val manager = getSystemService(InputMethodManager::class.java) ?: return
        val token = currentFocus?.windowToken
            ?: binding.setup.serverUrlInput.windowToken
            ?: return
        manager.hideSoftInputFromWindow(token, 0)
    }

    private fun showPairingHelp() {
        AlertDialog.Builder(this)
            .setTitle(R.string.pairing_help_title)
            .setMessage(R.string.pairing_help_message)
            .setPositiveButton(R.string.pairing_help_scan) { _, _ -> requestCameraAndScan() }
            .setNegativeButton(R.string.close, null)
            .show()
    }

    private fun showAbout() {
        AlertDialog.Builder(this)
            .setTitle(R.string.about_title)
            .setMessage(getString(R.string.about_message, BuildConfig.VERSION_NAME))
            .setPositiveButton(R.string.close, null)
            .show()
    }

    private fun showCameraPermissionDialog() {
        AlertDialog.Builder(this)
            .setTitle(R.string.camera_permission_title)
            .setMessage(R.string.camera_permission_message)
            .setPositiveButton(R.string.camera_permission_settings) { _, _ ->
                val intent = Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName")
                )
                try {
                    startActivity(intent)
                } catch (_: ActivityNotFoundException) {
                    Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
                }
            }
            .setNegativeButton(R.string.camera_permission_paste) { _, _ ->
                showSetup(
                    pendingTarget?.origin
                        ?: currentTarget?.origin
                        ?: preferences.serverOrigin
                )
                pasteFromClipboard()
            }
            .setNeutralButton(R.string.close, null)
            .show()
    }

    private fun confirmForgetServer() {
        val origin = preferences.serverOrigin ?: return
        AlertDialog.Builder(this)
            .setTitle(R.string.forget_title)
            .setMessage(getString(R.string.forget_message, origin.substringAfter("://")))
            .setPositiveButton(R.string.forget_confirm) { _, _ -> forgetServer() }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun forgetServer() {
        // This is an explicit local reset. Remove every cookie that belongs to
        // the WebView profile, including the HttpOnly session cookie, then flush.
        val origin = preferences.serverOrigin
        CookieManager.getInstance().removeAllCookies {
            CookieManager.getInstance().flush()
        }
        if (!origin.isNullOrBlank()) SessionClient.clearSessionCookie(origin)
        pendingAuthNonce = null
        pendingInviteCode = null
        signedInEmail = null
        authInProgress = false
        authAttemptStore.clear()
        preferences.serverOrigin = null

        connectGeneration++
        connectJob?.cancel()
        connectJob = null
        pendingTarget = null
        currentTarget = null
        awaitingPageLoad = false
        removePageLoadTimeout()
        popupWebViews.toList().forEach { destroyPopup(it) }
        webView?.let { view ->
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
        }
        webView = null
        webViewPaused = false
        binding.webContainer.removeAllViews()
        binding.fullscreenContainer.removeAllViews()
        customView = null
        customViewCallback = null
        supportActionBar?.subtitle = null
        showSetup(null)
        Toast.makeText(this, R.string.forget_done, Toast.LENGTH_SHORT).show()
    }

    private fun parseErrorString(reason: ParseError): Int {
        return when (reason) {
            ParseError.EMPTY -> R.string.parse_error_empty
            ParseError.INVALID_URL -> R.string.parse_error_invalid_url
            ParseError.UNSUPPORTED_SCHEME -> R.string.parse_error_unsupported_scheme
            ParseError.USERINFO -> R.string.parse_error_userinfo
            ParseError.PATH -> R.string.parse_error_path
            ParseError.LOOPBACK -> R.string.parse_error_loopback
            ParseError.CLEARTEXT -> R.string.parse_error_cleartext
            ParseError.INVALID_HOST -> R.string.parse_error_invalid_host
            ParseError.PAIR_CODE -> R.string.parse_error_pair_code
            ParseError.PAIR_CODE_WITHOUT_SERVER -> R.string.parse_error_pair_without_server
            ParseError.INVITE_CODE -> R.string.auth_invite_invalid
            ParseError.INVITE_CODE_WITHOUT_SERVER -> R.string.auth_invite_without_server
        }
    }

    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        menuInflater.inflate(R.menu.main_menu, menu)
        return true
    }

    override fun onPrepareOptionsMenu(menu: Menu): Boolean {
        val hasTarget = currentTarget != null
        menu.findItem(R.id.action_reconnect)?.isEnabled = hasTarget
        menu.findItem(R.id.action_open_browser)?.isEnabled = hasTarget
        menu.findItem(R.id.action_sign_in)?.isEnabled = true
        menu.findItem(R.id.action_sign_out)?.isEnabled = hasTarget
        menu.findItem(R.id.action_switch_account)?.isEnabled = hasTarget
        return super.onPrepareOptionsMenu(menu)
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        return when (item.itemId) {
            R.id.action_reconnect -> {
                reconnect()
                true
            }
            R.id.action_change_server -> {
                showSetup(currentTarget?.origin ?: preferences.serverOrigin)
                true
            }
            R.id.action_sign_in -> {
                startOAuth()
                true
            }
            R.id.action_sign_out -> {
                signOut()
                true
            }
            R.id.action_switch_account -> {
                signOut()
                startOAuth()
                true
            }
            R.id.action_scan_invite -> {
                requestCameraAndScan()
                true
            }
            R.id.action_open_browser -> {
                currentTarget?.let { openExternally(Uri.parse("${it.origin}/")) }
                true
            }
            R.id.action_about -> {
                showAbout()
                true
            }
            else -> super.onOptionsItemSelected(item)
        }
    }

    override fun onResume() {
        super.onResume()
        isResumed = true
        if (authInProgress && System.currentTimeMillis() - authStartedAt > 20_000L) {
            // The browser was closed without returning a callback. Allow a retry.
            authInProgress = false
            pendingAuthNonce = null
            authAttemptStore.clear()
        }
        if (!isSetupVisible) resumeWebView()
        if (currentTarget != null && !isSetupVisible) refreshAccountState()
        if (customView != null) {
            WindowCompat.getInsetsController(window, window.decorView).apply {
                hide(WindowInsetsCompat.Type.systemBars())
                systemBarsBehavior =
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        }
    }

    override fun onPause() {
        isResumed = false
        pauseWebView()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onStop() {
        CookieManager.getInstance().flush()
        super.onStop()
    }

    override fun onDestroy() {
        connectGeneration++
        connectJob?.cancel()
        mainHandler.removeCallbacksAndMessages(null)
        customView?.let { binding.fullscreenContainer.removeView(it) }
        customView = null
        customViewCallback = null
        popupWebViews.toList().forEach { destroyPopup(it) }
        webView?.let { view ->
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
        }
        webView = null
        CookieManager.getInstance().flush()
        super.onDestroy()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // configChanges keeps the WebView, fullscreen surface, and playback alive.
    }

    inner class VideoPlaybackBridge {
        @JavascriptInterface
        fun startGoogleSignIn(inviteCode: String?) {
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (!isTrustedBridgePage()) return@runOnUiThread
                startOAuth(inviteCode?.takeIf { it.isNotBlank() })
            }
        }

        @JavascriptInterface
        fun setVideoPlaying(playing: Boolean) {
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (!isTrustedBridgePage()) {
                    isVideoPlaying = false
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    return@runOnUiThread
                }
                isVideoPlaying = playing
                if (playing) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
            }
        }
    }

    private companion object {
        const val PAGE_LOAD_TIMEOUT_MS = 30_000L

        const val PAUSE_MEDIA_SCRIPT =
            "(function(){try{var m=document.querySelectorAll('video,audio');" +
                "for(var i=0;i<m.length;i++){if(!m[i].paused)m[i].pause();}}catch(e){}})()"

        val PLAYBACK_BRIDGE_SCRIPT = """
            (function() {
              if (window.__errorrTubeAndroidPlaybackBridge) return;
              window.__errorrTubeAndroidPlaybackBridge = true;
              function update() {
                var playing = false;
                try {
                  var videos = document.querySelectorAll('video');
                  for (var i = 0; i < videos.length; i++) {
                    var v = videos[i];
                    if (!v.paused && !v.ended && v.readyState > 2) {
                      playing = true;
                      break;
                    }
                  }
                } catch (e) {}
                try { ErrorrTubeAndroid.setVideoPlaying(playing); } catch (e) {}
              }
              ['play','playing','pause','ended','emptied','waiting','stalled','seeking','seeked','abort']
                .forEach(function(name) {
                  document.addEventListener(name, function() { setTimeout(update, 0); }, true);
                });
              document.addEventListener('visibilitychange', function() {
                if (document.hidden) setTimeout(update, 0);
              });
              update();
            })();
        """.trimIndent()
    }
}
