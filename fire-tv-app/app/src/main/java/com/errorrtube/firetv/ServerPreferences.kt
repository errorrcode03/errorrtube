package com.errorrtube.firetv

import android.content.Context

/**
 * Stores the last successfully contacted server origin for Fire TV.
 * Defaults to production https://errorrtube.in.
 */
class ServerPreferences(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    var serverOrigin: String?
        get() {
            val value = prefs.getString(KEY_SERVER_ORIGIN, DEFAULT_ORIGIN)?.trim()
            return if (value.isNullOrEmpty()) DEFAULT_ORIGIN else value
        }
        set(value) {
            if (value.isNullOrBlank()) {
                prefs.edit().remove(KEY_SERVER_ORIGIN).apply()
            } else {
                prefs.edit().putString(KEY_SERVER_ORIGIN, value).apply()
            }
        }

    companion object {
        const val PREFS_NAME = "errorrtube_firetv_settings"
        const val KEY_SERVER_ORIGIN = "server_origin"
        const val DEFAULT_ORIGIN = "https://errorrtube.in"
    }
}
