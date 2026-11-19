package com.errorrtube.firetv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingAuthAttemptTest {

    @Test
    fun createAndRestoreTarget_fromSetupScreenBeforeConnect() {
        val now = 2_000_000L
        val nonce = FireTvAuth.newNonce()
        val attempt = PendingAuthAttemptCodec.create(
            origin = "https://errorrtube.in/?invite=inv_setup_example_1",
            nonce = nonce,
            inviteCode = "inv_setup_example_1",
            now = now
        )
        assertNotNull(attempt)
        assertEquals("https://errorrtube.in", attempt!!.origin)
        assertEquals("inv_setup_example_1", attempt.inviteCode)

        val target = PendingAuthAttemptCodec.restoreTarget(attempt)
        assertNotNull(target)
        assertEquals("https://errorrtube.in", target!!.origin)
        assertEquals("inv_setup_example_1", target.inviteCode)
        assertEquals("https://errorrtube.in/", target.loadUrl)
        assertFalse(target.isPairing)
    }

    @Test
    fun codecSurvivesActivityOrProcessRecreation() {
        val now = 3_000_000L
        val nonce = FireTvAuth.newNonce()
        val attempt = PendingAuthAttemptCodec.create(
            "http://192.168.1.50:5000",
            nonce,
            "inv_lan_example_1234",
            now
        )!!
        val restored = PendingAuthAttemptCodec.decode(PendingAuthAttemptCodec.encode(attempt))
        assertEquals(attempt, restored)
        assertFalse(restored!!.isExpired(now + 1_000L))
    }

    @Test
    fun callbackAfterProcessRecreation_usesPersistedAttempt() {
        val now = 3_500_000L
        val nonce = FireTvAuth.newNonce()
        val attempt = PendingAuthAttemptCodec.create(
            "https://errorrtube.in",
            nonce,
            "inv_recreated_example",
            now
        )!!

        // Simulate a cold start: only the persisted JSON is available.
        val restored = PendingAuthAttemptCodec.decode(PendingAuthAttemptCodec.encode(attempt))!!
        val outcome = FireTvAuth.evaluateCallback(
            "errorrtubetv://auth/callback?handoff=0123456789abcdef0123456789abcdef&app_nonce=$nonce",
            restored,
            now + 2_000L
        )

        assertTrue(outcome is FireTvAuth.CallbackOutcome.Success)
        assertEquals(nonce, (outcome as FireTvAuth.CallbackOutcome.Success).attempt.nonce)
        assertEquals("https://errorrtube.in", outcome.attempt.origin)
    }

    @Test
    fun attemptExpiresAndCanBeRejected() {
        val now = 4_000_000L
        val attempt = PendingAuthAttemptCodec.create(
            "https://errorrtube.in",
            FireTvAuth.newNonce(),
            null,
            now,
            ttlMs = 1_000L
        )!!
        assertFalse(attempt.isExpired(now + 999L))
        assertTrue(attempt.isExpired(now + 1_000L))
    }

    @Test
    fun codecRejectsTamperedOrMalformedAttempts() {
        val now = 5_000_000L
        val attempt = PendingAuthAttemptCodec.create(
            "https://errorrtube.in",
            FireTvAuth.newNonce(),
            null,
            now
        )!!
        val encoded = PendingAuthAttemptCodec.encode(attempt)
        assertNull(PendingAuthAttemptCodec.decode(encoded.replace("\"v\":1", "\"v\":99")))
        assertNull(PendingAuthAttemptCodec.decode("not json"))
        assertNull(PendingAuthAttemptCodec.decode(null))
    }

    @Test
    fun createRejectsInvalidOriginAndNonce() {
        assertNull(PendingAuthAttemptCodec.create("ftp://errorrtube.in", FireTvAuth.newNonce(), null))
        assertNull(PendingAuthAttemptCodec.create("https://errorrtube.in", "short", null))
    }
}
