package com.errorrtube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerTargetParserTest {

    private fun success(input: String, fallback: String? = null): ServerTarget {
        val result = ServerTargetParser.parse(input, fallback)
        assertTrue("Expected success for $input but got $result", result is ParseResult.Success)
        return (result as ParseResult.Success).target
    }

    private fun failure(input: String, fallback: String? = null): ParseError {
        val result = ServerTargetParser.parse(input, fallback)
        assertTrue("Expected failure for $input but got $result", result is ParseResult.Failure)
        return (result as ParseResult.Failure).reason
    }

    @Test
    fun privateLanIpWithHttpIsAllowed() {
        val target = success("http://192.168.1.20:5000")
        assertEquals("http://192.168.1.20:5000", target.origin)
        assertEquals("192.168.1.20", target.host)
        assertEquals(5000, target.port)
        assertEquals("192.168.1.20:5000", target.hostPort)
        assertFalse(target.isPairing)
        assertEquals("http://192.168.1.20:5000/", target.loadUrl)
    }

    @Test
    fun barePrivateIpDefaultsToHttp() {
        val target = success("192.168.1.20:5000")
        assertEquals("http://192.168.1.20:5000", target.origin)
    }

    @Test
    fun barePublicHostDefaultsToHttps() {
        val target = success("stream.example.com")
        assertEquals("https://stream.example.com", target.origin)
    }

    @Test
    fun publicHttpIsRejected() {
        assertEquals(ParseError.CLEARTEXT, failure("http://stream.example.com"))
        assertEquals(ParseError.CLEARTEXT, failure("http://8.8.8.8:5000"))
    }

    @Test
    fun localhostMeansThePhoneAndIsRejected() {
        assertEquals(ParseError.LOOPBACK, failure("http://localhost:5000"))
        assertEquals(ParseError.LOOPBACK, failure("http://127.0.0.1:5000"))
        assertEquals(ParseError.LOOPBACK, failure("http://[::1]:5000"))
        assertEquals(ParseError.LOOPBACK, failure("localhost:5000"))
    }

    @Test
    fun privateRangesAreAcceptedOverHttp() {
        for (input in listOf(
            "http://10.0.0.5:5000",
            "http://172.16.0.5:5000",
            "http://172.31.255.1:5000",
            "http://192.168.0.5:5000",
            "http://100.64.0.1:5000",
            "http://100.127.255.1:5000",
            "http://169.254.10.1:5000"
        )) {
            success(input)
        }
        assertEquals(ParseError.CLEARTEXT, failure("http://172.32.0.5:5000"))
        assertEquals(ParseError.CLEARTEXT, failure("http://100.128.0.1:5000"))
    }

    @Test
    fun localHostnameSuffixesAreAcceptedOverHttp() {
        success("http://mypc.local:5000")
        success("http://mypc.lan:5000")
        success("http://mypc.home.arpa:5000")
        success("http://mypc.tailscale-mesh.ts.net:5000")
        success("http://mypc:5000")
    }

    @Test
    fun httpsIsAllowedForPublicTunnelHosts() {
        val target = success("https://example.trycloudflare.com/#section")
        assertEquals("https://example.trycloudflare.com", target.origin)
        assertEquals("https://example.trycloudflare.com/", target.loadUrl)
    }

    @Test
    fun pairingLinkPreservesTheFragmentButNotInOrigin() {
        val target = success("http://192.168.1.20:5000/#pair=${"a".repeat(32)}&network=lan")
        assertEquals("http://192.168.1.20:5000", target.origin)
        assertEquals("http://192.168.1.20:5000/#pair=${"a".repeat(32)}&network=lan", target.loadUrl)
        assertTrue(target.isPairing)
        assertFalse(target.toString().contains("pair="))
    }

    @Test
    fun pairingNavigationForcesANetworkLoadBeforeTheFragment() {
        val target = success("http://192.168.1.20:5000/#pair=${"a".repeat(32)}&network=lan")
        val fresh = target.freshPairingLoadUrl(1234L)
        assertEquals(
            "http://192.168.1.20:5000/?__rt_pair_refresh=1234#pair=${"a".repeat(32)}&network=lan",
            fresh
        )
    }

    @Test
    fun pairingNavigationKeepsAnExistingQueryString() {
        val target = success("https://tunnel.example.com/?pair=${"b".repeat(32)}&network=remote")
        val fresh = target.freshPairingLoadUrl(99L)
        assertEquals(
            "https://tunnel.example.com/?pair=${"b".repeat(32)}&network=remote&__rt_pair_refresh=99",
            fresh
        )
    }

    @Test
    fun nonPairingNavigationIsNotModified() {
        val target = success("http://192.168.1.20:5000")
        assertEquals("http://192.168.1.20:5000/", target.freshPairingLoadUrl(1234L))
    }

    @Test
    fun pairingLinkInQueryIsAccepted() {
        val target = success("https://tunnel.example.com/?pair=${"b".repeat(32)}&network=remote")
        assertTrue(target.isPairing)
        assertTrue(target.loadUrl.contains("pair=${"b".repeat(32)}"))
    }

    @Test
    fun remoteCloudflarePairingLinkKeepsTheTunnelHostname() {
        val code = "f".repeat(32)
        val target = success("https://current-tunnel.trycloudflare.com/#pair=$code&network=remote")
        assertEquals("https://current-tunnel.trycloudflare.com", target.origin)
        assertEquals("current-tunnel.trycloudflare.com", target.host)
        assertEquals(443, target.port)
        assertTrue(target.isPairing)
        assertEquals("https://current-tunnel.trycloudflare.com/#pair=$code&network=remote", target.loadUrl)

        val fresh = target.freshPairingLoadUrl(4242L)
        assertEquals(
            "https://current-tunnel.trycloudflare.com/?__rt_pair_refresh=4242#pair=$code&network=remote",
            fresh
        )
        assertTrue(fresh.startsWith("https://current-tunnel.trycloudflare.com/"))
    }

    @Test
    fun newRemotePairingLinkDoesNotFallBackToASavedLanOrigin() {
        val code = "1".repeat(32)
        val target = success(
            "https://new-current-tunnel.trycloudflare.com/#pair=$code&network=remote",
            "http://192.168.1.20:5000"
        )
        assertEquals("https://new-current-tunnel.trycloudflare.com", target.origin)
        assertTrue(target.loadUrl.startsWith("https://new-current-tunnel.trycloudflare.com/"))
        assertFalse(target.loadUrl.contains("192.168.1.20"))
    }

    @Test
    fun cloudflarePairingLinksRequireHttps() {
        assertEquals(
            ParseError.CLEARTEXT,
            failure("http://current-tunnel.trycloudflare.com/#pair=22222222222222222222222222222222&network=remote")
        )
    }

    @Test
    fun pairingLinkWithMixedQueryAndFragmentKeepsTheRemoteHostAndCode() {
        val code = "3".repeat(32)
        val target = success("https://tunnel.example.com/?network=remote#pair=$code")
        assertEquals("https://tunnel.example.com", target.origin)
        assertEquals("https://tunnel.example.com/?network=remote#pair=$code", target.loadUrl)
        val fresh = target.freshPairingLoadUrl(7L)
        assertEquals(
            "https://tunnel.example.com/?network=remote&__rt_pair_refresh=7#pair=$code",
            fresh
        )
    }

    @Test
    fun localhostPairingLinkIsStillRejectedWithGuidance() {
        assertEquals(
            ParseError.LOOPBACK,
            failure("http://localhost:5000/#pair=44444444444444444444444444444444&network=lan")
        )
        assertEquals(
            ParseError.LOOPBACK,
            failure("http://127.0.0.1:5000/?pair=55555555555555555555555555555555&network=lan")
        )
        assertEquals(ParseError.LOOPBACK, failure("http://localhost"))
        assertEquals(ParseError.LOOPBACK, failure("http://127.0.0.1"))
        assertEquals(ParseError.LOOPBACK, failure("localhost"))
        assertEquals(ParseError.LOOPBACK, failure("127.0.0.1"))
    }

    @Test
    fun newRemotePairingLinkDoesNotFallBackToPreviousRemoteOrigin() {
        val code = "9".repeat(32)
        val target = success(
            "https://new-tunnel.trycloudflare.com/#pair=$code&network=remote",
            "https://old-stale-tunnel.trycloudflare.com"
        )
        assertEquals("https://new-tunnel.trycloudflare.com", target.origin)
        assertEquals("new-tunnel.trycloudflare.com", target.host)
        assertTrue(target.loadUrl.startsWith("https://new-tunnel.trycloudflare.com/"))
        assertFalse(target.loadUrl.contains("old-stale-tunnel"))
    }

    @Test
    fun barePairCodeOnSavedRemoteOriginKeepsTheTunnelHostname() {
        val code = "6".repeat(32)
        val target = success(code, "https://saved-tunnel.trycloudflare.com")
        assertEquals("https://saved-tunnel.trycloudflare.com", target.origin)
        assertEquals("https://saved-tunnel.trycloudflare.com/#pair=$code&network=remote", target.loadUrl)
        assertTrue(target.freshPairingLoadUrl(1L).startsWith("https://saved-tunnel.trycloudflare.com/"))
    }

    @Test
    fun invalidPairCodeIsRejected() {
        assertEquals(ParseError.PAIR_CODE, failure("http://192.168.1.20:5000/#pair=not-a-code"))
        assertEquals(ParseError.PAIR_CODE, failure("http://192.168.1.20:5000/?pairCode=short"))
    }

    @Test
    fun barePairCodeUsesSavedOrigin() {
        val target = success("c".repeat(32), "http://192.168.1.20:5000")
        assertTrue(target.isPairing)
        assertEquals("http://192.168.1.20:5000", target.origin)
        assertEquals("http://192.168.1.20:5000/#pair=${"c".repeat(32)}&network=lan", target.loadUrl)
    }

    @Test
    fun barePairCodeWithoutSavedOriginIsRejected() {
        assertEquals(ParseError.PAIR_CODE_WITHOUT_SERVER, failure("d".repeat(32)))
    }

    @Test
    fun barePairCodeOnHttpsSavedOriginUsesRemoteNetwork() {
        val target = success("e".repeat(32), "https://stream.example.com")
        assertTrue(target.isPairing)
        assertTrue(target.loadUrl.contains("network=remote"))
    }

    @Test
    fun inviteLinkIsAcceptedAndKeptOutOfTheLoadUrl() {
        val target = success("https://errorrtube.in/?invite=inv_1234567890abcdef")
        assertEquals("https://errorrtube.in", target.origin)
        assertEquals("inv_1234567890abcdef", target.inviteCode)
        assertEquals("https://errorrtube.in/", target.loadUrl)
        assertFalse(target.isPairing)
    }

    @Test
    fun bareInviteCodeUsesSavedOrigin() {
        val target = success("inv_1234567890abcdef", "https://errorrtube.in")
        assertEquals("https://errorrtube.in", target.origin)
        assertEquals("inv_1234567890abcdef", target.inviteCode)
    }

    @Test
    fun invalidInviteCodeIsRejected() {
        assertEquals(
            ParseError.INVITE_CODE,
            failure("https://errorrtube.in/?invite=not%20a%20code")
        )
        assertEquals(
            ParseError.INVITE_CODE_WITHOUT_SERVER,
            failure("inv_1234567890abcdef")
        )
    }

    @Test
    fun pathsAreRejected() {
        assertEquals(ParseError.PATH, failure("http://192.168.1.20:5000/errorrtube"))
        assertEquals(ParseError.PATH, failure("https://stream.example.com/subpath"))
    }

    @Test
    fun userInfoIsRejected() {
        assertEquals(ParseError.USERINFO, failure("http://user:pass@192.168.1.20:5000"))
    }

    @Test
    fun unsupportedSchemesAreRejected() {
        assertEquals(ParseError.UNSUPPORTED_SCHEME, failure("ftp://192.168.1.20:5000"))
        assertEquals(ParseError.UNSUPPORTED_SCHEME, failure("javascript://alert(1)"))
    }

    @Test
    fun emptyInputIsRejected() {
        assertEquals(ParseError.EMPTY, failure("   "))
    }

    @Test
    fun defaultPortsAreOmittedFromOrigin() {
        assertEquals("http://192.168.1.20", success("http://192.168.1.20:80").origin)
        assertEquals("https://stream.example.com", success("https://stream.example.com:443").origin)
    }

    @Test
    fun ipv6PrivateHostsAreSupported() {
        success("http://[fd00::1]:5000")
        assertEquals(ParseError.LOOPBACK, failure("http://[::1]:5000"))
        assertEquals(ParseError.CLEARTEXT, failure("http://[2001:4860:4860::8888]:5000"))
    }

    @Test
    fun malformedAddressesAreRejected() {
        assertEquals(ParseError.INVALID_URL, failure("http://"))
        assertEquals(ParseError.INVALID_URL, failure("http://192.168.1.20:notaport"))
        assertEquals(ParseError.INVALID_HOST, failure("http://0.0.0.0:5000"))
    }

    @Test
    fun privateHostDetectionIsPureAndCoversCommonRanges() {
        assertTrue(ServerTargetParser.isPrivateNetworkHost("192.168.1.1"))
        assertTrue(ServerTargetParser.isPrivateNetworkHost("10.1.2.3"))
        assertTrue(ServerTargetParser.isPrivateNetworkHost("172.20.0.1"))
        assertTrue(ServerTargetParser.isPrivateNetworkHost("100.100.1.1"))
        assertFalse(ServerTargetParser.isPrivateNetworkHost("8.8.8.8"))
        assertFalse(ServerTargetParser.isPrivateNetworkHost("example.com"))
        assertTrue(ServerTargetParser.isPrivateNetworkHost("printer.local"))
    }
}
