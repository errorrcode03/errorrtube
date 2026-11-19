package com.errorrtube.firetv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateManagerTest {

    @Test
    fun parseUpdateStatus_detectsNewerVersion() {
        val json = """
            {
                "available": true,
                "versionCode": 5,
                "versionName": "1.2.0-firetv",
                "minVersionCode": 1,
                "required": false,
                "downloadUrl": "/api/download-fire-tv-apk",
                "sha256": "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
                "size": 15000000,
                "releaseNotes": "Fixes fullscreen playback and buffering"
            }
        """.trimIndent()

        val result = UpdateManager.parseUpdateStatus(json, currentVersionCode = 1)
        assertTrue("Should detect newer version", result is UpdateManager.CheckResult.UpdateAvailable)

        val info = (result as UpdateManager.CheckResult.UpdateAvailable).info
        assertEquals(5, info.versionCode)
        assertEquals("1.2.0-firetv", info.versionName)
        assertEquals(15000000L, info.size)
        assertEquals("abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890", info.sha256)
        assertFalse(info.required)
    }

    @Test
    fun parseUpdateStatus_marksRequiredWhenMinVersionExceedsCurrent() {
        val json = """
            {
                "available": true,
                "versionCode": 5,
                "versionName": "1.2.0-firetv",
                "minVersionCode": 3,
                "required": false,
                "downloadUrl": "/api/download-fire-tv-apk"
            }
        """.trimIndent()

        val result = UpdateManager.parseUpdateStatus(json, currentVersionCode = 2)
        assertTrue(result is UpdateManager.CheckResult.UpdateAvailable)
        val info = (result as UpdateManager.CheckResult.UpdateAvailable).info
        assertTrue("Update should be marked required because currentVersionCode (2) < minVersionCode (3)", info.required)
    }

    @Test
    fun parseUpdateStatus_ignoresEqualOrOlderVersion() {
        val json = """
            {
                "available": true,
                "versionCode": 2,
                "versionName": "1.0.1-firetv",
                "downloadUrl": "/api/download-fire-tv-apk"
            }
        """.trimIndent()

        // Current is equal
        val resultEqual = UpdateManager.parseUpdateStatus(json, currentVersionCode = 2)
        assertTrue("Equal version code is up to date", resultEqual is UpdateManager.CheckResult.UpToDate)

        // Current is newer
        val resultOlder = UpdateManager.parseUpdateStatus(json, currentVersionCode = 3)
        assertTrue("Older version code is up to date", resultOlder is UpdateManager.CheckResult.UpToDate)
    }

    @Test
    fun parseUpdateStatus_handlesUnavailableGracefully() {
        val json = """{"available": false}"""
        val result = UpdateManager.parseUpdateStatus(json, currentVersionCode = 1)
        assertTrue(result is UpdateManager.CheckResult.UpToDate)
    }

    @Test
    fun parseUpdateStatus_handlesCorruptJson() {
        val result = UpdateManager.parseUpdateStatus("NOT_JSON", currentVersionCode = 1)
        assertTrue(result is UpdateManager.CheckResult.Failure)
    }
}
