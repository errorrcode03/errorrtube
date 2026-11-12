package com.errorrtube.app

import android.content.Context

/**
 * Stores only the last successfully contacted server origin.
 *
 * Pairing credentials stay in the WebView's HttpOnly cookie store. No token,
 * Google credential, API key, or admin secret is written here.
 */
class ServerPreferences(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    var serverOrigin: String?
        get() {
            val value = prefs.getString(KEY_SERVER_ORIGIN, null)?.trim()
            return if (value.isNullOrEmpty()) null else value
        }
        set(value) {
            if (value.isNullOrBlank()) {
                prefs.edit().remove(KEY_SERVER_ORIGIN).apply()
            } else {
                prefs.edit().putString(KEY_SERVER_ORIGIN, value).apply()
            }
        }

    private companion object {
        const val PREFS_NAME = "errorrtube_settings"
        const val KEY_SERVER_ORIGIN = "server_origin"
    }
}
