package com.errorrtube.firetv

import android.content.Context

/**
 * Persists the minimal state needed to finish a sign-in after Fire OS stops or
 * recreates the activity while the external browser is open.
 *
 * Writes use commit() so the attempt is on disk before the Custom Tab / browser
 * is launched. Handoff codes and session tokens are never stored here.
 */
class AuthAttemptStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun save(attempt: PendingAuthAttempt): Boolean {
        return prefs.edit()
            .putString(KEY_ATTEMPT, PendingAuthAttemptCodec.encode(attempt))
            .commit()
    }

    fun load(now: Long = System.currentTimeMillis()): PendingAuthAttempt? {
        val raw = prefs.getString(KEY_ATTEMPT, null) ?: return null
        val attempt = PendingAuthAttemptCodec.decode(raw)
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
        const val PREFS_NAME = "errorrtube_firetv_auth_attempt"
        const val KEY_ATTEMPT = "pending_sign_in_attempt"
    }
}
