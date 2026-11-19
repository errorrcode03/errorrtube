package com.errorrtube.firetv

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * Native HTTP client for the Fire TV sign-in handoff.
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
            connection.setRequestProperty("User-Agent", "errorrTube-firetv/${BuildConfig.VERSION_NAME}")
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

    /**
     * Finds a completed Fire TV sign-in for this app attempt when the browser
     * did not deliver its custom-scheme callback. The nonce is a high-entropy
     * per-attempt secret, so the server only returns a code bound to it.
     */
    fun findPendingHandoff(origin: String, appNonce: String): String? {
        if (!appNonce.matches(Regex("^[A-Za-z0-9_-]{16,128}$"))) return null

        val connection = try {
            URL(endpoint(origin, "/api/auth/handoff/pending")).openConnection() as HttpURLConnection
        } catch (_: Exception) {
            return null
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
            connection.setRequestProperty("User-Agent", "errorrTube-firetv/${BuildConfig.VERSION_NAME}")
            val body = JSONObject().put("appNonce", appNonce).toString()
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }

            if (connection.responseCode != HttpURLConnection.HTTP_OK) return null
            val response = JSONObject(readBody(connection.inputStream))
            response.optString("handoffCode")
                .takeIf { it.matches(Regex("^[a-fA-F0-9]{64}$")) }
        } catch (_: Exception) {
            null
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
            connection.requestMethod = "POST"
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("X-ErrorrTube-CSRF", "1")
            connection.setRequestProperty("User-Agent", "errorrTube-firetv/${BuildConfig.VERSION_NAME}")
            if (!cookieHeader.isNullOrBlank()) {
                connection.setRequestProperty("Cookie", cookieHeader)
            }
            connection.responseCode in 200..299
        } catch (_: Exception) {
            false
        } finally {
            connection.disconnect()
        }
    }

    private fun endpoint(origin: String, path: String): String =
        origin.trim().trimEnd('/') + if (path.startsWith("/")) path else "/$path"

    private fun sanitizeHeader(value: String): String =
        value.replace("\r", "").replace("\n", "").trim()

    private fun readBody(stream: java.io.InputStream?): String {
        if (stream == null) return ""
        return stream.bufferedReader().use { reader ->
            val buffer = CharArray(1024)
            val out = StringBuilder()
            var read = reader.read(buffer)
            while (read > 0 && out.length < MAX_BODY_CHARS) {
                out.append(buffer, 0, read)
                read = reader.read(buffer)
            }
            out.toString()
        }
    }

    private fun findSessionCookie(connection: HttpURLConnection): String? {
        val cookieName = "errorrtube_session="
        for ((name, values) in connection.headerFields.orEmpty()) {
            // HttpURLConnection includes the HTTP status line in this map with
            // a null key. Skip it before comparing header names.
            if (name?.equals("Set-Cookie", ignoreCase = true) != true) continue
            for (raw in values.orEmpty()) {
                val cleaned = sanitizeHeader(raw)
                if (cleaned.startsWith(cookieName, ignoreCase = true)) return cleaned
            }
        }
        val single = connection.getHeaderField("Set-Cookie")?.let(::sanitizeHeader)
        if (single != null && single.startsWith(cookieName, ignoreCase = true)) return single
        return null
    }
}
