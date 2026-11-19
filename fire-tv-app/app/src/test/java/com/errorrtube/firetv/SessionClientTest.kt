package com.errorrtube.firetv

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

class SessionClientTest {

    @Test
    fun findPendingHandoff_sendsNonceAndReturnsMatchingCode() {
        val nonce = FireTvAuth.newNonce()
        val handoffCode = "ab".repeat(32)
        val receivedBody = AtomicReference("")
        val response = JSONObject().put("handoffCode", handoffCode).toString()

        TestHttpServer(
            status = 200,
            responseBody = response,
            onRequest = { receivedBody.set(it) }
        ).use { server ->
            assertEquals(handoffCode, SessionClient.findPendingHandoff(server.origin, nonce))
            assertEquals(nonce, JSONObject(receivedBody.get()).optString("appNonce"))
        }
    }

    @Test
    fun findPendingHandoff_returnsNullWhenServerHasNoHandoff() {
        TestHttpServer(status = 204, responseBody = "").use { server ->
            assertNull(SessionClient.findPendingHandoff(server.origin, FireTvAuth.newNonce()))
        }
    }

    @Test
    fun exchangeSuccess_sendsNonceAndReturnsSessionCookie() {
        val nonce = FireTvAuth.newNonce()
        val receivedBody = AtomicReference("")
        val body = JSONObject()
            .put("success", true)
            .put("account", JSONObject().put("email", "viewer@example.com").put("role", "user"))
            .toString()

        TestHttpServer(
            status = 200,
            responseBody = body,
            responseHeaders = listOf("Set-Cookie: errorrtube_session=session_value_123; Path=/; HttpOnly; SameSite=Lax"),
            onRequest = { receivedBody.set(it) }
        ).use { server ->
            val result = SessionClient.exchange(
                server.origin,
                "0123456789abcdef0123456789abcdef",
                nonce
            )

            assertTrue(result is SessionClient.ExchangeResult.Success)
            val success = result as SessionClient.ExchangeResult.Success
            assertTrue(success.setCookie.startsWith("errorrtube_session="))
            assertEquals("viewer@example.com", success.email)

            val sent = JSONObject(receivedBody.get())
            assertEquals(nonce, sent.optString("appNonce"))
            assertEquals("0123456789abcdef0123456789abcdef", sent.optString("handoffCode"))
        }
    }

    @Test
    fun exchangeFailure_reportsInvalidOrExpiredOrReplayedHandoff() {
        val body = JSONObject()
            .put("code", "HANDOFF_INVALID")
            .put("error", "Invalid, expired, or already-used sign-in handoff")
            .toString()

        TestHttpServer(status = 400, responseBody = body).use { server ->
            val result = SessionClient.exchange(
                server.origin,
                "0123456789abcdef0123456789abcdef",
                FireTvAuth.newNonce()
            )

            assertTrue(result is SessionClient.ExchangeResult.Failure)
            val failure = result as SessionClient.ExchangeResult.Failure
            assertEquals(400, failure.statusCode)
            assertTrue(failure.message.contains("expired", ignoreCase = true))
        }
    }

    @Test
    fun exchangeFailure_missingCookieIsNotTreatedAsSuccess() {
        TestHttpServer(status = 200, responseBody = """{"success":true}""").use { server ->
            val result = SessionClient.exchange(
                server.origin,
                "0123456789abcdef0123456789abcdef",
                FireTvAuth.newNonce()
            )

            assertTrue(result is SessionClient.ExchangeResult.Failure)
            assertNotNull((result as SessionClient.ExchangeResult.Failure).message)
        }
    }

    /**
     * Minimal one-shot HTTP server for JVM unit tests. Android's unit-test
     * bootclasspath does not expose com.sun.net.httpserver.
     */
    private class TestHttpServer(
        private val status: Int,
        private val responseBody: String,
        private val responseHeaders: List<String> = emptyList(),
        private val onRequest: (String) -> Unit = {}
    ) : Closeable {
        private val serverSocket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        private val worker = thread(isDaemon = true, name = "firetv-test-http") { serveOnce() }

        val origin: String
            get() = "http://127.0.0.1:${serverSocket.localPort}"

        private fun serveOnce() {
            try {
                serverSocket.accept().use { socket -> handle(socket) }
            } catch (_: Exception) {
                // The client disconnecting after reading the response is normal.
            }
        }

        private fun handle(socket: Socket) {
            val input = socket.getInputStream()
            val headerBuilder = StringBuilder()
            while (!headerBuilder.endsWith("\r\n\r\n")) {
                val next = input.read()
                if (next < 0) return
                headerBuilder.append(next.toChar())
            }
            val headers = headerBuilder.toString()
            val contentLength = Regex("(?im)^Content-Length:\\s*(\\d+)\\s*$")
                .find(headers)
                ?.groupValues
                ?.getOrNull(1)
                ?.toIntOrNull()
                ?: 0
            val bodyBytes = ByteArray(contentLength)
            var read = 0
            while (read < contentLength) {
                val count = input.read(bodyBytes, read, contentLength - read)
                if (count < 0) break
                read += count
            }
            onRequest(String(bodyBytes, 0, read, Charsets.UTF_8))

            val body = responseBody.toByteArray(Charsets.UTF_8)
            val response = buildString {
                append("HTTP/1.1 ").append(status).append(" OK\r\n")
                for (header in responseHeaders) append(header).append("\r\n")
                append("Content-Type: application/json; charset=utf-8\r\n")
                append("Content-Length: ").append(body.size).append("\r\n")
                append("Connection: close\r\n\r\n")
            }
            socket.getOutputStream().use { output ->
                output.write(response.toByteArray(Charsets.UTF_8))
                output.write(body)
                output.flush()
            }
        }

        override fun close() {
            try {
                serverSocket.close()
            } catch (_: Exception) {
            }
            worker.join(2_000L)
        }
    }
}
