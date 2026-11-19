package com.errorrtube.firetv

import org.json.JSONObject

/**
 * A single in-flight Fire TV sign-in attempt. Only the server origin, the
 * single-use login nonce, and the optional invitation are persisted so a
 * callback can be completed after Fire OS recreates or kills the activity.
 *
 * The one-time handoff code and the session token are deliberately never
 * written here; they only live in the callback URL and native HTTP response.
 */
data class PendingAuthAttempt(
    val origin: String,
    val nonce: String,
    val inviteCode: String?,
    val createdAt: Long,
    val expiresAt: Long
) {
    fun isExpired(now: Long = System.currentTimeMillis()): Boolean = now >= expiresAt
}

object PendingAuthAttemptCodec {
    /** Long enough for browser / account chooser interaction, short enough to limit exposure. */
    const val DEFAULT_TTL_MS = 15 * 60 * 1000L
    private const val VERSION = 1

    fun create(
        origin: String,
        nonce: String,
        inviteCode: String?,
        now: Long = System.currentTimeMillis(),
        ttlMs: Long = DEFAULT_TTL_MS
    ): PendingAuthAttempt? {
        if (!FireTvAuth.isValidNonce(nonce)) return null
        if (ttlMs <= 0) return null
        val canonicalOrigin = canonicalOrigin(origin) ?: return null
        val normalizedInvite = FireTvAuth.normalizeInviteInput(inviteCode)
        return PendingAuthAttempt(
            origin = canonicalOrigin,
            nonce = nonce,
            inviteCode = normalizedInvite,
            createdAt = now,
            expiresAt = now + ttlMs
        )
    }

    fun encode(attempt: PendingAuthAttempt): String {
        return JSONObject()
            .put("v", VERSION)
            .put("origin", attempt.origin)
            .put("nonce", attempt.nonce)
            .put("invite", attempt.inviteCode ?: JSONObject.NULL)
            .put("createdAt", attempt.createdAt)
            .put("expiresAt", attempt.expiresAt)
            .toString()
    }

    fun decode(raw: String?): PendingAuthAttempt? {
        if (raw.isNullOrBlank()) return null
        val json = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return null
        }
        if (json.optInt("v", 0) != VERSION) return null

        val origin = json.optString("origin").trim()
        val nonce = json.optString("nonce").trim()
        val invite = if (json.isNull("invite")) null else json.optString("invite").trim().takeIf { it.isNotEmpty() }
        val createdAt = json.optLong("createdAt", -1L)
        val expiresAt = json.optLong("expiresAt", -1L)
        if (createdAt <= 0L || expiresAt <= createdAt) return null
        if (expiresAt - createdAt > DEFAULT_TTL_MS + 60_000L) return null

        val canonicalOrigin = canonicalOrigin(origin) ?: return null
        if (!FireTvAuth.isValidNonce(nonce)) return null
        if (invite != null && FireTvAuth.normalizeInviteInput(invite) != invite) return null

        return PendingAuthAttempt(
            origin = canonicalOrigin,
            nonce = nonce,
            inviteCode = invite,
            createdAt = createdAt,
            expiresAt = expiresAt
        )
    }

    /**
     * Rebuilds the exact validated server target saved with the attempt. The
     * invitation is restored for the retry flow, while the initial page stays
     * on the server root so no one-time value is exposed in a URL.
     */
    fun restoreTarget(attempt: PendingAuthAttempt, fallbackOrigin: String? = null): ServerTarget? {
        val parsed = ServerTargetParser.parse(attempt.origin, fallbackOrigin) as? ParseResult.Success
            ?: return null
        return parsed.target.copy(
            isPairing = false,
            loadUrl = "${parsed.target.origin}/",
            inviteCode = attempt.inviteCode
        )
    }

    private fun canonicalOrigin(raw: String): String? {
        val parsed = ServerTargetParser.parse(raw.trim(), null) as? ParseResult.Success ?: return null
        return parsed.target.origin
    }
}
