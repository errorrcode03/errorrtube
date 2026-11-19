package com.errorrtube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthAttemptStoreTest {

    private val nonce = "a".repeat(32)

    @Test
    fun codecRoundTripsOnlyNonceOriginAndInvite() {
        val attempt = PendingAndroidAuthCodec.create(
            origin = "https://errorrtube.in",
            nonce = nonce,
            inviteCode = "inv_1234567890abcdef",
            now = 1_000_000L
        )
        assertNotNull(attempt)
        val encoded = PendingAndroidAuthCodec.encode(attempt!!)
        assertFalse(encoded.contains("handoff", ignoreCase = true))
        assertFalse(encoded.contains("session", ignoreCase = true))

        val decoded = PendingAndroidAuthCodec.decode(encoded)
        assertEquals(attempt, decoded)
        assertEquals("https://errorrtube.in", decoded?.origin)
        assertEquals("inv_1234567890abcdef", decoded?.inviteCode)
    }

    @Test
    fun codecRejectsInvalidExpiredOrOverlongAttempts() {
        assertNull(PendingAndroidAuthCodec.create("ftp://errorrtube.in", nonce, null))
        assertNull(PendingAndroidAuthCodec.create("https://errorrtube.in", "short", null))
        assertNull(
            PendingAndroidAuthCodec.create(
                "https://errorrtube.in",
                nonce,
                null,
                now = 1_000_000L,
                ttlMs = 0L
            )
        )

        val attempt = PendingAndroidAuthCodec.create(
            "https://errorrtube.in",
            nonce,
            null,
            now = 1_000_000L
        )!!
        val tooLong = """
            {"v":1,"origin":"https://errorrtube.in","nonce":"$nonce",
             "invite":null,"createdAt":1000000,"expiresAt":${1_000_000L + PendingAndroidAuthCodec.DEFAULT_TTL_MS + 120_000L}}
        """.trimIndent()
        assertNull(PendingAndroidAuthCodec.decode(tooLong))
        assertTrue(attempt.isExpired(attempt.expiresAt))
        assertFalse(attempt.isExpired(attempt.expiresAt - 1))
    }

    @Test
    fun restoreTargetKeepsInviteButNeverThePairingFragment() {
        val attempt = PendingAndroidAuthCodec.create(
            "http://192.168.1.20:5000",
            nonce,
            "inv_abcdefgh12345678"
        )!!
        val target = PendingAndroidAuthCodec.restoreTarget(attempt)
        assertNotNull(target)
        assertEquals("http://192.168.1.20:5000", target?.origin)
        assertEquals("http://192.168.1.20:5000/", target?.loadUrl)
        assertEquals("inv_abcdefgh12345678", target?.inviteCode)
        assertFalse(target?.isPairing == true)
    }
}
