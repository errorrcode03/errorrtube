package com.errorrtube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidAuthTest {

    @Test
    fun oauthEntryGetsAndroidClientAndKeepsInvite() {
        val prepared = AndroidAuth.prepareOAuthUrl(
            "https://movies.example.com/api/auth/google?invite=inv_abc123"
        )
        assertTrue(prepared != null)
        assertTrue(prepared!!.startsWith("https://movies.example.com/api/auth/google?"))
        assertTrue(prepared.contains("invite=inv_abc123"))
        assertTrue(prepared.contains("client=android"))
    }

    @Test
    fun existingWebClientIsReplacedWithoutDuplicatingTheParameter() {
        val prepared = AndroidAuth.prepareOAuthUrl(
            "https://movies.example.com/api/auth/google?client=web&invite=inv_abc123"
        )!!
        assertEquals(1, Regex("(^|[?&])client=").findAll(prepared).count())
        assertTrue(prepared.contains("client=android"))
        assertTrue(prepared.contains("invite=inv_abc123"))
        assertTrue(!prepared.contains("client=web"))
    }

    @Test
    fun inviteEncodingAndFragmentArePreservedExactly() {
        val prepared = AndroidAuth.prepareOAuthUrl(
            "https://movies.example.com/api/auth/google?invite=inv%20with%20space#step"
        )!!
        assertTrue(prepared.contains("invite=inv%20with%20space"))
        assertTrue(prepared.endsWith("#step"))
    }

    @Test
    fun ordinaryAndGoogleUrlsAreNotRewrittenAsServerAuthEntries() {
        assertNull(AndroidAuth.prepareOAuthUrl("https://movies.example.com/library"))
        assertEquals(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc",
            AndroidAuth.prepareOAuthUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc")
        )
    }

    @Test
    fun successfulCallbackParsesTheSingleUseHandoff() {
        val callback = AndroidAuth.parseCallback(
            "errorrtube://auth/callback?handoff=${"a".repeat(64)}"
        )
        assertEquals(AuthCallback.Handoff("a".repeat(64)), callback)
    }

    @Test
    fun cancellationAndInviteErrorsAreDecodedForDisplay() {
        assertEquals(
            AuthCallback.Error("Sign-in was cancelled"),
            AndroidAuth.parseCallback("errorrtube://auth/callback?error=Sign-in%20was%20cancelled")
        )
        assertEquals(
            AuthCallback.Error("Invite code expired. Ask the owner for a new invite link."),
            AndroidAuth.parseCallback(
                "errorrtube://auth/callback?error=Invite%20code%20expired.%20Ask%20the%20owner%20for%20a%20new%20invite%20link."
            )
        )
    }

    @Test
    fun foreignOrMalformedCallbacksAreNotAccepted() {
        assertTrue(AndroidAuth.parseCallback("https://movies.example.com/auth/callback?handoff=x") is AuthCallback.Ignore)
        assertTrue(AndroidAuth.parseCallback("errorrtube://other/callback?handoff=x") is AuthCallback.Ignore)
        assertTrue(AndroidAuth.parseCallback("errorrtube://auth/other?handoff=x") is AuthCallback.Ignore)
        assertTrue(AndroidAuth.parseCallback(null) is AuthCallback.Ignore)
        assertTrue(AndroidAuth.parseCallback("errorrtube://auth/callback?handoff=short") is AuthCallback.Error)
        assertTrue(AndroidAuth.parseCallback("errorrtube://auth/callback") is AuthCallback.Error)
    }

    @Test
    fun manualRetryEntryIncludesClientAndOptionalInvite() {
        assertEquals(
            "https://movies.example.com/api/auth/google?client=android",
            AndroidAuth.authEntryUrl("https://movies.example.com/")
        )
        val withInvite = AndroidAuth.authEntryUrl("https://movies.example.com", "inv abc&123")
        assertTrue(withInvite.contains("client=android"))
        assertTrue(withInvite.contains("invite=inv%20abc%26123"))
    }
}
