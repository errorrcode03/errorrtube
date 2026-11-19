package com.errorrtube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread

class HealthCheckerTest {

    private fun withServer(status: Int, body: String, block: (ServerTarget) -> Unit) {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val worker = thread(start = true, isDaemon = true) {
            try {
                server.accept().use { socket ->
                    socket.soTimeout = 3_000
                    // Read exactly through the header terminator. A buffered
                    // reader can read ahead into the body, which would make the
                    // client see an empty JSON payload.
                    val input = socket.getInputStream()
                    var lastFour = 0
                    while (true) {
                        val byte = input.read()
                        if (byte < 0) break
                        lastFour = (lastFour shl 8) or (byte and 0xFF)
                        if (lastFour == 0x0D0A0D0A) break
                    }
                    val reason = when (status) {
                        200 -> "OK"
                        302 -> "Found"
                        401 -> "Unauthorized"
                        403 -> "Forbidden"
                        404 -> "Not Found"
                        429 -> "Too Many Requests"
                        500 -> "Internal Server Error"
                        503 -> "Service Unavailable"
                        else -> "Status"
                    }
                    val bytes = body.toByteArray(Charsets.UTF_8)
                    val headers = "HTTP/1.1 $status $reason\r\n" +
                        "Content-Type: application/json\r\n" +
                        "Content-Length: ${bytes.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    socket.getOutputStream().apply {
                        write(headers.toByteArray(Charsets.US_ASCII))
                        write(bytes)
                        flush()
                    }
                }
            } finally {
                try {
                    server.close()
                } catch (_: Exception) {
                    // Already closed by the test.
                }
            }
        }

        val port = server.localPort
        val target = ServerTarget(
            origin = "http://127.0.0.1:$port",
            host = "127.0.0.1",
            port = port,
            isPairing = false,
            loadUrl = "http://127.0.0.1:$port/"
        )
        try {
            block(target)
        } finally {
            try {
                server.close()
            } catch (_: Exception) {
                // The handler may have closed it already.
            }
            worker.join(2_000)
        }
    }

    @Test
    fun healthyErrorrtubeServerIsAccepted() {
        withServer(200, """{"app":"errorrTube","ok":true}""") { target ->
            assertEquals(HealthResult.Ok, HealthChecker.check(target))
        }
    }

    @Test
    fun wrongApplicationOnTheAddressIsRejected() {
        withServer(200, """{"app":"some-other-app","ok":true}""") { target ->
            assertEquals(HealthResult.WrongApp(200), HealthChecker.check(target))
        }
    }

    @Test
    fun cloudflareAccessOrOtherRedirectNeedsSignInButStillOpensTheSite() {
        withServer(302, "") { target ->
            assertEquals(HealthResult.NeedsSignIn(302), HealthChecker.check(target))
        }
        withServer(403, """{"error":"access denied"}""") { target ->
            assertEquals(HealthResult.NeedsSignIn(403), HealthChecker.check(target))
        }
    }

    @Test
    fun rateLimitingAndServerFailuresRemainDistinctRecoveryStates() {
        withServer(429, """{"error":"rate_limited"}""") { target ->
            assertEquals(HealthResult.HttpError(429), HealthChecker.check(target))
        }
        withServer(500, """{"error":"server_error"}""") { target ->
            assertEquals(HealthResult.HttpError(500), HealthChecker.check(target))
        }
        withServer(503, """{"error":"unavailable"}""") { target ->
            assertEquals(HealthResult.HttpError(503), HealthChecker.check(target))
        }
    }

    @Test
    fun missingServerEndpointIsReportedAsAnHttpError() {
        withServer(404, """{"error":"not found"}""") { target ->
            assertEquals(HealthResult.HttpError(404), HealthChecker.check(target))
        }
    }

    @Test
    fun refusedConnectionIsReportedAsANetworkRecoveryState() {
        val port = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val target = ServerTarget(
            origin = "http://127.0.0.1:$port",
            host = "127.0.0.1",
            port = port,
            isPairing = false,
            loadUrl = "http://127.0.0.1:$port/"
        )
        val result = HealthChecker.check(target)
        assertTrue("Expected a network error but got $result", result is HealthResult.NetworkError)
        assertEquals(NetworkErrorKind.CONNECT, (result as HealthResult.NetworkError).kind)
    }

    @Test
    fun unknownHostIsReportedAsRecoveryStateForStaleTunnel() {
        val target = ServerTarget(
            origin = "http://stale-tunnel-does-not-exist.invalid:5000",
            host = "stale-tunnel-does-not-exist.invalid",
            port = 5000,
            isPairing = false,
            loadUrl = "http://stale-tunnel-does-not-exist.invalid:5000/"
        )
        val result = HealthChecker.check(target)
        assertTrue("Expected a network error but got $result", result is HealthResult.NetworkError)
        assertEquals(NetworkErrorKind.UNKNOWN_HOST, (result as HealthResult.NetworkError).kind)
    }
}
