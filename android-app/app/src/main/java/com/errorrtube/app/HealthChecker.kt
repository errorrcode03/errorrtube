package com.errorrtube.app

import org.json.JSONObject
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException

enum class NetworkErrorKind {
    UNKNOWN_HOST,
    CONNECT,
    TIMEOUT,
    TLS,
    IO,
    OTHER
}

sealed class HealthResult {
    object Ok : HealthResult()
    data class NeedsSignIn(val statusCode: Int) : HealthResult()
    data class WrongApp(val statusCode: Int) : HealthResult()
    data class HttpError(val statusCode: Int) : HealthResult()
    data class NetworkError(val kind: NetworkErrorKind) : HealthResult()
}

/**
 * A lightweight reachability + identity check against the public /api/health
 * endpoint. It does not send, read, or persist any credentials and it does not
 * consume a pairing link.
 */
object HealthChecker {
    private const val CONNECT_TIMEOUT_MS = 8_000
    private const val READ_TIMEOUT_MS = 8_000
    private const val MAX_HEALTH_BODY_CHARS = 64 * 1024

    fun check(target: ServerTarget): HealthResult {
        val connection = try {
            URL("${target.origin}/api/health").openConnection() as HttpURLConnection
        } catch (_: Exception) {
            return HealthResult.NetworkError(NetworkErrorKind.OTHER)
        }

        return try {
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.requestMethod = "GET"
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty(
                "User-Agent",
                "errorrTube-android/${BuildConfig.VERSION_NAME}"
            )

            when (val code = connection.responseCode) {
                in 200..299 -> {
                    val body = connection.inputStream
                        .bufferedReader(Charsets.UTF_8)
                        .use { reader ->
                            val builder = StringBuilder()
                            val buffer = CharArray(4096)
                            while (builder.length < MAX_HEALTH_BODY_CHARS) {
                                val read = reader.read(buffer)
                                if (read <= 0) break
                                builder.append(buffer, 0, read)
                            }
                            builder.toString()
                        }
                    val app = try {
                        JSONObject(body).optString("app")
                    } catch (_: Exception) {
                        ""
                    }
                    if (app == "errorrTube") HealthResult.Ok else HealthResult.WrongApp(code)
                }
                301, 302, 303, 307, 308, 401, 403 -> HealthResult.NeedsSignIn(code)
                else -> HealthResult.HttpError(code)
            }
        } catch (_: UnknownHostException) {
            HealthResult.NetworkError(NetworkErrorKind.UNKNOWN_HOST)
        } catch (_: ConnectException) {
            HealthResult.NetworkError(NetworkErrorKind.CONNECT)
        } catch (_: NoRouteToHostException) {
            HealthResult.NetworkError(NetworkErrorKind.CONNECT)
        } catch (_: SocketTimeoutException) {
            HealthResult.NetworkError(NetworkErrorKind.TIMEOUT)
        } catch (_: SSLHandshakeException) {
            HealthResult.NetworkError(NetworkErrorKind.TLS)
        } catch (_: SSLException) {
            HealthResult.NetworkError(NetworkErrorKind.TLS)
        } catch (_: IOException) {
            HealthResult.NetworkError(NetworkErrorKind.IO)
        } catch (_: Exception) {
            HealthResult.NetworkError(NetworkErrorKind.OTHER)
        } finally {
            connection.disconnect()
        }
    }
}
