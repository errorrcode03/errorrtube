package com.errorrtube.app

import java.net.URI
import java.net.URLDecoder
import java.util.Locale

/**
 * Pure URL helpers for the Android OAuth handoff.
 *
 * Google refuses OAuth inside an embedded WebView, so the app opens the
 * server's /api/auth/google entry in the system browser with client=android.
 * The server then returns through errorrtube://auth/callback with either a
 * short-lived, single-use handoff code or a user-facing error message.
 *
 * These helpers deliberately contain no Android framework dependencies so the
 * invite-preservation and deep-link rules can be unit tested.
 */
sealed class AuthCallback {
    data class Handoff(val code: String) : AuthCallback()
    data class Error(val message: String) : AuthCallback()
    object Ignore : AuthCallback()
}

object AndroidAuth {
    const val CALLBACK_SCHEME = "errorrtube"
    const val CALLBACK_HOST = "auth"
    const val CALLBACK_PATH = "/callback"

    private val HANDOFF_CODE = Regex("^[A-Za-z0-9_-]{16,256}$")

    /**
     * Returns a copy of an errorrTube Google-auth entry URL with
     * client=android. The invite parameter and every other query parameter are
     * preserved exactly as the website supplied them.
     *
     * Returns null when [rawUrl] is not the server's auth entry or a Google
     * accounts URL, so callers can leave ordinary navigation alone.
     */
    fun prepareOAuthUrl(rawUrl: String): String? {
        val uri = parseUri(rawUrl) ?: return null
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (!uri.userInfo.isNullOrEmpty()) return null

        if (isGoogleAccountsHost(uri.host)) return rawUrl

        val path = uri.path.orEmpty()
        if (path != "/api/auth/google" && path != "/api/auth/google/") return null

        val hashIndex = rawUrl.indexOf('#')
        val beforeHash = if (hashIndex >= 0) rawUrl.substring(0, hashIndex) else rawUrl
        val hash = if (hashIndex >= 0) rawUrl.substring(hashIndex) else ""
        val queryIndex = beforeHash.indexOf('?')
        val base = if (queryIndex >= 0) beforeHash.substring(0, queryIndex) else beforeHash
        val rawQuery = if (queryIndex >= 0) beforeHash.substring(queryIndex + 1) else ""

        val params = if (rawQuery.isEmpty()) {
            mutableListOf()
        } else {
            rawQuery.split('&')
                .filter { it.isNotEmpty() }
                .filterNot { queryKey(it).equals("client", ignoreCase = true) }
                .toMutableList()
        }
        params.add("client=android")

        return "$base?${params.joinToString("&")}$hash"
    }

    fun isGoogleAccountsHost(rawHost: String?): Boolean {
        val host = rawHost?.lowercase(Locale.US) ?: return false
        return host == "accounts.google.com" || host.endsWith(".google.com")
    }

    fun parseCallback(rawUrl: String?): AuthCallback {
        if (rawUrl.isNullOrBlank()) return AuthCallback.Ignore
        val uri = parseUri(rawUrl) ?: return AuthCallback.Ignore
        if (!uri.scheme.equals(CALLBACK_SCHEME, ignoreCase = true)) return AuthCallback.Ignore
        if (!uri.host.equals(CALLBACK_HOST, ignoreCase = true)) return AuthCallback.Ignore
        if (!uri.path.equals(CALLBACK_PATH, ignoreCase = true)) return AuthCallback.Ignore

        val error = queryParameter(uri.rawQuery, "error")
        if (!error.isNullOrBlank()) {
            return AuthCallback.Error(error)
        }

        val handoff = queryParameter(uri.rawQuery, "handoff")
        if (!handoff.isNullOrBlank()) {
            return if (HANDOFF_CODE.matches(handoff)) {
                AuthCallback.Handoff(handoff)
            } else {
                AuthCallback.Error("The sign-in return link was invalid. Please sign in again.")
            }
        }

        return AuthCallback.Error("Sign-in did not return a usable handoff code. Please try again.")
    }

    /**
     * Builds the normal Android sign-in entry for manual retries. Invite codes
     * are optional and are forwarded when the app saw one in the original URL.
     */
    fun authEntryUrl(origin: String, inviteCode: String? = null): String {
        val base = "${origin.trimEnd('/')}/api/auth/google"
        val params = mutableListOf("client=android")
        if (!inviteCode.isNullOrBlank()) {
            params.add("invite=${encodeQueryValue(inviteCode.trim())}")
        }
        return "$base?${params.joinToString("&")}"
    }

    private fun parseUri(rawUrl: String): URI? {
        return try {
            URI(rawUrl)
        } catch (_: Exception) {
            null
        }
    }

    private fun queryKey(part: String): String {
        val equals = part.indexOf('=')
        return decode(if (equals >= 0) part.substring(0, equals) else part)
    }

    private fun queryParameter(rawQuery: String?, name: String): String? {
        if (rawQuery.isNullOrEmpty()) return null
        for (part in rawQuery.split('&')) {
            val equals = part.indexOf('=')
            if (equals < 0) continue
            if (!queryKey(part).equals(name, ignoreCase = true)) continue
            return decode(part.substring(equals + 1))
        }
        return null
    }

    private fun decode(value: String): String {
        return try {
            URLDecoder.decode(value, "UTF-8")
        } catch (_: Exception) {
            value
        }
    }

    private fun encodeQueryValue(value: String): String {
        return java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")
    }
}
