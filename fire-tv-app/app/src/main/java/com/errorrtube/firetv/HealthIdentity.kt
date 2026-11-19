package com.errorrtube.firetv

import org.json.JSONObject

/**
 * Strict server identity check.
 *
 * A generic `{ "healthy": true }` response from any HTTP service must never be
 * accepted as an errorrTube host: the WebView would then receive the privileged
 * bridge and the user's session cookie. The identity is the exact application
 * name advertised by the errorrTube server.
 */
object HealthIdentity {
    const val EXPECTED_APP = "errorrTube"

    /**
     * @param statusCode HTTP response code
     * @param body response body (already size-limited by the caller)
     * @return the health verdict for this response
     */
    fun evaluate(statusCode: Int, body: String): HealthResult {
        if (statusCode == 401 || statusCode == 403) {
            return HealthResult.NeedsSignIn(statusCode)
        }
        // Cloudflare Access / reverse proxies commonly answer /api/health with
        // a redirect to their sign-in page. The WebView can follow that flow,
        // so treat it as "needs sign-in" rather than a foreign application.
        if (statusCode == 301 || statusCode == 302 || statusCode == 303 ||
            statusCode == 307 || statusCode == 308
        ) {
            return HealthResult.NeedsSignIn(statusCode)
        }
        if (statusCode !in 200..299) {
            if (statusCode in 400..599) return HealthResult.HttpError(statusCode)
            // A 3xx that is not a navigation redirect (for example 304) cannot
            // prove the server identity.
            return HealthResult.WrongApp(statusCode)
        }

        val json = try {
            JSONObject(body)
        } catch (_: Exception) {
            return HealthResult.WrongApp(statusCode)
        }

        if (json.optString("app") != EXPECTED_APP) {
            // `healthy: true` alone, or any other app name, is not identity.
            return HealthResult.WrongApp(statusCode)
        }

        val status = json.optString("status")
        if (status.isNotEmpty() && status != "healthy") {
            return HealthResult.HttpError(statusCode)
        }

        return HealthResult.Ok
    }
}
