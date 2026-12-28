package dev.tanner.osmat.keepalive

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Looper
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
    private val BLOCKED_LOOPBACK_HOSTS = setOf("127.0.0.1", "localhost", "[::1]", "::1", "0.0.0.0")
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
        if (normalized != "mailto") {
            val normalizedHost = host?.trim()?.lowercase(Locale.US)?.trimEnd('.').orEmpty()
            if (normalizedHost.isEmpty() || normalizedHost in BLOCKED_LOOPBACK_HOSTS ||
                normalizedHost.endsWith(".localhost") || normalizedHost.startsWith("127.") &&
                normalizedHost.all { it.isDigit() || it == '.' }
            ) return false
        }
        return true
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
