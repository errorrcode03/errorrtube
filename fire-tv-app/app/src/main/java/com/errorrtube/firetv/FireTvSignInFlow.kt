package com.errorrtube.firetv

/**
 * Prepares a native Fire TV sign-in attempt before the external browser opens.
 * Pure and deterministic so the setup-screen path can be unit tested without an
 * Activity or a live server.
 */
object FireTvSignInFlow {
    data class Prepared(
        val target: ServerTarget,
        val attempt: PendingAuthAttempt,
        val loginUrl: String
    )

    fun resolveTarget(
        inputAddress: String?,
        inviteOverride: String?,
        currentTarget: ServerTarget?,
        savedOrigin: String?
    ): ServerTarget? {
        val fallback = savedOrigin
            ?: currentTarget?.origin
            ?: ServerPreferences.DEFAULT_ORIGIN
        val typed = inputAddress?.trim().orEmpty()
        val address = if (typed.isNotEmpty()) typed else (currentTarget?.origin ?: fallback)
        val parsed = (ServerTargetParser.parse(address, fallback) as? ParseResult.Success)?.target
            ?: currentTarget
            ?: return null
        val invite = FireTvAuth.normalizeInviteInput(inviteOverride) ?: parsed.inviteCode
        return parsed.copy(inviteCode = invite)
    }

    fun prepare(
        inputAddress: String?,
        inviteOverride: String?,
        currentTarget: ServerTarget?,
        savedOrigin: String?,
        nonce: String,
        now: Long = System.currentTimeMillis()
    ): Prepared? {
        val target = resolveTarget(inputAddress, inviteOverride, currentTarget, savedOrigin) ?: return null
        val attempt = PendingAuthAttemptCodec.create(
            origin = target.origin,
            nonce = nonce,
            inviteCode = target.inviteCode,
            now = now
        ) ?: return null
        val loginUrl = try {
            FireTvAuth.buildLoginUrl(target.origin, attempt.inviteCode, attempt.nonce)
        } catch (_: Exception) {
            return null
        }
        return Prepared(target, attempt, loginUrl)
    }
}
