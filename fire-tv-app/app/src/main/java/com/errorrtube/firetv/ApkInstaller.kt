package com.errorrtube.firetv

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.content.FileProvider
import java.io.File

/**
 * Handles APK installation and updates on Fire TV and Android devices.
 *
 * Resolves the Android PackageManagerShellCommand parsing defect where bundling
 * flags (e.g. "-rdg") causes:
 * java.lang.IllegalArgumentException: No argument expected after '-rdg'
 * at android.os.ShellCommand.getNextOption()
 */
object ApkInstaller {

    const val TAG = "ErrorrTubeInstaller"

    /**
     * Installation configuration options.
     */
    data class InstallOptions(
        val replaceExisting: Boolean = true,
        val allowDowngrade: Boolean = true,
        val grantRuntimePermissions: Boolean = true,
        val allowTest: Boolean = true,
        val user: Int? = null,
        val installerPackageName: String? = null
    )

    /**
     * Diagnostic logger interface for testing and telemetry.
     */
    interface Logger {
        fun d(tag: String, msg: String)
        fun i(tag: String, msg: String)
        fun w(tag: String, msg: String)
        fun e(tag: String, msg: String, throwable: Throwable? = null)
    }

    object DefaultLogger : Logger {
        override fun d(tag: String, msg: String) {
            try { android.util.Log.d(tag, msg) } catch (_: Throwable) { println("[$tag] DEBUG: $msg") }
        }
        override fun i(tag: String, msg: String) {
            try { android.util.Log.i(tag, msg) } catch (_: Throwable) { println("[$tag] INFO: $msg") }
        }
        override fun w(tag: String, msg: String) {
            try { android.util.Log.w(tag, msg) } catch (_: Throwable) { println("[$tag] WARN: $msg") }
        }
        override fun e(tag: String, msg: String, throwable: Throwable?) {
            try { android.util.Log.e(tag, msg, throwable) } catch (_: Throwable) {
                println("[$tag] ERROR: $msg ${throwable?.message ?: ""}")
            }
        }
    }

    /**
     * Command execution abstraction to allow unit testing without spawning actual OS processes.
     */
    interface CommandRunner {
        fun run(command: List<String>): ExecutionResult
    }

    data class ExecutionResult(
        val exitCode: Int,
        val stdout: String,
        val stderr: String
    )

    object ProcessCommandRunner : CommandRunner {
        override fun run(command: List<String>): ExecutionResult {
            return try {
                val process = ProcessBuilder(command).start()
                val stdout = process.inputStream.bufferedReader().use { it.readText() }
                val stderr = process.errorStream.bufferedReader().use { it.readText() }
                val exitCode = process.waitFor()
                ExecutionResult(exitCode, stdout.trim(), stderr.trim())
            } catch (e: Exception) {
                ExecutionResult(-1, "", e.message ?: "Process execution failed")
            }
        }
    }

    /**
     * Outcome of an installation attempt.
     */
    sealed class InstallResult {
        data class Success(val message: String) : InstallResult()
        data class Failure(
            val errorCode: String,
            val message: String,
            val rawOutput: String
        ) : InstallResult()
        data class PromptUser(val intent: Intent) : InstallResult()
    }

    /**
     * Constructs the package manager installation command arguments.
     *
     * IMPORTANT:
     * Installation flags MUST be passed as separate distinct arguments (e.g. "-r", "-d", "-g").
     * Combining them into "-rdg" causes ShellCommand.getNextOption() to treat the remaining
     * characters ("dg") as an attached option argument value for "-r", throwing:
     * java.lang.IllegalArgumentException: No argument expected after '-rdg'.
     *
     * Compatibility:
     * - Android >= 24 (Fire OS 6, 7, 8): uses "cmd package install" (or "pm install" fallback).
     * - Android < 24 (Fire OS 5): uses "pm install".
     * - Flag "-g" (GRANT_RUNTIME_PERMISSIONS): Only available on Android 6.0+ (API 23+).
     *   Passing "-g" on API 21/22 causes installation failure due to unknown option.
     */
    fun buildPmInstallArgs(
        apkPath: String,
        options: InstallOptions = InstallOptions(),
        sdkInt: Int = Build.VERSION.SDK_INT,
        useCmdPackage: Boolean = (sdkInt >= 24)
    ): List<String> {
        require(apkPath.isNotBlank()) { "APK path must not be blank" }

        val command = mutableListOf<String>()

        // 1. Base command selection
        if (useCmdPackage) {
            command.add("cmd")
            command.add("package")
            command.add("install")
        } else {
            command.add("pm")
            command.add("install")
        }

        // 2. Separate flags: DO NOT COMBINE (e.g. no "-rdg")
        if (options.replaceExisting) {
            command.add("-r")
        }

        if (options.allowDowngrade) {
            command.add("-d")
        }

        // 3. Android version compatibility check for runtime permissions
        if (options.grantRuntimePermissions && sdkInt >= 23) {
            command.add("-g")
        }

        if (options.allowTest) {
            command.add("-t")
        }

        // 4. Target user (if multi-user / work profile on API >= 24)
        if (options.user != null && sdkInt >= 24) {
            command.add("--user")
            command.add(options.user.toString())
        }

        // 5. Installer package name (takes an argument)
        if (!options.installerPackageName.isNullOrBlank()) {
            command.add("-i")
            command.add(options.installerPackageName)
        }

        // 6. Absolute path to the APK
        command.add(apkPath)

        return command
    }

    /**
     * Converts argument list to properly quoted shell command string.
     */
    fun buildShellCommandString(args: List<String>): String {
        return args.joinToString(" ") { arg ->
            if (arg.contains(" ") || arg.contains("\"") || arg.contains("'")) {
                "\"" + arg.replace("\"", "\\\"") + "\""
            } else {
                arg
            }
        }
    }

    /**
     * Parses package manager stdout/stderr and classifies the result.
     */
    fun parsePmOutput(exitCode: Int, stdout: String, stderr: String): InstallResult {
        val combined = listOf(stdout, stderr)
            .filter { it.isNotBlank() }
            .joinToString("\n")
            .trim()

        if (combined.contains("Success", ignoreCase = true)) {
            return InstallResult.Success("APK installed successfully.")
        }

        // Detect malformed command arguments error
        if (combined.contains("No argument expected after", ignoreCase = true) ||
            combined.contains("IllegalArgumentException", ignoreCase = true)) {
            return InstallResult.Failure(
                errorCode = "MALFORMED_ARGUMENT",
                message = "Malformed package manager option: $combined",
                rawOutput = combined
            )
        }

        // Extract PackageManager failure code: Failure [INSTALL_FAILED_...] or Failure [INSTALL_FAILED_...: details]
        val failureRegex = Regex("Failure\\s+\\[([A-Z0-9_]+)(?::[^\\]]*)?\\]")
        val match = failureRegex.find(combined)
        val errorCode = match?.groupValues?.get(1) ?: "INSTALL_FAILED_UNKNOWN"

        val friendlyMessage = when (errorCode) {
            "INSTALL_FAILED_ALREADY_EXISTS" ->
                "Application is already installed. The replace flag (-r) is required."
            "INSTALL_FAILED_VERSION_DOWNGRADE" ->
                "A newer version of errorrTube is already installed. Downgrade flag (-d) is required."
            "INSTALL_FAILED_UPDATE_INCOMPATIBLE" ->
                "Update signature mismatch. The previous installation has a different signing certificate. Please uninstall the old version first."
            "INSTALL_FAILED_INSUFFICIENT_STORAGE" ->
                "Insufficient storage space available on the Fire TV device."
            "INSTALL_PARSE_FAILED_NOT_APK", "INSTALL_PARSE_FAILED_BAD_MANIFEST" ->
                "The APK file is corrupt or not a valid Android application package."
            "INSTALL_FAILED_INVALID_APK" ->
                "The APK package is invalid or incompatible with this device."
            "INSTALL_FAILED_TEST_ONLY" ->
                "The APK is marked test-only. Flag (-t) is required."
            "INSTALL_FAILED_DEXOPT" ->
                "Failed to optimize application DEX bytecode during installation."
            "INSTALL_FAILED_OLDER_SDK" ->
                "The APK requires a newer Android version than this Fire TV device supports."
            "INSTALL_FAILED_CONFLICTING_PROVIDER" ->
                "Content provider conflict with another installed application."
            "INSTALL_FAILED_USER_RESTRICTED" ->
                "Installation is restricted by device policy or parental controls."
            else -> {
                if (combined.contains("Permission Denial", ignoreCase = true) ||
                    combined.contains("SecurityException", ignoreCase = true)) {
                    "Permission denied executing package manager shell command."
                } else if (combined.isNotEmpty()) {
                    "Installation failed: $combined"
                } else {
                    "Installation failed with exit code $exitCode."
                }
            }
        }

        return InstallResult.Failure(
            errorCode = errorCode,
            message = friendlyMessage,
            rawOutput = combined
        )
    }

    /**
     * Builds an Intent to trigger the standard Android/Fire OS Package Installer UI.
     * Used for non-root environments or when shell execution lacks INSTALL_PACKAGES permission.
     */
    fun createInstallIntent(context: Context, apkFile: File): Intent {
        val intent = Intent(Intent.ACTION_VIEW).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            val authority = "${context.packageName}.fileprovider"
            val apkUri: Uri = FileProvider.getUriForFile(context, authority, apkFile)
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive")
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } else {
            intent.setDataAndType(Uri.fromFile(apkFile), "application/vnd.android.package-archive")
        }

        return intent
    }

    /**
     * Executes APK installation with diagnostics and automatic fallback to Intent installer.
     */
    fun install(
        context: Context,
        apkFile: File,
        options: InstallOptions = InstallOptions(),
        runner: CommandRunner = ProcessCommandRunner,
        logger: Logger = DefaultLogger,
        sdkInt: Int = Build.VERSION.SDK_INT
    ): InstallResult {
        logger.i(TAG, "Starting APK installation for: ${apkFile.absolutePath} (size: ${apkFile.length()} bytes)")
        logger.i(TAG, "Device: ${Build.MANUFACTURER} ${Build.MODEL}, SDK: $sdkInt, Release: ${Build.VERSION.RELEASE}")

        if (!apkFile.exists()) {
            val err = "APK file does not exist at ${apkFile.absolutePath}"
            logger.e(TAG, err)
            return InstallResult.Failure("FILE_NOT_FOUND", err, "")
        }

        if (!apkFile.canRead()) {
            val err = "Cannot read APK file at ${apkFile.absolutePath}"
            logger.e(TAG, err)
            return InstallResult.Failure("FILE_UNREADABLE", err, "")
        }

        // Try privileged / shell execution first (e.g. root or system)
        val args = buildPmInstallArgs(
            apkPath = apkFile.absolutePath,
            options = options,
            sdkInt = sdkInt
        )
        logger.d(TAG, "Executing install command args: $args")

        val result = runner.run(args)
        logger.d(TAG, "Install execution result: exitCode=${result.exitCode}, stdout='${result.stdout}', stderr='${result.stderr}'")

        val parsed = parsePmOutput(result.exitCode, result.stdout, result.stderr)

        when (parsed) {
            is InstallResult.Success -> {
                logger.i(TAG, "Installation succeeded via package manager command.")
                return parsed
            }
            is InstallResult.Failure -> {
                // If the failure was due to permission denial (standard non-root app context),
                // fall back to standard Android Package Installer UI intent.
                if (parsed.errorCode == "INSTALL_FAILED_UNKNOWN" &&
                    (parsed.rawOutput.contains("Permission Denial", ignoreCase = true) ||
                     parsed.rawOutput.contains("SecurityException", ignoreCase = true) ||
                     result.exitCode != 0 && parsed.rawOutput.isEmpty())) {
                    logger.w(TAG, "Shell install lacks permission; falling back to Package Installer UI.")
                    return InstallResult.PromptUser(createInstallIntent(context, apkFile))
                }
                logger.e(TAG, "Installation failed: [${parsed.errorCode}] ${parsed.message}")
                return parsed
            }
            is InstallResult.PromptUser -> return parsed
        }
    }
}
