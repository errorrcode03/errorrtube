package com.errorrtube.firetv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HealthIdentityTest {

    @Test
    fun acceptsErrorrTubeHealthPayload() {
        val body = """{"app":"errorrTube","status":"healthy","uptime":12}"""
        assertEquals(HealthResult.Ok, HealthIdentity.evaluate(200, body))
    }

    @Test
    fun rejectsGenericHealthyResponse() {
        // Any random service can answer {healthy:true}; it must never be treated
        // as the errorrTube host that receives the privileged JavaScript bridge.
        val body = """{"healthy":true}"""
        val result = HealthIdentity.evaluate(200, body)
        assertTrue(result is HealthResult.WrongApp)
    }

    @Test
    fun rejectsWrongApplicationName() {
        val body = """{"app":"some-other-app","status":"healthy"}"""
        assertTrue(HealthIdentity.evaluate(200, body) is HealthResult.WrongApp)
    }

    @Test
    fun rejectsCaseSpoofedName() {
        val body = """{"app":"errorrtube","status":"healthy"}"""
        assertTrue(HealthIdentity.evaluate(200, body) is HealthResult.WrongApp)
    }

    @Test
    fun rejectsNonJsonBodiesAndEmptyBodies() {
        assertTrue(HealthIdentity.evaluate(200, "<html>hello</html>") is HealthResult.WrongApp)
        assertTrue(HealthIdentity.evaluate(200, "") is HealthResult.WrongApp)
    }

    @Test
    fun rejectsUnhealthyStatus() {
        val body = """{"app":"errorrTube","status":"degraded"}"""
        assertTrue(HealthIdentity.evaluate(200, body) is HealthResult.HttpError)
    }

    @Test
    fun mapsAuthAndServerErrors() {
        assertEquals(HealthResult.NeedsSignIn(401), HealthIdentity.evaluate(401, ""))
        assertEquals(HealthResult.NeedsSignIn(403), HealthIdentity.evaluate(403, ""))
        assertEquals(HealthResult.HttpError(503), HealthIdentity.evaluate(503, "{}"))
        assertTrue(HealthIdentity.evaluate(404, "") is HealthResult.HttpError)
    }

    @Test
    fun accessProxyRedirectsContinueIntoTheWebViewSignIn() {
        for (code in listOf(301, 302, 303, 307, 308)) {
            assertEquals(HealthResult.NeedsSignIn(code), HealthIdentity.evaluate(code, ""))
        }
        // A non-navigation 3xx still cannot prove server identity.
        assertTrue(HealthIdentity.evaluate(304, "") is HealthResult.WrongApp)
    }

    @Test
    fun missingStatusStillRequiresExactIdentity() {
        assertEquals(HealthResult.Ok, HealthIdentity.evaluate(200, """{"app":"errorrTube"}"""))
        assertTrue(HealthIdentity.evaluate(200, """{"healthy":true,"status":"healthy"}""") is HealthResult.WrongApp)
    }
}
