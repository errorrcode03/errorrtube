package com.errorrtube.firetv

import android.Manifest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebSecurityTest {

    @Test
    fun trustedNavigation_acceptsOnlyExactOrigin() {
        val trusted = "https://errorrtube.in"
        assertTrue(WebSecurity.isTrustedNavigation("https://errorrtube.in/", trusted))
        assertTrue(WebSecurity.isTrustedNavigation("https://errorrtube.in/watch?v=1", trusted))
        assertTrue(WebSecurity.isTrustedNavigation("https://ERRORRTUBE.in/#player", trusted))
        assertTrue(WebSecurity.isTrustedNavigation("about:blank", trusted))

        assertFalse(WebSecurity.isTrustedNavigation("https://errorrtube.in.evil.example/", trusted))
        assertFalse(WebSecurity.isTrustedNavigation("https://evil.example/?next=errorrtube.in", trusted))
        assertFalse(WebSecurity.isTrustedNavigation("http://errorrtube.in/", trusted))
        assertFalse(WebSecurity.isTrustedNavigation("https://errorrtube.in:8443/", trusted))
        assertFalse(WebSecurity.isTrustedNavigation("javascript:alert(1)", trusted))
        assertFalse(WebSecurity.isTrustedNavigation("https://errorrtube.in/", null))
    }

    @Test
    fun trustedNavigation_keepsPortsDistinct() {
        val trusted = "http://192.168.1.20:5000"
        assertTrue(WebSecurity.isTrustedNavigation("http://192.168.1.20:5000/#player", trusted))
        assertFalse(WebSecurity.isTrustedNavigation("http://192.168.1.20:5001/", trusted))
        assertFalse(WebSecurity.isTrustedNavigation("http://192.168.1.21:5000/", trusted))
    }

    @Test
    fun cleartextSubresources_areBlockedForPublicHosts() {
        val trusted = "https://errorrtube.in"
        assertTrue(WebSecurity.shouldBlockSubresource("http://example.com/script.js", trusted))
        assertTrue(WebSecurity.shouldBlockSubresource("http://8.8.8.8/stream", trusted))
        assertFalse(WebSecurity.shouldBlockSubresource("https://cdn.example.com/script.js", trusted))
        assertFalse(WebSecurity.shouldBlockSubresource("data:text/plain,hello", trusted))
    }

    @Test
    fun cleartextSubresources_areAllowedForLanAndLoopback() {
        val trusted = "http://192.168.1.20:5000"
        assertFalse(WebSecurity.shouldBlockSubresource("http://192.168.1.20:5000/api/stream", trusted))
        assertFalse(WebSecurity.shouldBlockSubresource("http://localhost:5000/x", trusted))
        assertFalse(WebSecurity.shouldBlockSubresource("http://127.0.0.1:5000/x", trusted))
        assertFalse(WebSecurity.shouldBlockSubresource("http://10.0.0.5:5000/x", trusted))
        assertFalse(WebSecurity.shouldBlockSubresource("http://172.20.0.4/x", trusted))
        assertFalse(WebSecurity.shouldBlockSubresource("http://[fd00::1]/x", trusted))
    }

    @Test
    fun privateHostClassification() {
        assertTrue(WebSecurity.isPrivateOrLocalHost("192.168.0.10"))
        assertTrue(WebSecurity.isPrivateOrLocalHost("10.1.2.3"))
        assertTrue(WebSecurity.isPrivateOrLocalHost("172.16.9.9"))
        assertTrue(WebSecurity.isPrivateOrLocalHost("100.101.102.103"))
        assertTrue(WebSecurity.isPrivateOrLocalHost("169.254.1.1"))
        assertTrue(WebSecurity.isPrivateOrLocalHost("localhost"))
        assertTrue(WebSecurity.isPrivateOrLocalHost("tv.local"))
        assertTrue(WebSecurity.isPrivateOrLocalHost("host.tailnet.ts.net"))
        assertFalse(WebSecurity.isPrivateOrLocalHost("example.com"))
        assertFalse(WebSecurity.isPrivateOrLocalHost("8.8.8.8"))
        assertFalse(WebSecurity.isPrivateOrLocalHost("192.169.1.1"))
    }

    @Test
    fun permissionPolicy_deniesByDefault() {
        val noAndroidPermissions = emptySet<String>()
        assertFalse(WebSecurity.shouldGrantRequest(arrayOf("android.webkit.resource.AUDIO_CAPTURE"), true, noAndroidPermissions))
        assertFalse(WebSecurity.shouldGrantRequest(arrayOf("android.webkit.resource.UNKNOWN"), true, noAndroidPermissions))
        assertFalse(WebSecurity.shouldGrantRequest(null, true, noAndroidPermissions))
        assertFalse(WebSecurity.shouldGrantRequest(arrayOf(), true, noAndroidPermissions))

        // Protected media (DRM) is allowed on the trusted page only.
        assertTrue(
            WebSecurity.shouldGrantRequest(
                arrayOf(WebSecurity.RESOURCE_PROTECTED_MEDIA_ID),
                true,
                noAndroidPermissions
            )
        )
        assertFalse(
            WebSecurity.shouldGrantRequest(
                arrayOf(WebSecurity.RESOURCE_PROTECTED_MEDIA_ID),
                false,
                noAndroidPermissions
            )
        )
    }

    @Test
    fun permissionPolicy_requiresAndroidGrantForCameraAndMic() {
        val withCamera = setOf(Manifest.permission.CAMERA)
        assertTrue(
            WebSecurity.shouldGrantRequest(
                arrayOf(WebSecurity.RESOURCE_VIDEO_CAPTURE),
                true,
                withCamera
            )
        )
        assertFalse(
            WebSecurity.shouldGrantRequest(
                arrayOf(WebSecurity.RESOURCE_AUDIO_CAPTURE),
                true,
                withCamera
            )
        )
        assertFalse(
            WebSecurity.shouldGrantRequest(
                arrayOf(WebSecurity.RESOURCE_VIDEO_CAPTURE),
                false,
                withCamera
            )
        )
    }

    @Test
    fun externalNavigation_onlyAllowsSafeSchemes() {
        assertTrue(WebSecurity.isSafeExternalUrl("https://example.com/help"))
        assertTrue(WebSecurity.isSafeExternalUrl("mailto:support@example.com"))
        assertFalse(WebSecurity.isSafeExternalUrl("http://example.com/help"))
        assertFalse(WebSecurity.isSafeExternalUrl("intent://scan/#Intent;scheme=zxing;end"))
        assertFalse(WebSecurity.isSafeExternalUrl(null))
        assertTrue(WebSecurity.isCallbackScheme("errorrtubetv://auth/callback?code=1"))
        assertTrue(WebSecurity.isCallbackScheme("errorrtube://auth/callback?code=1"))
        assertFalse(WebSecurity.isCallbackScheme("https://errorrtube.in/auth/callback"))
    }

    @Test
    fun normalizeOrigin_handlesDefaultPorts() {
        assertEquals("https://errorrtube.in:443", WebSecurity.normalizeOrigin("https://errorrtube.in"))
        assertEquals("http://192.168.1.20:5000", WebSecurity.normalizeOrigin("HTTP://192.168.1.20:5000/"))
        assertEquals(null, WebSecurity.normalizeOrigin("errorrtube.in"))
        assertEquals(null, WebSecurity.normalizeOrigin("ftp://errorrtube.in"))
    }
}
