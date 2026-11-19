package com.errorrtube.app

import android.content.Context
import org.json.JSONObject

/**
 * A single in-flight Android sign-in attempt. Only the server origin, the
 * single-use login nonce, and an optional invitation are persisted so a
 * callback can still be completed after Android recreates or kills the
 * activity while the external browser is open.
 *
 * The one-time handoff code and the session cookie are deliberately never
 * stored here; they only live in the callback URL and native HTTP response.
 */
data class PendingAndroidAuth(
    val origin: String,
    val nonce: String,
    val inviteCode: String?,
    val createdAt: Long,
    val expiresAt: Long
) {
    fun isExpired(now: Long = System.currentTimeMillis()): Boolean = now >= expiresAt
}

object PendingAndroidAuthCodec {
    /** Long enough for Google account selection, short enough to limit exposure. */
    const val DEFAULT_TTL_MS = 15 * 60 * 1000L
    private const val VERSION = 1

    fun create(
        origin: String,
        nonce: String,
        inviteCode: String?,
        now: Long = System.currentTimeMillis(),
        ttlMs: Long = DEFAULT_TTL_MS
    ): PendingAndroidAuth? {
        if (!AndroidAuth.isValidNonce(nonce)) return null
        if (ttlMs <= 0L) return null
        val target = ServerTargetParser.parse(origin.trim(), null) as? ParseResult.Success ?: return null
        val normalizedInvite = AndroidAuth.normalizeInviteInput(inviteCode)
        return PendingAndroidAuth(
            origin = target.target.origin,
            nonce = nonce,
            inviteCode = normalizedInvite,
            createdAt = now,
            expiresAt = now + ttlMs
        )
    }

    fun encode(attempt: PendingAndroidAuth): String {
        return JSONObject()
            .put("v", VERSION)
            .put("origin", attempt.origin)
            .put("nonce", attempt.nonce)
            .put("invite", attempt.inviteCode ?: JSONObject.NULL)
            .put("createdAt", attempt.createdAt)
            .put("expiresAt", attempt.expiresAt)
            .toString()
    }

    fun decode(raw: String?): PendingAndroidAuth? {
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
        if (!AndroidAuth.isValidNonce(nonce)) return null
        if (invite != null && AndroidAuth.normalizeInviteInput(invite) != invite) return null

        val target = ServerTargetParser.parse(origin, null) as? ParseResult.Success ?: return null
        return PendingAndroidAuth(
            origin = target.target.origin,
            nonce = nonce,
            inviteCode = invite,
            createdAt = createdAt,
            expiresAt = expiresAt
        )
    }

    fun restoreTarget(attempt: PendingAndroidAuth): ServerTarget? {
        val parsed = ServerTargetParser.parse(attempt.origin, null) as? ParseResult.Success ?: return null
        return parsed.target.copy(
            isPairing = false,
            loadUrl = "${parsed.target.origin}/",
            inviteCode = attempt.inviteCode
        )
    }
}

class AuthAttemptStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun save(attempt: PendingAndroidAuth): Boolean {
        // commit() ensures the nonce is on disk before the browser opens.
        return prefs.edit()
            .putString(KEY_ATTEMPT, PendingAndroidAuthCodec.encode(attempt))
            .commit()
    }

    fun load(now: Long = System.currentTimeMillis()): PendingAndroidAuth? {
        val raw = prefs.getString(KEY_ATTEMPT, null) ?: return null
        val attempt = PendingAndroidAuthCodec.decode(raw)
        if (attempt == null || attempt.isExpired(now)) {
            clear()
            return null
        }
        return attempt
    }

    fun clear() {
        prefs.edit().remove(KEY_ATTEMPT).commit()
    }

    companion object {
        const val PREFS_NAME = "errorrtube_auth_attempt"
        const val KEY_ATTEMPT = "pending_sign_in_attempt"
    }
}
