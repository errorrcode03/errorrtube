package com.errorrtube.firetv

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale

/**
 * Pure helpers for the direct Google sign-in flow on Amazon Fire TV.
 *
 * Uses the system browser / Custom Tabs (with ACTION_VIEW fallback).
 * Receives a short-lived, single-use handoff code through the TV app deep link:
 * errorrtubetv://auth/callback?handoff=...&app_nonce=...
 */
object FireTvAuth {
    const val primaryScheme = "errorrtubetv"
    const val fallbackScheme = "errorrtube"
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

    enum class CallbackFailureReason {
        MISSING_ATTEMPT,
        EXPIRED_ATTEMPT,
        INVALID_NONCE,
        INVALID_CALLBACK,
        MALFORMED_HANDOFF
    }

    sealed class CallbackOutcome {
        data class Success(
            val attempt: PendingAuthAttempt,
            val handoffCode: String
        ) : CallbackOutcome()

        data class Cancelled(
            val message: String,
            val errorCode: String? = null
        ) : CallbackOutcome()

        data class Retryable(
            val message: String,
            val reason: CallbackFailureReason
        ) : CallbackOutcome()
    }

    fun newNonce(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    fun isValidNonce(value: String?): Boolean =
        value != null && NONCE_PATTERN.matches(value)

    /**
     * Builds the server OAuth start URL for the Fire TV client flow.
     */
    fun buildLoginUrl(origin: String, inviteCode: String?, nonce: String, purpose: String? = null): String {
        require(isValidNonce(nonce)) { "A valid login nonce is required" }
        val base = origin.trim().trimEnd('/')
        val uri = URI(base)
        require(uri.scheme == "http" || uri.scheme == "https") { "Invalid server origin" }
        require(uri.host != null) { "Invalid server origin" }

        val params = linkedMapOf(
            "client" to "firetv",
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
     * Binds an incoming callback to the persisted sign-in attempt that started
     * it. A callback is only usable when the saved attempt exists, has not
     * expired, and contains the same app nonce that the server echoed back.
     */
    fun evaluateCallback(
        callbackUrl: String?,
        attempt: PendingAuthAttempt?,
        now: Long = System.currentTimeMillis()
    ): CallbackOutcome {
        val callback = parseCallbackUrl(callbackUrl)
            ?: return CallbackOutcome.Retryable(
                "This is not a valid errorrTube TV sign-in link. Start sign-in again from this TV.",
                CallbackFailureReason.INVALID_CALLBACK
            )

        if (attempt == null) {
            return CallbackOutcome.Retryable(
                "The sign-in attempt was not found on this TV. Start sign-in again.",
                CallbackFailureReason.MISSING_ATTEMPT
            )
        }
        if (attempt.isExpired(now)) {
            return CallbackOutcome.Retryable(
                "This sign-in attempt expired. Start sign-in again from this TV.",
                CallbackFailureReason.EXPIRED_ATTEMPT
            )
        }
        if (!noncesMatch(attempt.nonce, callback.appNonce)) {
            return CallbackOutcome.Retryable(
                "The sign-in response did not match this TV. Start sign-in again.",
                CallbackFailureReason.INVALID_NONCE
            )
        }

        if (callback.errorCode == "INVALID_HANDOFF") {
            return CallbackOutcome.Retryable(
                callback.errorMessage ?: "The sign-in response was malformed. Please try again.",
                CallbackFailureReason.MALFORMED_HANDOFF
            )
        }
        if (!callback.isSuccess) {
            return CallbackOutcome.Cancelled(
                callback.errorMessage ?: "Sign-in was cancelled or failed. Please try again.",
                callback.errorCode
            )
        }

        val handoffCode = callback.handoffCode
            ?: return CallbackOutcome.Retryable(
                "The sign-in response was malformed. Please try again.",
                CallbackFailureReason.MALFORMED_HANDOFF
            )
        return CallbackOutcome.Success(attempt, handoffCode)
    }

    fun noncesMatch(expected: String?, actual: String?): Boolean {
        if (!isValidNonce(expected) || !isValidNonce(actual)) return false
        val expectedValue = expected ?: return false
        val actualValue = actual ?: return false
        return MessageDigest.isEqual(
            expectedValue.toByteArray(Charsets.UTF_8),
            actualValue.toByteArray(Charsets.UTF_8)
        )
    }

    /**
     * Parses `errorrtubetv://auth/callback?...` or `errorrtube://auth/callback?...`.
     */
    fun parseCallbackUrl(raw: String?): Callback? {
        if (raw.isNullOrBlank()) return null
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != primaryScheme && scheme != fallbackScheme) return null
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

    fun normalizeInviteInput(raw: String?): String? {
        if (raw.isNullOrBlank()) return null
        val trimmed = raw.trim()
        if (INVITE_PATTERN.matches(trimmed)) return trimmed
        return try {
            val uri = URI(trimmed)
            val query = parseQuery(uri.rawQuery)
            val fromQuery = query["invite"]?.trim()
            if (fromQuery != null && INVITE_PATTERN.matches(fromQuery)) {
                return fromQuery
            }
            val fragment = parseQuery(uri.rawFragment)
            val fromFragment = fragment["invite"]?.trim()
            if (fromFragment != null && INVITE_PATTERN.matches(fromFragment)) {
                return fromFragment
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    private fun parseQuery(raw: String?): Map<String, String> {
        if (raw.isNullOrEmpty()) return emptyMap()
        val result = mutableMapOf<String, String>()
        for (part in raw.split('&')) {
            val idx = part.indexOf('=')
            if (idx <= 0) continue
            val key = decode(part.substring(0, idx))
            val value = decode(part.substring(idx + 1))
            if (key.isNotEmpty()) result[key] = value
        }
        return result
    }

    private fun decode(value: String): String = try {
        URLDecoder.decode(value, "UTF-8")
    } catch (_: Exception) {
        ""
    }
}
