package com.errorrtube.app

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * Native HTTP client for the Android sign-in handoff.
 *
 * The only credential that ever travels through the deep link is a short-lived,
 * single-use handoff code. The exchange response's HttpOnly session cookie is
 * written directly into the WebView's CookieManager by native code; it never
 * enters JavaScript, app preferences, logs, or the clipboard.
 */
object SessionClient {
    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 10_000
    private const val MAX_BODY_CHARS = 64 * 1024

    sealed class ExchangeResult {
        data class Success(
            val setCookie: String,
            val email: String?,
            val name: String?,
            val role: String?
        ) : ExchangeResult()

        data class Failure(
            val message: String,
            val statusCode: Int? = null
        ) : ExchangeResult()
    }

    data class SessionInfo(
        val isAuthenticated: Boolean,
        val email: String?,
        val role: String?,
        val libraryAvailable: Boolean
    )

    fun exchange(origin: String, handoffCode: String, appNonce: String): ExchangeResult {
        val body = JSONObject()
            .put("handoffCode", handoffCode)
            .put("appNonce", appNonce)
            .toString()

        val connection = try {
            URL(endpoint(origin, "/api/auth/handoff/exchange")).openConnection() as HttpURLConnection
        } catch (_: Exception) {
            return ExchangeResult.Failure("The server address is not valid.")
        }

        return try {
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("X-ErrorrTube-CSRF", "1")
            connection.setRequestProperty("User-Agent", "errorrTube-android/${BuildConfig.VERSION_NAME}")
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }

            val code = connection.responseCode
            val responseBody = readBody(if (code in 200..299) connection.inputStream else connection.errorStream)
            if (code !in 200..299) {
                val message = try {
                    JSONObject(responseBody).optString("error").ifBlank { "Sign-in exchange failed." }
                } catch (_: Exception) {
                    "Sign-in exchange failed."
                }
                return ExchangeResult.Failure(message, code)
            }

            val setCookie = findSessionCookie(connection)
                ?: return ExchangeResult.Failure("The server did not return a session cookie.", code)

            val json = try { JSONObject(responseBody) } catch (_: Exception) { JSONObject() }
            val account = json.optJSONObject("account")
            ExchangeResult.Success(
                setCookie = setCookie,
                email = account?.optString("email")?.takeIf { it.isNotBlank() },
                name = account?.optString("name")?.takeIf { it.isNotBlank() },
                role = account?.optString("role")?.takeIf { it.isNotBlank() }
            )
        } catch (err: IOException) {
            ExchangeResult.Failure("Could not reach the server to finish sign-in. Check the connection and try again.")
        } catch (_: Exception) {
            ExchangeResult.Failure("Sign-in could not be completed. Please try again.")
        } finally {
            connection.disconnect()
        }
    }

    fun logout(origin: String, cookieHeader: String?): Boolean {
        val connection = try {
            URL(endpoint(origin, "/api/auth/logout")).openConnection() as HttpURLConnection
        } catch (_: Exception) {
            return false
        }
        return try {
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            connection.setRequestProperty("X-ErrorrTube-CSRF", "1")
            if (!cookieHeader.isNullOrBlank()) {
                connection.setRequestProperty("Cookie", sanitizeHeader(cookieHeader))
            }
            connection.outputStream.use { it.write("{}".toByteArray(Charsets.UTF_8)) }
            val code = connection.responseCode
            if (code in 200..299) {
                readBody(connection.inputStream)
                true
            } else {
                readBody(connection.errorStream)
                false
            }
        } catch (_: Exception) {
            false
        } finally {
            connection.disconnect()
        }
    }

    fun sessionInfo(origin: String, cookieHeader: String?): SessionInfo? {
        val connection = try {
            URL(endpoint(origin, "/api/session")).openConnection() as HttpURLConnection
        } catch (_: Exception) {
            return null
        }
        return try {
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.requestMethod = "GET"
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", "errorrTube-android/${BuildConfig.VERSION_NAME}")
            if (!cookieHeader.isNullOrBlank()) {
                connection.setRequestProperty("Cookie", sanitizeHeader(cookieHeader))
            }
            if (connection.responseCode !in 200..299) return null
            val json = JSONObject(readBody(connection.inputStream))
            SessionInfo(
                isAuthenticated = json.optBoolean("isAuthenticated", false),
                email = json.optString("userEmail").takeIf { it.isNotBlank() },
                role = json.optString("role").takeIf { it.isNotBlank() },
                libraryAvailable = json.optBoolean("libraryAvailable", true)
            )
        } catch (_: Exception) {
            null
        } finally {
            connection.disconnect()
        }
    }

    /**
     * Writes the server's HttpOnly session cookie into the WebView cookie jar
     * and flushes it to disk so it survives process restarts.
     */
    fun storeSessionCookie(origin: String, setCookie: String): Boolean {
        val cookie = sanitizeHeader(setCookie)
        if (!cookie.startsWith("errorrtube_session=", ignoreCase = true)) return false
        return try {
            val manager = android.webkit.CookieManager.getInstance()
            manager.setCookie(origin.trimEnd('/') + "/", cookie)
            manager.flush()
            true
        } catch (_: Exception) {
            false
        }
    }

    fun clearSessionCookie(origin: String) {
        try {
            val manager = android.webkit.CookieManager.getInstance()
            val base = origin.trimEnd('/') + "/"
            manager.setCookie(base, "errorrtube_session=; Max-Age=0; Path=/; HttpOnly")
            manager.setCookie(base, "errorrtube_device=; Max-Age=0; Path=/; HttpOnly")
            manager.flush()
        } catch (_: Exception) {
            // The WebView may not be initialized yet.
        }
    }

    private fun findSessionCookie(connection: HttpURLConnection): String? {
        val headers = connection.headerFields
        for ((name, values) in headers) {
            if (name == null || !name.equals("Set-Cookie", ignoreCase = true)) continue
            for (value in values.orEmpty()) {
                val cleaned = sanitizeHeader(value)
                if (cleaned.startsWith("errorrtube_session=", ignoreCase = true)) return cleaned
            }
        }
        // Fallback for runtimes that expose only the first Set-Cookie value.
        val single = connection.getHeaderField("Set-Cookie")
        if (single != null) {
            val cleaned = sanitizeHeader(single)
            if (cleaned.startsWith("errorrtube_session=", ignoreCase = true)) return cleaned
        }
        return null
    }

    private fun endpoint(origin: String, path: String): String =
        origin.trimEnd('/') + path

    private fun sanitizeHeader(value: String): String =
        value.replace("\r", "").replace("\n", "").trim()

    private fun readBody(stream: java.io.InputStream?): String {
        if (stream == null) return ""
        return try {
            stream.bufferedReader(Charsets.UTF_8).use { reader ->
                val builder = StringBuilder()
                val buffer = CharArray(4096)
                while (builder.length < MAX_BODY_CHARS) {
                    val read = reader.read(buffer)
                    if (read <= 0) break
                    builder.append(buffer, 0, read)
                }
                builder.toString()
            }
        } catch (_: Exception) {
            ""
        }
    }

}
