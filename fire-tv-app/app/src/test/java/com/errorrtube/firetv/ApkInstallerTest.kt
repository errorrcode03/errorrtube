package com.errorrtube.firetv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ApkInstallerTest {

    @Test
    fun buildPmInstallArgs_separatesFlags_andNeverBundles() {
        val path = "/data/local/tmp/app.apk"
        val args = ApkInstaller.buildPmInstallArgs(
            apkPath = path,
            options = ApkInstaller.InstallOptions(
                replaceExisting = true,
                allowDowngrade = true,
                grantRuntimePermissions = true
            ),
            sdkInt = 28,
            useCmdPackage = true
        )

        // Must never bundle flags into "-rdg"
        assertFalse("Arguments must not contain bundled '-rdg'", args.contains("-rdg"))

        // Flags must exist as individual distinct arguments
        assertTrue("Arguments must contain individual '-r'", args.contains("-r"))
        assertTrue("Arguments must contain individual '-d'", args.contains("-d"))
        assertTrue("Arguments must contain individual '-g'", args.contains("-g"))

        // Must end with the target APK path
        assertEquals(path, args.last())

        // Command header for Android 9 / Fire OS 7+
        assertEquals(listOf("cmd", "package", "install"), args.subList(0, 3))
    }

    @Test
    fun buildPmInstallArgs_fireOs5_api22_excludesPermissionFlag_andUsesPm() {
        val path = "/sdcard/Download/app.apk"
        val args = ApkInstaller.buildPmInstallArgs(
            apkPath = path,
            options = ApkInstaller.InstallOptions(
                replaceExisting = true,
                allowDowngrade = true,
                grantRuntimePermissions = true
            ),
            sdkInt = 22,
            useCmdPackage = false
        )

        // API 22 does not support "-g" (introduced in Android 6.0 / API 23)
        assertFalse("API 22 must not include '-g'", args.contains("-g"))
        assertTrue("API 22 must include '-r'", args.contains("-r"))
        assertTrue("API 22 must include '-d'", args.contains("-d"))

        // Base command must be "pm install"
        assertEquals("pm", args[0])
        assertEquals("install", args[1])
        assertEquals(path, args.last())
    }

    @Test
    fun buildPmInstallArgs_respectsDisabledFlags() {
        val args = ApkInstaller.buildPmInstallArgs(
            apkPath = "/tmp/test.apk",
            options = ApkInstaller.InstallOptions(
                replaceExisting = false,
                allowDowngrade = false,
                grantRuntimePermissions = false,
                allowTest = false
            ),
            sdkInt = 28
        )

        assertFalse(args.contains("-r"))
        assertFalse(args.contains("-d"))
        assertFalse(args.contains("-g"))
        assertFalse(args.contains("-t"))
    }

    @Test
    fun buildPmInstallArgs_handlesTargetUserAndInstallerName() {
        val args = ApkInstaller.buildPmInstallArgs(
            apkPath = "/tmp/test.apk",
            options = ApkInstaller.InstallOptions(
                user = 0,
                installerPackageName = "com.errorrtube.firetv"
            ),
            sdkInt = 28
        )

        val userIdx = args.indexOf("--user")
        assertTrue(userIdx >= 0)
        assertEquals("0", args[userIdx + 1])

        val installerIdx = args.indexOf("-i")
        assertTrue(installerIdx >= 0)
        assertEquals("com.errorrtube.firetv", args[installerIdx + 1])
    }

    @Test
    fun parsePmOutput_recognizesSuccess() {
        val result = ApkInstaller.parsePmOutput(
            exitCode = 0,
            stdout = "Success\n",
            stderr = ""
        )

        assertTrue(result is ApkInstaller.InstallResult.Success)
        assertEquals("APK installed successfully.", (result as ApkInstaller.InstallResult.Success).message)
    }

    @Test
    fun parsePmOutput_diagnosesMalformedArgumentException() {
        val stderr = """
            java.lang.IllegalArgumentException:
            No argument expected after '-rdg'
            at android.os.ShellCommand.getNextOption()
            at com.android.server.pm.PackageManagerShellCommand.makeInstallParams()
            at com.android.server.pm.PackageManagerShellCommand.runInstall()
        """.trimIndent()

        val result = ApkInstaller.parsePmOutput(
            exitCode = 255,
            stdout = "",
            stderr = stderr
        )

        assertTrue(result is ApkInstaller.InstallResult.Failure)
        val failure = result as ApkInstaller.InstallResult.Failure
        assertEquals("MALFORMED_ARGUMENT", failure.errorCode)
        assertTrue(failure.message.contains("Malformed package manager option"))
    }

    @Test
    fun parsePmOutput_diagnosesSignatureMismatch() {
        val result = ApkInstaller.parsePmOutput(
            exitCode = 1,
            stdout = "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package com.errorrtube.firetv signatures do not match previously installed version; ignoring!]\n",
            stderr = ""
        )

        assertTrue(result is ApkInstaller.InstallResult.Failure)
        val failure = result as ApkInstaller.InstallResult.Failure
        assertEquals("INSTALL_FAILED_UPDATE_INCOMPATIBLE", failure.errorCode)
        assertTrue(failure.message.contains("signature mismatch"))
    }

    @Test
    fun parsePmOutput_diagnosesVersionDowngrade() {
        val result = ApkInstaller.parsePmOutput(
            exitCode = 1,
            stdout = "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]\n",
            stderr = ""
        )

        assertTrue(result is ApkInstaller.InstallResult.Failure)
        val failure = result as ApkInstaller.InstallResult.Failure
        assertEquals("INSTALL_FAILED_VERSION_DOWNGRADE", failure.errorCode)
        assertTrue(failure.message.contains("Downgrade flag (-d) is required"))
    }

    @Test
    fun parsePmOutput_diagnosesInsufficientStorage() {
        val result = ApkInstaller.parsePmOutput(
            exitCode = 1,
            stdout = "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]\n",
            stderr = ""
        )

        assertTrue(result is ApkInstaller.InstallResult.Failure)
        val failure = result as ApkInstaller.InstallResult.Failure
        assertEquals("INSTALL_FAILED_INSUFFICIENT_STORAGE", failure.errorCode)
        assertTrue(failure.message.contains("Insufficient storage space"))
    }

    @Test
    fun buildShellCommandString_quotesPathsWithSpaces() {
        val args = listOf("pm", "install", "-r", "-d", "-g", "/sdcard/Download/errorrTube Fire TV.apk")
        val cmd = ApkInstaller.buildShellCommandString(args)

        assertEquals("pm install -r -d -g \"/sdcard/Download/errorrTube Fire TV.apk\"", cmd)
    }
}
