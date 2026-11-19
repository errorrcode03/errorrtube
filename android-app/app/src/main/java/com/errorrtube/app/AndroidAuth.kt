package com.errorrtube.app

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.SecureRandom
import java.util.Locale

/**
 * Pure helpers for the direct Google sign-in flow.
 *
 * The app never embeds Google's consent page in a WebView. It opens the
 * server's OAuth entry point in the system browser / Custom Tabs and receives a
 * short-lived, single-use handoff code through an app deep link. A per-login
 * nonce binds the callback to the app instance that started the flow.
 */
object AndroidAuth {
    const val callbackScheme = "errorrtube"
    const val callbackHost = "auth"
    const val callbackPath = "/callback"

    private val NONCE_PATTERN = Regex("^[A-Za-z0-9_-]{16,128}$")
    private val HANDOFF_PATTERN = Regex("^[a-fA-F0-9]{32,128}$")
    private val INVITE_PATTERN = Regex("^[A-Za-z0-9_-]{8,160}$")

    data class Callback(
        val handoffCode: String?,
        val appNonce: String?,
        val errorMessage: String?,
        val errorCode: String?
    ) {
        val isSuccess: Boolean get() = !handoffCode.isNullOrEmpty() && errorMessage.isNullOrEmpty()
    }

    fun newNonce(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    fun isValidNonce(value: String?): Boolean =
        value != null && NONCE_PATTERN.matches(value)

    /**
     * Builds the server OAuth start URL for the Android authorization-code flow.
     * The invite code is carried to the server (server-side state stores it), not
     * to Google, and the nonce is echoed in the deep-link callback.
     */
    fun buildLoginUrl(origin: String, inviteCode: String?, nonce: String, purpose: String? = null): String {
        require(isValidNonce(nonce)) { "A valid login nonce is required" }
        val base = origin.trim().trimEnd('/')
        val uri = URI(base)
        require(uri.scheme == "http" || uri.scheme == "https") { "Invalid server origin" }
        require(uri.host != null) { "Invalid server origin" }

        val params = linkedMapOf(
            "client" to "android",
            "app_nonce" to nonce
        )
        normalizeInviteInput(inviteCode)?.let { params["invite"] = it }
        if (purpose == "library") params["purpose"] = "library"

        val query = params.entries.joinToString("&") { (key, value) ->
            "$key=${URLEncoder.encode(value, "UTF-8")}"
        }
        return "$base/api/auth/google?$query"
    }

    fun isCallbackUrl(raw: String?): Boolean = parseCallbackUrl(raw) != null

    /**
     * Parses `errorrtube://auth/callback?...`. Returns null for any unrelated
     * URI so the activity's normal navigation handling remains in control.
     */
    fun parseCallbackUrl(raw: String?): Callback? {
        if (raw.isNullOrBlank()) return null
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != callbackScheme) return null
        if (!uri.host.equals(callbackHost, ignoreCase = true)) return null
        val path = uri.path.orEmpty().ifEmpty { "/" }
        if (!path.equals(callbackPath, ignoreCase = true)) return null

        val params = parseQuery(uri.rawQuery)
        val handoff = params["handoff"]?.trim()
        val nonce = params["app_nonce"]?.trim()
        val error = params["error"]?.trim()
        val code = params["code"]?.trim()
        if (handoff != null && handoff.isNotEmpty() && !HANDOFF_PATTERN.matches(handoff)) {
            return Callback(null, nonce, "The sign-in response was malformed. Please try again.", "INVALID_HANDOFF")
        }
        return Callback(
            handoffCode = handoff?.takeIf { it.isNotEmpty() },
            appNonce = nonce?.takeIf { it.isNotEmpty() },
            errorMessage = error?.takeIf { it.isNotEmpty() },
            errorCode = code?.takeIf { it.isNotEmpty() }
        )
    }

    /**
     * Accepts a raw invite code or a pasted invitation URL containing
     * `?invite=` / `#invite=`. Returns null when no plausible code is present.
     */
    fun normalizeInviteInput(value: String?): String? {
        val trimmed = value?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        if (INVITE_PATTERN.matches(trimmed)) return trimmed

        val candidates = mutableListOf<String>()
        try {
            val uri = URI(trimmed)
            candidates += parseQuery(uri.rawQuery)["invite"].orEmpty()
            val fragment = uri.rawFragment.orEmpty()
            val fragmentQuery = fragment.substringAfter('?', fragment)
            candidates += parseQuery(fragmentQuery)["invite"].orEmpty()
        } catch (_: Exception) {
            // Not a URL; fall through.
        }
        // Also accept a harmless "?invite=" or "#invite=" fragment pasted by itself.
        val marker = Regex("(?:[?&#]|^)invite=([^&#\\s]+)", RegexOption.IGNORE_CASE)
        marker.find(trimmed)?.groupValues?.getOrNull(1)?.let { candidates += it }

        return candidates
            .map { it.trim() }
            .firstOrNull { it.isNotEmpty() && INVITE_PATTERN.matches(it) }
    }

    fun inviteFromUrl(raw: String?): String? = normalizeInviteInput(raw)

    private fun parseQuery(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrEmpty()) return emptyMap()
        val result = mutableMapOf<String, String>()
        for (part in rawQuery.split('&')) {
            if (part.isEmpty()) continue
            val equals = part.indexOf('=')
            val key = if (equals >= 0) part.substring(0, equals) else part
            val value = if (equals >= 0) part.substring(equals + 1) else ""
            val decodedKey = decode(key)
            if (decodedKey.isNotEmpty()) result[decodedKey] = decode(value)
        }
        return result
    }

    private fun decode(value: String): String {
        return try {
            URLDecoder.decode(value, "UTF-8")
        } catch (_: Exception) {
            value
        }
    }
}
