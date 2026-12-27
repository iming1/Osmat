package dev.tanner.osmat

import androidx.lifecycle.Lifecycle
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.OsmatWorkOverlayView
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.keepalive.WebViewSecurityPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-Kotlin unit tests for background WebView recovery with floating overlay restore.
 *
 * Author: Tanner
 */
class FloatingOverlayRecoveryTest {

    @Test
    fun `overlay recovery action reopens docked or expanded only in CREATED when overlay existed`() {
        val expanded = WebViewRecoveryHelper.resolveOverlayRecoveryAction(
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = true),
        )
        assertTrue(expanded.shouldReopen)
        assertTrue(expanded.expand)

        val docked = WebViewRecoveryHelper.resolveOverlayRecoveryAction(
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = false),
        )
        assertTrue(docked.shouldReopen)
        assertFalse(docked.expand)

        val absent = WebViewRecoveryHelper.resolveOverlayRecoveryAction(
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = false, wasShowingOverlay = false),
        )
        assertFalse(absent.shouldReopen)
        assertFalse(absent.expand)

        val malformedAbsent = WebViewRecoveryHelper.resolveOverlayRecoveryAction(
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = false, wasShowingOverlay = true),
        )
        assertFalse(malformedAbsent.shouldReopen)
        assertFalse(malformedAbsent.expand)
    }

    @Test
    fun `overlay recovery action never reopens in STARTED RESUMED INITIALIZED or DESTROYED`() {
        val snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = true)
        listOf(
            Lifecycle.State.STARTED,
            Lifecycle.State.RESUMED,
            Lifecycle.State.INITIALIZED,
            Lifecycle.State.DESTROYED,
        ).forEach { state ->
            val action = WebViewRecoveryHelper.resolveOverlayRecoveryAction(state, snapshot)
            assertFalse("Expected shouldReopen=false in $state", action.shouldReopen)
            assertFalse("Expected expand=false in $state", action.expand)
        }
    }

    @Test
    fun `pre-teardown snapshot preserves expanded vs docked state across close and pause ordering`() {
        fun simulateBackgroundRecovery(hadOverlay: Boolean, wasShowing: Boolean): Triple<Boolean, Boolean, Boolean> {
            val snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay, wasShowing)
            // Teardown clears live overlay state before recreating WebView.
            var hasSessionWindow = false
            var showingSession = false

            val action = WebViewRecoveryHelper.resolveOverlayRecoveryAction(Lifecycle.State.CREATED, snapshot)
            if (action.shouldReopen) {
                hasSessionWindow = true
                showingSession = action.expand
            }
            val shouldPause = WebViewRecoveryHelper.shouldPauseRecoveredWebView(
                lifecycleState = Lifecycle.State.CREATED,
                showingFloatingSession = showingSession,
            )
            return Triple(hasSessionWindow, showingSession, shouldPause)
        }

        // Expanded floating session stays expanded and unpaused during reload.
        assertEquals(Triple(true, true, false), simulateBackgroundRecovery(hadOverlay = true, wasShowing = true))
        // Docked handle reattaches docked and pauses hidden WebView until expanded.
        assertEquals(Triple(true, false, true), simulateBackgroundRecovery(hadOverlay = true, wasShowing = false))
        // No overlay before crash stays closed and pauses stopped WebView.
        assertEquals(Triple(false, false, true), simulateBackgroundRecovery(hadOverlay = false, wasShowing = false))
    }

    @Test
    fun `recovery session key fallback keeps shouldOpenSessionWindow eligible after onPageStarted clears live keys`() {
        val preserved = WebViewRecoveryHelper.resolveRecoverySessionKey(
            pendingDeepLinkSessionKey = null,
            floatingSessionKey = "ah:pc::sess-42",
            activeSessionKey = "",
        )
        assertEquals("ah:pc::sess-42", preserved)

        assertTrue(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = preserved.orEmpty(),
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
                fileChooserHidden = false,
                screenInteractive = true,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = WebViewRecoveryHelper.resolveRecoverySessionKey(null, "  ", "").orEmpty(),
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
                fileChooserHidden = false,
                screenInteractive = true,
            ),
        )
    }

    @Test
    fun `floating browser origin check trusts currentMainFrameUrl before onPageStarted and rejects fallback or untrusted urls`() {
        val loopbackUrl = WebViewSecurityPolicy.buildLoopbackBootUrl(boundPort = 4391, loopbackToken = "tok-1")
        assertTrue(WebViewSecurityPolicy.isTrustedBridgeOrigin(null ?: loopbackUrl, 4391))
        assertFalse(WebViewSecurityPolicy.isTrustedBridgeOrigin(null ?: WebViewRecoveryHelper.FALLBACK_BASE_URL, 0))
        assertFalse(WebViewSecurityPolicy.isTrustedBridgeOrigin("https://untrusted.example/" ?: loopbackUrl, 4391))
    }

    @Test
    fun `initial overlay state preserves saved dock edge for both docked and expanded recovery`() {
        val leftExpanded = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.LEFT,
            startExpanded = true,
        )
        assertEquals(OsmatWorkOverlayView.Dock.NONE, leftExpanded.dock)
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, leftExpanded.visualEdge)
        assertEquals(0f, leftExpanded.collapseProgress)

        val leftDocked = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.LEFT,
            startExpanded = false,
        )
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, leftDocked.dock)
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, leftDocked.visualEdge)
        assertEquals(1f, leftDocked.collapseProgress)

        val rightExpanded = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.RIGHT,
            startExpanded = true,
        )
        assertEquals(OsmatWorkOverlayView.Dock.NONE, rightExpanded.dock)
        assertEquals(OsmatWorkOverlayView.Dock.RIGHT, rightExpanded.visualEdge)
        assertEquals(0f, rightExpanded.collapseProgress)

        val noneDocked = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.NONE,
            startExpanded = false,
        )
        assertEquals(OsmatWorkOverlayView.Dock.RIGHT, noneDocked.dock)
        assertEquals(OsmatWorkOverlayView.Dock.RIGHT, noneDocked.visualEdge)
        assertEquals(1f, noneDocked.collapseProgress)
    }
}
