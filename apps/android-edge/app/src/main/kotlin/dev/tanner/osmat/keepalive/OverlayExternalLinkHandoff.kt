package dev.tanner.osmat.keepalive

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Looper
import dev.tanner.osmat.dovet.DovetGuards
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Coordinates external `http`, `https`, and `mailto` launches so an expanded floating session
 * collapses on the UI thread before launching the target app in a new task.
 * Author: Tanner
 */
internal object OverlayExternalLinkHandoff {
    private val ALLOWED_SCHEMES = setOf("https", "http", "mailto")
    internal const val EXTERNAL_INTENT_FLAGS = Intent.FLAG_ACTIVITY_NEW_TASK

    internal enum class DispatchResult {
        LAUNCHED,
        PENDING,
        FAILED,
    }

    internal fun isAllowedExternalUrl(url: String, scheme: String?, host: String?): Boolean {
        val normalized = scheme?.lowercase(Locale.US) ?: return false
        if (normalized !in ALLOWED_SCHEMES) return false
        if (url.any { it.isISOControl() }) return false
        if (normalized != "mailto" && isBlockedHost(host)) return false
        return true
    }

    private fun isBlockedHost(rawHost: String?): Boolean {
        val trimmed = rawHost?.trim().orEmpty()
        if (trimmed.isEmpty()) return true
        if ('[' in trimmed || ']' in trimmed) {
            if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return true
            val inner = trimmed.substring(1, trimmed.length - 1)
            if ('[' in inner || ']' in inner || ':' !in inner) return true
        }
        val host = DovetGuards.canonicalizeHost(trimmed)
        if (host.isEmpty() || host == "localhost" || host.endsWith(".localhost")) return true
        if (':' in host || '[' in host || ']' in host) {
            val words = DovetGuards.parseIpv6Words(host) ?: return true
            return isBlockedIpv6Words(words)
        }
        val ipv4 = parseNumericIpv4(host) ?: return false
        val firstOctet = ((ipv4 ushr 24) and 0xFFL).toInt()
        return firstOctet == 127 || firstOctet == 0
    }

    private fun isBlockedIpv6Words(w: IntArray): Boolean {
        if (w[0] != 0 || w[1] != 0 || w[2] != 0 || w[3] != 0) return false
        // Covers ::, ::1, IPv4-compatible ::/96, IPv4-mapped ::ffff:0:0/96, and SIIT ::ffff:0:0:0/96.
        val isMappedOrCompat = w[4] == 0 && (w[5] == 0 || w[5] == 0xffff)
        val isSiit = w[4] == 0xffff && w[5] == 0
        if (!isMappedOrCompat && !isSiit) return false
        val embeddedFirstOctet = w[6] ushr 8
        return embeddedFirstOctet == 127 || embeddedFirstOctet == 0
    }

    private fun parseNumericIpv4(host: String): Long? {
        val parts = host.split('.')
        if (parts.isEmpty() || parts.size > 4) return null
        val values = LongArray(parts.size)
        for (i in parts.indices) {
            values[i] = parseIpv4Part(parts[i]) ?: return null
        }
        for (i in 0 until values.lastIndex) {
            if (values[i] !in 0L..0xFFL) return null
        }
        val remBytes = 5 - parts.size
        val maxLast = (1L shl (remBytes * 8)) - 1L
        if (values.last() !in 0L..maxLast) return null
        var addr = 0L
        for (i in 0 until values.lastIndex) {
            addr = addr or (values[i] shl ((3 - i) * 8))
        }
        return addr or values.last()
    }

    private fun parseIpv4Part(part: String): Long? {
        if (part.isEmpty()) return null
        return when {
            part.startsWith("0x") -> {
                val digits = part.substring(2)
                if (digits.isEmpty() || !digits.all { it in '0'..'9' || it in 'a'..'f' }) return null
                val trimmed = digits.trimStart('0').ifEmpty { "0" }
                if (trimmed.length > 8) return null
                trimmed.toLongOrNull(16)
            }
            part.length > 1 && part.startsWith("0") -> {
                if (!part.all { it in '0'..'7' }) return null
                val trimmed = part.trimStart('0').ifEmpty { "0" }
                if (trimmed.length > 11) return null
                trimmed.toLongOrNull(8)
            }
            else -> {
                if (part.length > 10 || !part.all { it in '0'..'9' }) return null
                part.toLongOrNull(10)
            }
        }
    }

    internal fun buildLaunchIntent(uri: Uri, choose: Boolean): Intent {
        val view = Intent(Intent.ACTION_VIEW, uri)
            .addCategory(Intent.CATEGORY_BROWSABLE)
            .addFlags(EXTERNAL_INTENT_FLAGS)
        return if (choose) {
            Intent.createChooser(view, null).addFlags(EXTERNAL_INTENT_FLAGS)
        } else {
            view
        }
    }

    fun openUrl(activity: Activity, url: String, choose: Boolean = false): Boolean {
        val uri = Uri.parse(url)
        if (!isAllowedExternalUrl(url, uri.scheme, uri.host)) return false
        return openUri(activity, uri, choose)
    }

    fun openUri(activity: Activity, uri: Uri, choose: Boolean = false): Boolean {
        val raw = uri.toString()
        if (!isAllowedExternalUrl(raw, uri.scheme, uri.host)) return false
        return dispatchOnUiThread(
            isMainThread = { Looper.myLooper() == Looper.getMainLooper() },
            runOnUiThread = { action -> activity.runOnUiThread(action) },
            collapseOverlay = { OsmatWorkOverlayManager.collapseSessionWindow() },
            launch = { activity.startActivity(buildLaunchIntent(uri, choose)) },
        ) == DispatchResult.LAUNCHED
    }

    internal fun dispatchOnUiThread(
        isMainThread: () -> Boolean,
        runOnUiThread: (Runnable) -> Unit,
        collapseOverlay: () -> Unit,
        launch: () -> Unit,
        awaitTimeoutMs: Long = 1_000L,
    ): DispatchResult {
        if (isMainThread()) {
            return runCatching {
                collapseOverlay()
                launch()
                DispatchResult.LAUNCHED
            }.getOrDefault(DispatchResult.FAILED)
        }
        val outcome = AtomicReference(DispatchResult.PENDING)
        val completed = CountDownLatch(1)
        runCatching {
            runOnUiThread(Runnable {
                try {
                    collapseOverlay()
                    launch()
                    outcome.set(DispatchResult.LAUNCHED)
                } catch (_: Throwable) {
                    outcome.set(DispatchResult.FAILED)
                } finally {
                    completed.countDown()
                }
            })
        }.onFailure { return DispatchResult.FAILED }
        val finished = try {
            completed.await(awaitTimeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
        return if (finished) outcome.get() else DispatchResult.PENDING
    }
}
