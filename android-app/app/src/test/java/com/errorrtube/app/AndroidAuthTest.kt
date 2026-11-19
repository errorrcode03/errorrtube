package com.errorrtube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidAuthTest {

    private val nonce = "a".repeat(32)

    @Test
    fun loginUrlCarriesAndroidClientNonceAndInvite() {
        val url = AndroidAuth.buildLoginUrl(
            "https://errorrtube.in",
            "inv_1234567890abcdef",
            nonce
        )
        assertTrue(url.startsWith("https://errorrtube.in/api/auth/google?"))
        assertTrue(url.contains("client=android"))
        assertTrue(url.contains("app_nonce=$nonce"))
        assertTrue(url.contains("invite=inv_1234567890abcdef"))
    }

    @Test
    fun loginUrlWorksWithoutInviteForExistingAccounts() {
        val url = AndroidAuth.buildLoginUrl("https://errorrtube.in", null, nonce)
        assertTrue(url.contains("client=android"))
        assertFalse(url.contains("invite="))
    }

    @Test
    fun loginUrlRejectsInvalidNonce() {
        var threw = false
        try {
            AndroidAuth.buildLoginUrl("https://errorrtube.in", null, "short")
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue(threw)
    }

    @Test
    fun callbackParsesHandoffAndNonce() {
        val callback = AndroidAuth.parseCallbackUrl(
            "errorrtube://auth/callback?handoff=${"f".repeat(64)}&app_nonce=$nonce"
        )
        assertNotNull(callback)
        assertEquals("f".repeat(64), callback?.handoffCode)
        assertEquals(nonce, callback?.appNonce)
        assertTrue(callback?.isSuccess == true)
    }

    @Test
    fun callbackParsesErrorsAndDoesNotTreatOtherLinksAsCallbacks() {
        val callback = AndroidAuth.parseCallbackUrl(
            "errorrtube://auth/callback?error=Sign-in%20was%20cancelled&app_nonce=$nonce"
        )
        assertEquals("Sign-in was cancelled", callback?.errorMessage)
        assertFalse(callback?.isSuccess == true)

        assertNull(AndroidAuth.parseCallbackUrl("https://errorrtube.in/?invite=x"))
        assertNull(AndroidAuth.parseCallbackUrl("errorrtube://other/callback?handoff=x"))
        assertNull(AndroidAuth.parseCallbackUrl("errorrtube://auth/other?handoff=x"))
    }

    @Test
    fun callbackRejectsMalformedHandoff() {
        val callback = AndroidAuth.parseCallbackUrl(
            "errorrtube://auth/callback?handoff=not-a-handoff&app_nonce=$nonce"
        )
        assertNull(callback?.handoffCode)
        assertEquals("INVALID_HANDOFF", callback?.errorCode)
    }

    @Test
    fun inviteInputAcceptsRawCodesAndPastedLinks() {
        assertEquals("inv_1234567890", AndroidAuth.normalizeInviteInput("inv_1234567890"))
        assertEquals(
            "inv_1234567890",
            AndroidAuth.normalizeInviteInput("https://errorrtube.in/?invite=inv_1234567890&x=1")
        )
        assertEquals(
            "inv_1234567890",
            AndroidAuth.normalizeInviteInput("https://errorrtube.in/#invite=inv_1234567890")
        )
        assertEquals("inv_1234567890", AndroidAuth.normalizeInviteInput("?invite=inv_1234567890"))
        assertNull(AndroidAuth.normalizeInviteInput("https://errorrtube.in/"))
        assertNull(AndroidAuth.normalizeInviteInput("not a code!"))
    }

    @Test
    fun nonceIsHighEntropyAndValid() {
        val first = AndroidAuth.newNonce()
        val second = AndroidAuth.newNonce()
        assertNotEquals(first, second)
        assertTrue(AndroidAuth.isValidNonce(first))
        assertTrue(AndroidAuth.isValidNonce(second))
        assertFalse(AndroidAuth.isValidNonce("short"))
    }

    private fun assertNotEquals(first: String?, second: String?) {
        assertFalse(first == second)
    }
}
