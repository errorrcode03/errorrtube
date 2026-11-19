package com.errorrtube.firetv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FireTvAuthTest {

    @Test
    fun newNonce_generatesValidHex() {
        val nonce = FireTvAuth.newNonce()
        assertTrue(FireTvAuth.isValidNonce(nonce))
        assertEquals(64, nonce.length)
    }

    @Test
    fun buildLoginUrl_includesFireTvClientAndNonce() {
        val nonce = FireTvAuth.newNonce()
        val url = FireTvAuth.buildLoginUrl("https://errorrtube.in", null, nonce)
        assertTrue(url.startsWith("https://errorrtube.in/api/auth/google?"))
        assertTrue(url.contains("client=firetv"))
        assertTrue(url.contains("app_nonce=$nonce"))
    }

    @Test
    fun buildLoginUrl_forwardsInviteCode() {
        val nonce = FireTvAuth.newNonce()
        val url = FireTvAuth.buildLoginUrl("https://errorrtube.in", "inv_abc123def456", nonce)
        assertTrue(url.contains("client=firetv"))
        assertTrue(url.contains("app_nonce=$nonce"))
        assertTrue(url.contains("invite=inv_abc123def456"))
    }

    @Test
    fun evaluateCallback_successRequiresMatchingSavedNonce() {
        val now = 1_000_000L
        val nonce = FireTvAuth.newNonce()
        val attempt = PendingAuthAttemptCodec.create(
            "https://errorrtube.in",
            nonce,
            "inv_abc123def456",
            now
        )!!
        val outcome = FireTvAuth.evaluateCallback(
            "errorrtubetv://auth/callback?handoff=0123456789abcdef0123456789abcdef&app_nonce=$nonce",
            attempt,
            now + 1_000L
        )
        assertTrue(outcome is FireTvAuth.CallbackOutcome.Success)
        val success = outcome as FireTvAuth.CallbackOutcome.Success
        assertEquals("0123456789abcdef0123456789abcdef", success.handoffCode)
        assertEquals(attempt, success.attempt)
    }

    @Test
    fun evaluateCallback_rejectsMissingOrMismatchedNonce() {
        val now = 1_000_000L
        val nonce = FireTvAuth.newNonce()
        val attempt = PendingAuthAttemptCodec.create("https://errorrtube.in", nonce, null, now)!!

        val missing = FireTvAuth.evaluateCallback(
            "errorrtubetv://auth/callback?handoff=0123456789abcdef0123456789abcdef",
            attempt,
            now
        )
        assertTrue(missing is FireTvAuth.CallbackOutcome.Retryable)
        assertEquals(
            FireTvAuth.CallbackFailureReason.INVALID_NONCE,
            (missing as FireTvAuth.CallbackOutcome.Retryable).reason
        )

        val mismatched = FireTvAuth.evaluateCallback(
            "errorrtubetv://auth/callback?handoff=0123456789abcdef0123456789abcdef&app_nonce=${FireTvAuth.newNonce()}",
            attempt,
            now
        )
        assertTrue(mismatched is FireTvAuth.CallbackOutcome.Retryable)
        assertEquals(
            FireTvAuth.CallbackFailureReason.INVALID_NONCE,
            (mismatched as FireTvAuth.CallbackOutcome.Retryable).reason
        )
    }

    @Test
    fun evaluateCallback_reportsCancellationAfterNonceMatch() {
        val now = 1_000_000L
        val nonce = FireTvAuth.newNonce()
        val attempt = PendingAuthAttemptCodec.create("https://errorrtube.in", nonce, null, now)!!
        val outcome = FireTvAuth.evaluateCallback(
            "errorrtube://auth/callback?error=Sign-in%20was%20cancelled&code=OAUTH_CANCELLED&app_nonce=$nonce",
            attempt,
            now
        )
        assertTrue(outcome is FireTvAuth.CallbackOutcome.Cancelled)
        assertEquals("Sign-in was cancelled", (outcome as FireTvAuth.CallbackOutcome.Cancelled).message)
        assertEquals("OAUTH_CANCELLED", outcome.errorCode)
    }

    @Test
    fun evaluateCallback_reportsMissingAndExpiredAttempt() {
        val now = 1_000_000L
        val nonce = FireTvAuth.newNonce()
        val callback = "errorrtubetv://auth/callback?handoff=0123456789abcdef0123456789abcdef&app_nonce=$nonce"

        val missing = FireTvAuth.evaluateCallback(callback, null, now)
        assertTrue(missing is FireTvAuth.CallbackOutcome.Retryable)
        assertEquals(
            FireTvAuth.CallbackFailureReason.MISSING_ATTEMPT,
            (missing as FireTvAuth.CallbackOutcome.Retryable).reason
        )

        val attempt = PendingAuthAttemptCodec.create("https://errorrtube.in", nonce, null, now, 1_000L)!!
        val expired = FireTvAuth.evaluateCallback(callback, attempt, now + 1_000L)
        assertTrue(expired is FireTvAuth.CallbackOutcome.Retryable)
        assertEquals(
            FireTvAuth.CallbackFailureReason.EXPIRED_ATTEMPT,
            (expired as FireTvAuth.CallbackOutcome.Retryable).reason
        )
    }

    @Test
    fun evaluateCallback_rejectsInvalidCallbackAndHandoff() {
        val now = 1_000_000L
        val nonce = FireTvAuth.newNonce()
        val attempt = PendingAuthAttemptCodec.create("https://errorrtube.in", nonce, null, now)!!

        val unrelated = FireTvAuth.evaluateCallback("https://errorrtube.in/", attempt, now)
        assertTrue(unrelated is FireTvAuth.CallbackOutcome.Retryable)
        assertEquals(
            FireTvAuth.CallbackFailureReason.INVALID_CALLBACK,
            (unrelated as FireTvAuth.CallbackOutcome.Retryable).reason
        )

        val malformed = FireTvAuth.evaluateCallback(
            "errorrtubetv://auth/callback?handoff=not-hex&app_nonce=$nonce",
            attempt,
            now
        )
        assertTrue(malformed is FireTvAuth.CallbackOutcome.Retryable)
        assertEquals(
            FireTvAuth.CallbackFailureReason.MALFORMED_HANDOFF,
            (malformed as FireTvAuth.CallbackOutcome.Retryable).reason
        )
    }

    @Test
    fun parseCallbackUrl_primaryScheme() {
        val nonce = FireTvAuth.newNonce()
        val callback = FireTvAuth.parseCallbackUrl(
            "errorrtubetv://auth/callback?handoff=0123456789abcdef0123456789abcdef&app_nonce=$nonce"
        )
        assertNotNull(callback)
        assertTrue(callback!!.isSuccess)
        assertEquals("0123456789abcdef0123456789abcdef", callback.handoffCode)
        assertEquals(nonce, callback.appNonce)
    }

    @Test
    fun parseCallbackUrl_fallbackScheme() {
        val nonce = FireTvAuth.newNonce()
        val callback = FireTvAuth.parseCallbackUrl(
            "errorrtube://auth/callback?handoff=0123456789abcdef0123456789abcdef&app_nonce=$nonce"
        )
        assertNotNull(callback)
        assertTrue(callback!!.isSuccess)
        assertEquals("0123456789abcdef0123456789abcdef", callback.handoffCode)
    }

    @Test
    fun parseCallbackUrl_errorCallback() {
        val callback = FireTvAuth.parseCallbackUrl(
            "errorrtubetv://auth/callback?error=Sign-in%20was%20cancelled&code=OAUTH_CANCELLED"
        )
        assertNotNull(callback)
        assertFalse(callback!!.isSuccess)
        assertEquals("Sign-in was cancelled", callback.errorMessage)
        assertEquals("OAUTH_CANCELLED", callback.errorCode)
    }

    @Test
    fun parseCallbackUrl_ignoresUnrelatedUrls() {
        assertNull(FireTvAuth.parseCallbackUrl("https://errorrtube.in/video/123"))
        assertNull(FireTvAuth.parseCallbackUrl("otherapp://auth/callback"))
        assertNull(FireTvAuth.parseCallbackUrl(""))
        assertNull(FireTvAuth.parseCallbackUrl(null))
    }
}
