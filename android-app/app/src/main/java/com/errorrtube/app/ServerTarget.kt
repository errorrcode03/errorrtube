package com.errorrtube.app

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder
import java.util.Locale

/**
 * A validated errorrTube server address.
 *
 * [origin] is safe to persist and show. [loadUrl] may contain a one-time
 * pairing code in its fragment and must never be logged or saved.
 */
data class ServerTarget(
    val origin: String,
    val host: String,
    val port: Int,
    val isPairing: Boolean,
    val loadUrl: String,
    val inviteCode: String? = null
) {
    val hostPort: String
        get() = origin.substringAfter("://")

    /**
     * Returns a URL that forces a real document navigation for a one-time
     * pairing link. WebView treats a same-document hash change as a fragment
     * navigation and does not re-run the website's initial pairing effect.
     * A harmless unique query parameter before the fragment forces a network
     * load while leaving the one-time code in the fragment.
     */
    fun freshPairingLoadUrl(now: Long = System.currentTimeMillis()): String {
        if (!isPairing) return loadUrl
        val hashIndex = loadUrl.indexOf('#')
        val beforeHash = if (hashIndex >= 0) loadUrl.substring(0, hashIndex) else loadUrl
        val hash = if (hashIndex >= 0) loadUrl.substring(hashIndex) else ""
        val separator = if (beforeHash.contains('?')) '&' else '?'
        return "$beforeHash${separator}__rt_pair_refresh=$now$hash"
    }

    override fun toString(): String =
        "ServerTarget(origin=$origin, isPairing=$isPairing)"
}

enum class ParseError {
    EMPTY,
    INVALID_URL,
    UNSUPPORTED_SCHEME,
    USERINFO,
    PATH,
    LOOPBACK,
    CLEARTEXT,
    INVALID_HOST,
    PAIR_CODE,
    PAIR_CODE_WITHOUT_SERVER,
    INVITE_CODE,
    INVITE_CODE_WITHOUT_SERVER
}

sealed class ParseResult {
    data class Success(val target: ServerTarget) : ParseResult()
    data class Failure(val reason: ParseError) : ParseResult()
}

/**
 * Parses the address a user types or scans.
 *
 * Rules intentionally match the server's deployment model:
 *  - root address only (the server serves its SPA and API from the same origin);
 *  - http:// only for private, link-local, CGNAT/Tailscale, or LAN host names;
 *  - https:// required for public remote hosts;
 *  - localhost/loopback is rejected because on a phone it means the phone.
 *
 * The parser never performs DNS lookups.
 */
object ServerTargetParser {
    private val PAIR_CODE = Regex("^[a-fA-F0-9]{32}$")
    private val INVITE_CODE = Regex("^[A-Za-z0-9_-]{8,160}$")
    private val HAS_SCHEME = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://")

    fun parse(rawInput: String, fallbackOrigin: String? = null): ParseResult {
        val raw = rawInput.trim()
        if (raw.isEmpty()) return ParseResult.Failure(ParseError.EMPTY)

        // A bare invite code is only usable when a server origin was saved before.
        if (INVITE_CODE.matches(raw) && raw.startsWith("inv_")) {
            val fallback = fallbackOrigin?.trim().orEmpty()
            if (fallback.isEmpty()) {
                return ParseResult.Failure(ParseError.INVITE_CODE_WITHOUT_SERVER)
            }
            val base = parse(fallback, null)
            if (base !is ParseResult.Success) {
                return ParseResult.Failure(ParseError.INVITE_CODE_WITHOUT_SERVER)
            }
            return ParseResult.Success(
                base.target.copy(
                    isPairing = false,
                    loadUrl = "${base.target.origin}/",
                    inviteCode = raw
                )
            )
        }

        // A bare pairing code is only usable when a server origin was saved before.
        if (PAIR_CODE.matches(raw)) {
            val fallback = fallbackOrigin?.trim().orEmpty()
            if (fallback.isEmpty()) {
                return ParseResult.Failure(ParseError.PAIR_CODE_WITHOUT_SERVER)
            }
            val base = parse(fallback, null)
            if (base !is ParseResult.Success) {
                return ParseResult.Failure(ParseError.PAIR_CODE_WITHOUT_SERVER)
            }
            val origin = base.target.origin
            val network = if (origin.startsWith("https://")) "remote" else "lan"
            return ParseResult.Success(
                ServerTarget(
                    origin = origin,
                    host = base.target.host,
                    port = base.target.port,
                    isPairing = true,
                    loadUrl = "$origin/#pair=$raw&network=$network"
                )
            )
        }

        val normalized = if (HAS_SCHEME.containsMatchIn(raw)) raw else inferUrl(raw)
        val uri = try {
            URI(normalized)
        } catch (_: URISyntaxException) {
            return ParseResult.Failure(ParseError.INVALID_URL)
        }

        val scheme = uri.scheme?.lowercase(Locale.US)
            ?: return ParseResult.Failure(ParseError.INVALID_URL)
        if (scheme != "http" && scheme != "https") {
            return ParseResult.Failure(ParseError.UNSUPPORTED_SCHEME)
        }
        if (!uri.userInfo.isNullOrEmpty()) {
            return ParseResult.Failure(ParseError.USERINFO)
        }

        val hostRaw = uri.host?.trim().orEmpty()
        if (hostRaw.isEmpty()) return ParseResult.Failure(ParseError.INVALID_URL)
        val host = hostRaw
            .removePrefix("[")
            .removeSuffix("]")
            .lowercase(Locale.US)
            .removeSuffix(".")
        if (host.isEmpty() || host.contains('%')) {
            return ParseResult.Failure(ParseError.INVALID_HOST)
        }

        val path = uri.path
        if (!path.isNullOrEmpty() && path != "/") {
            return ParseResult.Failure(ParseError.PATH)
        }

        val port = uri.port
        if (port < -1 || port == 0 || port > 65535) {
            return ParseResult.Failure(ParseError.INVALID_URL)
        }

        if (isLoopbackHost(host)) return ParseResult.Failure(ParseError.LOOPBACK)
        if (scheme == "http" && !isPrivateNetworkHost(host)) {
            return ParseResult.Failure(ParseError.CLEARTEXT)
        }
        if (isUnspecifiedHost(host)) return ParseResult.Failure(ParseError.INVALID_HOST)

        val displayHost = if (host.contains(':')) "[$host]" else host
        val defaultPort = if (scheme == "https") 443 else 80
        val effectivePort = if (port == -1) defaultPort else port
        val authority = displayHost + if (port != -1 && port != defaultPort) ":$port" else ""
        val origin = "$scheme://$authority"

        val rawQuery = uri.rawQuery
        val rawFragment = uri.rawFragment
        val invite = findParam(rawQuery, "invite") ?: findParam(rawFragment, "invite")
        if (invite != null) {
            if (!INVITE_CODE.matches(invite)) {
                return ParseResult.Failure(ParseError.INVITE_CODE)
            }
            return ParseResult.Success(
                ServerTarget(
                    origin = origin,
                    host = host,
                    port = effectivePort,
                    isPairing = false,
                    loadUrl = "$origin/",
                    inviteCode = invite
                )
            )
        }

        val pair = findPair(rawQuery) ?: findPair(rawFragment)
        if (pair != null) {
            if (!PAIR_CODE.matches(pair)) {
                return ParseResult.Failure(ParseError.PAIR_CODE)
            }
            val loadUrl = buildString {
                append(origin).append('/')
                if (!rawQuery.isNullOrEmpty()) append('?').append(rawQuery)
                if (!rawFragment.isNullOrEmpty()) append('#').append(rawFragment)
            }
            return ParseResult.Success(
                ServerTarget(
                    origin = origin,
                    host = host,
                    port = effectivePort,
                    isPairing = true,
                    loadUrl = loadUrl
                )
            )
        }

        return ParseResult.Success(
            ServerTarget(
                origin = origin,
                host = host,
                port = effectivePort,
                isPairing = false,
                loadUrl = "$origin/"
            )
        )
    }

    /**
     * True for hosts that are reachable only over a private network. Used both
     * while validating http:// input and while filtering cleartext subresources.
     */
    fun isPrivateNetworkHost(rawHost: String): Boolean {
        val host = rawHost
            .removePrefix("[")
            .removeSuffix("]")
            .lowercase(Locale.US)
            .removeSuffix(".")
        if (host.isEmpty()) return false
        if (host == "localhost" || host == "localhost.localdomain") return true

        val ip = parseIpLiteral(host)
        if (ip != null) {
            if (ip.isLoopbackAddress || ip.isLinkLocalAddress ||
                ip.isSiteLocalAddress || ip.isAnyLocalAddress
            ) {
                return true
            }
            if (ip is Inet4Address) {
                val bytes = ip.address
                val first = bytes[0].toInt() and 0xFF
                val second = bytes[1].toInt() and 0xFF
                // Tailscale CGNAT range 100.64.0.0/10.
                if (first == 100 && second in 64..127) return true
            }
            if (ip is Inet6Address) {
                val first = ip.address[0].toInt() and 0xFE
                // Unique local addresses fc00::/7.
                if (first == 0xFC) return true
            }
            return false
        }

        val suffixes = listOf(
            ".local", ".lan", ".home", ".internal", ".ts.net",
            ".home.arpa", ".localdomain"
        )
        if (suffixes.any { host.endsWith(it) }) return true
        // Single-label host names are LAN names (they cannot resolve publicly).
        if (!host.contains('.') && !host.contains(':')) return true
        return false
    }

    private fun inferUrl(raw: String): String {
        val host = extractHost(raw)
        val scheme = if (isPrivateNetworkHost(host) || isLoopbackHost(host)) "http" else "https"
        return "$scheme://$raw"
    }

    private fun extractHost(raw: String): String {
        if (raw.startsWith("[")) {
            val end = raw.indexOf(']')
            return if (end > 1) raw.substring(1, end) else ""
        }
        val end = raw.indexOfFirst { it == ':' || it == '/' || it == '?' || it == '#' }
        val hostPart = if (end >= 0) raw.substring(0, end) else raw
        return hostPart.substringAfterLast('@')
    }

    private fun isLoopbackHost(rawHost: String): Boolean {
        val host = rawHost
            .removePrefix("[")
            .removeSuffix("]")
            .lowercase(Locale.US)
            .removeSuffix(".")
        if (host == "localhost" || host == "localhost.localdomain") return true
        return parseIpLiteral(host)?.isLoopbackAddress == true
    }

    private fun isUnspecifiedHost(rawHost: String): Boolean {
        val host = rawHost
            .removePrefix("[")
            .removeSuffix("]")
            .lowercase(Locale.US)
            .removeSuffix(".")
        return parseIpLiteral(host)?.isAnyLocalAddress == true
    }

    private fun findPair(raw: String?): String? {
        return findParam(raw, "pair") ?: findParam(raw, "pairCode")
    }

    private fun findParam(raw: String?, expected: String): String? {
        if (raw.isNullOrEmpty()) return null
        for (part in raw.split('&')) {
            val equals = part.indexOf('=')
            if (equals <= 0) continue
            val key = decode(part.substring(0, equals))
            if (key != expected) continue
            return decode(part.substring(equals + 1))
        }
        return null
    }

    private fun decode(value: String): String {
        return try {
            URLDecoder.decode(value, "UTF-8")
        } catch (_: Exception) {
            ""
        }
    }

    /**
     * Parses only IP literals. Host names are never resolved, so a typo cannot
     * trigger a DNS request here.
     */
    private fun parseIpLiteral(host: String): InetAddress? {
        if (host.contains(':')) {
            return try {
                InetAddress.getByName(host)
            } catch (_: Exception) {
                null
            }
        }
        val parts = host.split('.')
        if (parts.size != 4) return null
        val bytes = ByteArray(4)
        for ((index, part) in parts.withIndex()) {
            if (part.isEmpty() || part.length > 3 || part.any { !it.isDigit() }) return null
            val value = part.toIntOrNull() ?: return null
            if (value !in 0..255) return null
            bytes[index] = value.toByte()
        }
        return InetAddress.getByAddress(bytes)
    }
}
