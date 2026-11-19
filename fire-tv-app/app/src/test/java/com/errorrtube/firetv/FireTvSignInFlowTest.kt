package com.errorrtube.firetv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FireTvSignInFlowTest {

    @Test
    fun prepareFromSetupScreenBeforeConnect_persistsTargetAndBuildsFireTvUrl() {
        val now = 6_000_000L
        val nonce = FireTvAuth.newNonce()
        val prepared = FireTvSignInFlow.prepare(
            inputAddress = "https://errorrtube.in",
            inviteOverride = "inv_setup_signin_123",
            currentTarget = null,
            savedOrigin = null,
            nonce = nonce,
            now = now
        )

        assertNotNull(prepared)
        assertEquals("https://errorrtube.in", prepared!!.target.origin)
        assertEquals("inv_setup_signin_123", prepared.attempt.inviteCode)
        assertEquals(nonce, prepared.attempt.nonce)
        assertTrue(prepared.loginUrl.contains("client=firetv"))
        assertTrue(prepared.loginUrl.contains("app_nonce=$nonce"))
        assertTrue(prepared.loginUrl.contains("invite=inv_setup_signin_123"))
        assertEquals(now, prepared.attempt.createdAt)
    }

    @Test
    fun prepareUsesCurrentWebViewTargetWhenBridgeHasNoAddress() {
        val current = (ServerTargetParser.parse("http://192.168.1.50:5000") as ParseResult.Success).target
        val nonce = FireTvAuth.newNonce()

        val prepared = FireTvSignInFlow.prepare(
            inputAddress = null,
            inviteOverride = "inv_bridge_example_1",
            currentTarget = current,
            savedOrigin = "https://errorrtube.in",
            nonce = nonce
        )

        assertNotNull(prepared)
        assertEquals("http://192.168.1.50:5000", prepared!!.target.origin)
        assertEquals("inv_bridge_example_1", prepared.attempt.inviteCode)
        assertTrue(prepared.loginUrl.startsWith("http://192.168.1.50:5000/api/auth/google?"))
    }

    @Test
    fun prepareFallsBackToSavedOriginWhenSetupFieldIsEmpty() {
        val nonce = FireTvAuth.newNonce()
        val prepared = FireTvSignInFlow.prepare(
            inputAddress = "",
            inviteOverride = "",
            currentTarget = null,
            savedOrigin = "https://errorrtube.in",
            nonce = nonce
        )

        assertNotNull(prepared)
        assertEquals("https://errorrtube.in", prepared!!.target.origin)
        assertNull(prepared.attempt.inviteCode)
    }

    @Test
    fun prepareRejectsInvalidServerAndNonce() {
        assertNull(
            FireTvSignInFlow.prepare(
                inputAddress = "ftp://errorrtube.in",
                inviteOverride = null,
                currentTarget = null,
                savedOrigin = null,
                nonce = FireTvAuth.newNonce()
            )
        )
        assertNull(
            FireTvSignInFlow.prepare(
                inputAddress = "https://errorrtube.in",
                inviteOverride = null,
                currentTarget = null,
                savedOrigin = null,
                nonce = "too-short"
            )
        )
    }
}
