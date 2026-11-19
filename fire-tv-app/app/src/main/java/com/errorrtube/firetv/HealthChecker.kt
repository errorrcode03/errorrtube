package com.errorrtube.firetv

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
            connection.setRequestProperty("User-Agent", "errorrTube-firetv/${BuildConfig.VERSION_NAME}")

            val code = connection.responseCode
            val isSuccess = code in 200..299
            val stream = if (isSuccess) connection.inputStream else connection.errorStream
            val body = stream?.bufferedReader()?.use { reader ->
                val buffer = CharArray(1024)
                val out = StringBuilder()
                var read = reader.read(buffer)
                while (read > 0 && out.length < MAX_HEALTH_BODY_CHARS) {
                    out.append(buffer, 0, read)
                    read = reader.read(buffer)
                }
                out.toString()
            }.orEmpty()

            // Identity is verified strictly: app == "errorrTube" and a healthy
            // status. A generic `healthy: true` is explicitly rejected.
            HealthIdentity.evaluate(code, body)
        } catch (_: UnknownHostException) {
            HealthResult.NetworkError(NetworkErrorKind.UNKNOWN_HOST)
        } catch (_: SocketTimeoutException) {
            HealthResult.NetworkError(NetworkErrorKind.TIMEOUT)
        } catch (_: ConnectException) {
            HealthResult.NetworkError(NetworkErrorKind.CONNECT)
        } catch (_: NoRouteToHostException) {
            HealthResult.NetworkError(NetworkErrorKind.CONNECT)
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
