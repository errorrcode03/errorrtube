package com.errorrtube.firetv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerTargetParserTest {

    @Test
    fun parse_productionHttpsUrl() {
        val res = ServerTargetParser.parse("https://errorrtube.in")
        assertTrue(res is ParseResult.Success)
        val target = (res as ParseResult.Success).target
        assertEquals("https://errorrtube.in", target.origin)
        assertEquals("errorrtube.in", target.host)
        assertEquals(443, target.port)
    }

    @Test
    fun parse_lanHttpAddress() {
        val res = ServerTargetParser.parse("http://192.168.1.50:5000")
        assertTrue(res is ParseResult.Success)
        val target = (res as ParseResult.Success).target
        assertEquals("http://192.168.1.50:5000", target.origin)
        assertEquals(5000, target.port)
    }

    @Test
    fun parse_rejectsLoopback() {
        val res = ServerTargetParser.parse("http://127.0.0.1:5000")
        assertTrue(res is ParseResult.Failure)
        assertEquals(ParseError.LOOPBACK, (res as ParseResult.Failure).reason)
    }

    @Test
    fun parse_rejectsCleartextPublicHttp() {
        val res = ServerTargetParser.parse("http://example.com")
        assertTrue(res is ParseResult.Failure)
        assertEquals(ParseError.CLEARTEXT, (res as ParseResult.Failure).reason)
    }
}
