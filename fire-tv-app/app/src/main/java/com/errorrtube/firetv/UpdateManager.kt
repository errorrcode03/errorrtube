package com.errorrtube.firetv

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Arrays

/**
 * Manages in-app update checks, integrity verification, and secure installation
 * for errorrTube on Amazon Fire TV.
 */
object UpdateManager {

    const val TAG = "ErrorrTubeUpdate"

    data class UpdateInfo(
        val available: Boolean,
        val versionCode: Int,
        val versionName: String,
        val minVersionCode: Int = 1,
        val required: Boolean = false,
        val downloadUrl: String,
        val sha256: String,
        val size: Long = 0L,
        val releaseNotes: String = ""
    )

    sealed class CheckResult {
        data class UpdateAvailable(val info: UpdateInfo) : CheckResult()
        data class UpToDate(val currentVersionCode: Int, val currentVersionName: String) : CheckResult()
        data class Failure(val message: String, val cause: Throwable? = null) : CheckResult()
    }

    sealed class DownloadResult {
        data class Success(val file: File, val updateInfo: UpdateInfo) : DownloadResult()
        data class Progress(val percentage: Int, val bytesRead: Long, val totalBytes: Long) : DownloadResult()
        data class Failure(val message: String, val cause: Throwable? = null) : DownloadResult()
    }

    sealed class InstallResult {
        data class Started(val intent: Intent) : InstallResult()
        data class NeedsPermission(val intent: Intent, val message: String) : InstallResult()
        data class Failure(val message: String) : InstallResult()
    }

    /**
     * Parses the update status JSON returned by the server.
     */
    fun parseUpdateStatus(jsonString: String, currentVersionCode: Int = BuildConfig.VERSION_CODE): CheckResult {
        return try {
            val json = JSONObject(jsonString)
            val available = json.optBoolean("available", false)
            if (!available) {
                return CheckResult.UpToDate(currentVersionCode, BuildConfig.VERSION_NAME)
            }

            val remoteVersionCode = json.optInt("versionCode", 0)
            val remoteVersionName = json.optString("versionName", "")
            val minVersionCode = json.optInt("minVersionCode", 1)
            val required = json.optBoolean("required", false) || (currentVersionCode < minVersionCode)
            val downloadUrl = json.optString("downloadUrl", "/api/download-fire-tv-apk")
            val sha256 = json.optString("sha256", "").trim().lowercase()
            val size = json.optLong("size", 0L)
            val releaseNotes = json.optString("releaseNotes", "")

            if (remoteVersionCode > currentVersionCode) {
                CheckResult.UpdateAvailable(
                    UpdateInfo(
                        available = true,
                        versionCode = remoteVersionCode,
                        versionName = remoteVersionName.ifEmpty { "v$remoteVersionCode" },
                        minVersionCode = minVersionCode,
                        required = required,
                        downloadUrl = downloadUrl,
                        sha256 = sha256,
                        size = size,
                        releaseNotes = releaseNotes
                    )
                )
            } else {
                CheckResult.UpToDate(currentVersionCode, BuildConfig.VERSION_NAME)
            }
        } catch (e: Exception) {
            CheckResult.Failure("Invalid update metadata from server: ${e.message}", e)
        }
    }

    /**
     * Queries the server for update metadata.
     */
    suspend fun checkForUpdates(
        serverOrigin: String,
        currentVersionCode: Int = BuildConfig.VERSION_CODE,
        timeoutMs: Int = 10000
    ): CheckResult = withContext(Dispatchers.IO) {
        val cleanOrigin = serverOrigin.trimEnd('/')
        val endpointUrl = "$cleanOrigin/api/firetv-apk/status"

        var connection: HttpURLConnection? = null
        try {
            val url = URL(endpointUrl)
            connection = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                requestMethod = "GET"
                setRequestProperty("Accept", "application/json")
                setRequestProperty("User-Agent", "errorrTube-firetv/${BuildConfig.VERSION_NAME}")
            }

            val responseCode = connection.responseCode
            if (responseCode != HttpURLConnection.HTTP_OK) {
                return@withContext CheckResult.Failure("Server returned HTTP $responseCode checking for updates.")
            }

            val responseBody = connection.inputStream.bufferedReader().use { it.readText() }
            parseUpdateStatus(responseBody, currentVersionCode)
        } catch (e: Exception) {
            CheckResult.Failure("Unable to connect to update server: ${e.message}", e)
        } finally {
            connection?.disconnect()
        }
    }

    /**
     * Downloads the APK file to app-private cache with SHA-256 calculation and progress updates.
     */
    suspend fun downloadApk(
        context: Context,
        serverOrigin: String,
        updateInfo: UpdateInfo,
        onProgress: (Int, Long, Long) -> Unit = { _, _, _ -> },
        isCancelled: () -> Boolean = { false }
    ): DownloadResult = withContext(Dispatchers.IO) {
        val cleanOrigin = serverOrigin.trimEnd('/')
        val rawUrl = updateInfo.downloadUrl
        val fullUrl = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
            rawUrl
        } else {
            "$cleanOrigin/${rawUrl.trimStart('/')}"
        }

        if (updateInfo.sha256.isBlank()) {
            return@withContext DownloadResult.Failure(
                "The update server did not provide a SHA-256 checksum. Refusing an unverified download."
            )
        }

        val updatesDir = File(context.cacheDir, "updates")
        if (!updatesDir.exists()) updatesDir.mkdirs()

        // Clean up previous APKs
        updatesDir.listFiles()?.forEach { file ->
            if (file.name.endsWith(".apk")) {
                try { file.delete() } catch (_: Exception) {}
            }
        }

        val targetFile = File(updatesDir, "errorrtube-firetv-${updateInfo.versionCode}.apk")
        var connection: HttpURLConnection? = null
        var inputStream: InputStream? = null
        var outputStream: FileOutputStream? = null

        try {
            val url = URL(fullUrl)
            connection = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 15000
                readTimeout = 30000
                requestMethod = "GET"
                setRequestProperty("User-Agent", "errorrTube-firetv/${BuildConfig.VERSION_NAME}")
            }

            val responseCode = connection.responseCode
            if (responseCode != HttpURLConnection.HTTP_OK) {
                return@withContext DownloadResult.Failure("Download failed with HTTP $responseCode from server.")
            }

            val contentLength = connection.contentLength.toLong().let { if (it > 0) it else updateInfo.size }
            inputStream = connection.inputStream
            outputStream = FileOutputStream(targetFile)

            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(32 * 1024)
            var bytesReadTotal = 0L
            var read: Int
            var lastProgressPercent = -1

            while (inputStream.read(buffer).also { read = it } != -1) {
                if (isCancelled()) {
                    targetFile.delete()
                    return@withContext DownloadResult.Failure("Download was cancelled.")
                }

                outputStream.write(buffer, 0, read)
                digest.update(buffer, 0, read)
                bytesReadTotal += read

                if (contentLength > 0) {
                    val percent = ((bytesReadTotal * 100) / contentLength).toInt().coerceIn(0, 100)
                    if (percent != lastProgressPercent) {
                        lastProgressPercent = percent
                        withContext(Dispatchers.Main) {
                            onProgress(percent, bytesReadTotal, contentLength)
                        }
                    }
                }
            }

            outputStream.flush()

            val computedSha256 = digest.digest().joinToString("") { "%02x".format(it) }

            if (!computedSha256.equals(updateInfo.sha256, ignoreCase = true)) {
                targetFile.delete()
                return@withContext DownloadResult.Failure(
                    "SHA-256 checksum verification failed. The downloaded file may be corrupted."
                )
            }

            // Verify APK archive and signing identity before allowing installation
            val verifyError = verifyApkIdentity(context, targetFile)
            if (verifyError != null) {
                targetFile.delete()
                return@withContext DownloadResult.Failure(verifyError)
            }

            DownloadResult.Success(targetFile, updateInfo)
        } catch (e: Exception) {
            targetFile.delete()
            DownloadResult.Failure("Download failed: ${e.message}", e)
        } finally {
            try { inputStream?.close() } catch (_: Exception) {}
            try { outputStream?.close() } catch (_: Exception) {}
            connection?.disconnect()
        }
    }

    /**
     * Verifies that the APK is a valid Android package, belongs to com.errorrtube.firetv,
     * and matches the currently installed signing certificate.
     */
    fun verifyApkIdentity(context: Context, apkFile: File): String? {
        validateDownloadedApkFile(apkFile)?.let { return it }

        val pm = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            @Suppress("DEPRECATION")
            PackageManager.GET_SIGNATURES
        }

        val archiveInfo = pm.getPackageArchiveInfo(apkFile.absolutePath, flags)
            ?: return "The downloaded file is not a valid Android APK archive."

        // 1. Package Name Match
        val expectedPackage = context.packageName
        if (archiveInfo.packageName != expectedPackage) {
            return "Application ID mismatch. Expected '$expectedPackage', found '${archiveInfo.packageName}'."
        }

        // 2. Signing Certificate Check (prevents signature mismatch upgrade failure)
        val currentSignatures = getAppSignatures(context, expectedPackage)
        val archiveSignatures = getArchiveSignatures(archiveInfo)

        if (currentSignatures.isEmpty()) {
            return "Could not read the installed app signing certificate. Update installation was refused."
        }
        if (archiveSignatures.isEmpty()) {
            return "Could not read the downloaded APK signing certificate. Update installation was refused."
        }
        val hasMatchingSignature = archiveSignatures.any { archiveSig ->
            currentSignatures.any { currentSig ->
                Arrays.equals(archiveSig.toByteArray(), currentSig.toByteArray())
            }
        }
        if (!hasMatchingSignature) {
            return "Update package signature mismatch. The update is signed with a different certificate than the installed version."
        }

        return null
    }

    /** Pure file validation used before any PackageManager/Context lookup. */
    fun validateDownloadedApkFile(apkFile: File): String? {
        if (!apkFile.exists() || apkFile.length() == 0L) {
            return "Downloaded APK file is empty or missing."
        }
        return null
    }

    private fun getAppSignatures(context: Context, packageName: String): List<Signature> {
        val pm = context.packageManager
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val info = pm.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES)
                val signingInfo = info.signingInfo ?: return emptyList()
                if (signingInfo.hasMultipleSigners()) {
                    signingInfo.apkContentsSigners.toList()
                } else {
                    signingInfo.signingCertificateHistory?.toList() ?: emptyList()
                }
            } else {
                @Suppress("DEPRECATION")
                val info = pm.getPackageInfo(packageName, PackageManager.GET_SIGNATURES)
                @Suppress("DEPRECATION")
                info.signatures?.toList() ?: emptyList()
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun getArchiveSignatures(archiveInfo: PackageInfo): List<Signature> {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val signingInfo = archiveInfo.signingInfo ?: return emptyList()
                if (signingInfo.hasMultipleSigners()) {
                    signingInfo.apkContentsSigners.toList()
                } else {
                    signingInfo.signingCertificateHistory?.toList() ?: emptyList()
                }
            } else {
                @Suppress("DEPRECATION")
                archiveInfo.signatures?.toList() ?: emptyList()
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /**
     * Checks unknown-sources installer permission and starts the Android package installer.
     */
    fun startInstallation(activity: Activity, apkFile: File): InstallResult {
        if (!apkFile.exists()) {
            return InstallResult.Failure("APK file does not exist at ${apkFile.absolutePath}")
        }

        // On Android 8.0+ (Fire OS 7 / 8), check if unknown sources permission is granted
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (!activity.packageManager.canRequestPackageInstalls()) {
                val settingsIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}")
                ).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                return InstallResult.NeedsPermission(
                    settingsIntent,
                    "Fire OS requires permission to install updates. Please enable 'Install unknown apps' for errorrTube in the Settings screen that appears."
                )
            }
        }

        return try {
            val authority = "${activity.packageName}.fileprovider"
            val contentUri = FileProvider.getUriForFile(activity, authority, apkFile)

            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, "application/vnd.android.package-archive")
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION
            }

            activity.startActivity(installIntent)
            InstallResult.Started(installIntent)
        } catch (e: Exception) {
            InstallResult.Failure("Failed to launch package installer: ${e.message}")
        }
    }
}
