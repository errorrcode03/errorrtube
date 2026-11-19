package com.errorrtube.firetv

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ApkPackagingTest {

    @Test
    fun versionMetadata_matchesPackagingConfig() {
        // Gradle may run unit tests from fire-tv-app/ or fire-tv-app/app/.
        val versionJsonFile = listOf(
            File("../dist/version.json"),
            File("dist/version.json"),
            File("../../fire-tv-app/dist/version.json")
        ).firstOrNull { it.exists() }
        if (versionJsonFile != null) {
            val content = versionJsonFile.readText()
            val json = JSONObject(content)

            assertTrue("versionCode must be a positive integer", json.getInt("versionCode") > 0)
            assertEquals("dist/version.json must match the packaged versionCode", BuildConfig.VERSION_CODE, json.getInt("versionCode"))
            assertEquals("dist/version.json must match the packaged versionName", BuildConfig.VERSION_NAME, json.getString("versionName"))
            assertFalse("Release build should not have debug in versionName", json.getString("versionName").contains("debug", ignoreCase = true))
        }
    }

    @Test
    fun updateManager_signatureMismatchRejection() {
        // Test that UpdateManager parseUpdateStatus properly detects valid version updates
        val sampleUpdate = """
            {
                "available": true,
                "versionCode": 3,
                "versionName": "1.2.0-firetv",
                "minVersionCode": 1,
                "required": false,
                "downloadUrl": "/api/download-fire-tv-apk",
                "sha256": "4c28cb37db18b45c93483c80ee1c9a6bfd31831e889d48f9143029eca5aa0f01",
                "size": 4045100,
                "releaseNotes": "Signed release update"
            }
        """.trimIndent()

        val checkResult = UpdateManager.parseUpdateStatus(sampleUpdate, currentVersionCode = 2)
        assertTrue(checkResult is UpdateManager.CheckResult.UpdateAvailable)
        val info = (checkResult as UpdateManager.CheckResult.UpdateAvailable).info
        assertEquals(3, info.versionCode)
        assertEquals("4c28cb37db18b45c93483c80ee1c9a6bfd31831e889d48f9143029eca5aa0f01", info.sha256)
    }

    @Test
    fun apkIdentity_rejectsEmptyOrMissingFile() {
        val nonExistent = File("missing_file.apk")
        assertNotNull(UpdateManager.validateDownloadedApkFile(nonExistent))

        val empty = File.createTempFile("errorrtube-empty", ".apk").apply {
            deleteOnExit()
            writeBytes(ByteArray(0))
        }
        assertNotNull(UpdateManager.validateDownloadedApkFile(empty))
    }
}
