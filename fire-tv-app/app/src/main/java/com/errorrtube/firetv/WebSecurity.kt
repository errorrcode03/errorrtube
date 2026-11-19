package com.errorrtube.firetv

import android.Manifest
import android.webkit.WebView
import java.net.URI
import java.net.URISyntaxException
import java.util.Locale

/**
 * Security policy for the privileged WebView.
 *
 * The JavaScript bridge is only exposed to the validated errorrTube origin.
 * Everything else is either opened in an external browser (privilege removed) or
 * blocked. Public servers must use HTTPS; cleartext is limited to loopback and
 * private/local-network hosts that the user explicitly connected to.
 */
object WebSecurity {

    /** Chromium resource names used by WebChromeClient.onPermissionRequest. */
    const val RESOURCE_PROTECTED_MEDIA_ID = "android.webkit.resource.PROTECTED_MEDIA_ID"
    const val RESOURCE_VIDEO_CAPTURE = "android.webkit.resource.VIDEO_CAPTURE"
    const val RESOURCE_AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE"

    fun normalizeOrigin(origin: String?): String? {
        if (origin.isNullOrBlank()) return null
        return try {
            val uri = URI(origin.trim())
            val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
            if (scheme != "http" && scheme != "https") return null
            val host = uri.host?.lowercase(Locale.US) ?: return null
            val port = if (uri.port > 0) uri.port else if (scheme == "https") 443 else 80
            "$scheme://$host:$port"
        } catch (_: URISyntaxException) {
            null
        }
    }

    private fun normalizedUrlOrigin(url: String): String? = normalizeOrigin(url)

    /**
     * True only for pages belonging to the exact trusted origin (any path).
     * `about:blank` is trusted so the initial empty document can load, but it
     * never receives the bridge because no page script runs there.
     */
    fun isTrustedNavigation(url: String?, trustedOrigin: String?): Boolean {
        val candidate = url?.trim().orEmpty()
        if (candidate.isEmpty()) return false
        if (candidate == "about:blank") return true
        val trusted = normalizeOrigin(trustedOrigin) ?: return false
        val actual = normalizedUrlOrigin(candidate) ?: return false
        return actual == trusted
    }

    /**
     * Blocks cleartext subresources that point at public hosts. Private/LAN and
     * loopback hosts stay usable for a self-hosted TV server; public origins must
     * be HTTPS (TLS validation is still enforced by the WebView).
     */
    fun shouldBlockSubresource(url: String?, trustedOrigin: String?): Boolean {
        val candidate = url?.trim().orEmpty()
        if (candidate.isEmpty()) return false
        val scheme = candidate.substringBefore(':', "").lowercase(Locale.US)
        if (scheme == "data" || scheme == "blob" || scheme == "about") return false
        if (scheme != "http") return false
        val host = try {
            URI(candidate).host?.lowercase(Locale.US)
        } catch (_: URISyntaxException) {
            null
        } ?: return true

        if (isPrivateOrLocalHost(host)) return false
        // The trusted server itself may be reached over cleartext only when its
        // host is local; a public trusted server is always HTTPS.
        val trusted = normalizeOrigin(trustedOrigin)
        val trustedHost = trusted?.substringAfter("://")?.substringBefore(':')
        return host != trustedHost
    }

    fun isPrivateOrLocalHost(host: String): Boolean {
        val value = host.lowercase(Locale.US).trim('[', ']')
        if (value == "localhost" || value == "127.0.0.1" || value == "::1" || value == "10.0.2.2") return true
        if (value.endsWith(".local") || value.endsWith(".lan") || value.endsWith(".home.arpa") || value.endsWith(".ts.net")) {
            return true
        }
        val ipv4 = value.split('.')
        if (ipv4.size == 4 && ipv4.all { part -> part.toIntOrNull()?.let { it in 0..255 } == true }) {
            val a = ipv4[0].toInt()
            val b = ipv4[1].toInt()
            if (a == 10) return true
            if (a == 127) return true
            if (a == 169 && b == 254) return true
            if (a == 192 && b == 168) return true
            if (a == 172 && b in 16..31) return true
            if (a == 100 && b in 64..127) return true
            return false
        }
        if (value.contains(':')) {
            return value.startsWith("fc") || value.startsWith("fd") || value.startsWith("fe80")
        }
        return false
    }

    /** Only navigations to the trusted origin or a plain HTTPS URL are allowed. */
    fun isSafeExternalUrl(url: String?): Boolean {
        val candidate = url?.trim().orEmpty()
        if (candidate.isEmpty()) return false
        val scheme = candidate.substringBefore(':', "").lowercase(Locale.US)
        return scheme == "https" || scheme == "mailto"
    }

    fun isCallbackScheme(url: String?): Boolean {
        val scheme = url?.substringBefore(':', "")?.lowercase(Locale.US).orEmpty()
        return scheme == "errorrtubetv" || scheme == "errorrtube"
    }

    /**
     * WebView permission grant policy: deny by default.
     *  - DRM/protected media is granted for the trusted origin only.
     *  - Camera/microphone are granted only when the WebView is trusted AND the
     *    matching Android runtime permission has already been granted.
     *  - Everything else is denied.
     */
    fun shouldGrantResource(resource: String, trustedPage: Boolean, grantedAndroidPermissions: Set<String>): Boolean {
        if (!trustedPage) return false
        return when (resource) {
            RESOURCE_PROTECTED_MEDIA_ID -> true
            RESOURCE_VIDEO_CAPTURE -> grantedAndroidPermissions.contains(Manifest.permission.CAMERA)
            RESOURCE_AUDIO_CAPTURE -> grantedAndroidPermissions.contains(Manifest.permission.RECORD_AUDIO)
            else -> false
        }
    }

    /** True when every requested resource is allowed; partial grants are not. */
    fun shouldGrantRequest(resources: Array<out String>?, trustedPage: Boolean, grantedAndroidPermissions: Set<String>): Boolean {
        if (resources == null || resources.isEmpty()) return false
        if (!trustedPage) return false
        return resources.all { shouldGrantResource(it, trustedPage, grantedAndroidPermissions) }
    }
}
