package dev.tanner.osmat

import android.content.Intent
import android.net.Uri
import dev.tanner.osmat.keepalive.FloatingFileChooserCoordinator
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.OsmatWorkOverlayView
import dev.tanner.osmat.keepalive.OverlayExternalLinkHandoff
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Unit tests for Android floating-window file chooser lifecycle and exact-once ValueCallback delivery.
 * Author: Tanner
 */
class FloatingFileChooserCoordinatorTest {

    @Test
    fun `selection hides overlay, preserves uri order, restores overlay, and delivers callback exactly once`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val deliveries = mutableListOf<Array<Uri>?>()

        val started = coordinator.startWithDeliver(
            deliver = { deliveries.add(it) },
            launchPicker = { assertTrue(coordinator.isActive) },
        )
        assertTrue(started)
        assertEquals(listOf(true), overlayEvents)

        val expected = listOf(Uri.EMPTY, Uri.EMPTY, Uri.EMPTY)
        coordinator.onResultUris(resultOk = true, uris = expected)

        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false), overlayEvents)
        assertEquals(1, deliveries.size)
        assertEquals(3, deliveries[0]?.size)

        // Duplicate result or resume/destroy afterwards must not re-deliver or double-restore.
        coordinator.onResultUris(resultOk = false, uris = emptyList())
        coordinator.onActivityResumed()
        coordinator.onDestroy()
        assertEquals(1, deliveries.size)
        assertEquals(listOf(true, false), overlayEvents)
    }

    @Test
    fun `cancel and empty selection restore overlay and deliver null once`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val deliveries = mutableListOf<Array<Uri>?>()

        coordinator.startWithDeliver(deliver = deliveries::add, launchPicker = {})
        coordinator.onResultUris(resultOk = false, uris = emptyList())

        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false), overlayEvents)
        assertEquals(1, deliveries.size)
        assertNull(deliveries[0])
    }

    @Test
    fun `launch failure immediately restores overlay and settles callback with null once`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val deliveries = mutableListOf<Array<Uri>?>()

        val handled = coordinator.startWithDeliver(
            deliver = deliveries::add,
            launchPicker = { throw SecurityException("picker denied") },
        )

        assertTrue(handled)
        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false), overlayEvents)
        assertEquals(1, deliveries.size)
        assertNull(deliveries[0])
    }

    @Test
    fun `re-entrant chooser settles previous callback once without flickering overlay`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val firstDeliveries = mutableListOf<Array<Uri>?>()
        val secondDeliveries = mutableListOf<Array<Uri>?>()

        coordinator.startWithDeliver(deliver = firstDeliveries::add, launchPicker = {})
        coordinator.startWithDeliver(deliver = secondDeliveries::add, launchPicker = {})

        assertEquals(1, firstDeliveries.size)
        assertNull(firstDeliveries[0])
        assertEquals(listOf(true), overlayEvents)
        assertTrue(coordinator.isActive)

        coordinator.onResultUris(resultOk = true, uris = listOf(Uri.EMPTY))
        assertEquals(1, secondDeliveries.size)
        assertEquals(1, secondDeliveries[0]?.size)
        assertEquals(listOf(true, false), overlayEvents)
        assertFalse(coordinator.isActive)
    }

    @Test
    fun `resume without result and destroy both restore overlay and settle callback once`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val resumeDeliveries = mutableListOf<Array<Uri>?>()

        coordinator.startWithDeliver(deliver = resumeDeliveries::add, launchPicker = {})
        coordinator.onActivityResumed()
        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false), overlayEvents)
        assertEquals(1, resumeDeliveries.size)
        assertNull(resumeDeliveries[0])

        val destroyDeliveries = mutableListOf<Array<Uri>?>()
        coordinator.startWithDeliver(deliver = destroyDeliveries::add, launchPicker = {})
        coordinator.onDestroy()
        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false, true, false), overlayEvents)
        assertEquals(1, destroyDeliveries.size)
        assertNull(destroyDeliveries[0])
    }

    @Test
    fun `null callback returns false without hiding overlay`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)

        assertFalse(coordinator.start(null) { error("must not launch") })
        assertTrue(overlayEvents.isEmpty())
        assertFalse(coordinator.isActive)
    }

    @Test
    fun `overlay manager tracks file chooser hidden flag cleanly`() {
        OsmatWorkOverlayManager.setFileChooserHidden(false)
        assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())
        OsmatWorkOverlayManager.setFileChooserHidden(true)
        assertTrue(OsmatWorkOverlayManager.isOverlayHiddenNow())
        OsmatWorkOverlayManager.setFileChooserHidden(false)
        assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())
    }

    @Test
    fun `screen off abandonment settles active callback once and clears fileChooserHidden`() {
        val deliveries = mutableListOf<Array<Uri>?>()
        var restoreCalls = 0
        val coordinator = FloatingFileChooserCoordinator(
            setOverlayHidden = OsmatWorkOverlayManager::setFileChooserHidden,
            isFloatingSessionActive = { true },
            onRestoreFloatingOverlay = { restoreCalls += 1 },
        )
        OsmatWorkOverlayManager.registerFileChooserHook(
            isActive = { coordinator.isActive },
            onAbandon = coordinator::onAbandoned,
        )
        try {
            coordinator.startWithDeliver(deliver = deliveries::add, launchPicker = {})
            assertTrue(coordinator.isActive)
            assertTrue(coordinator.wasStartedFromFloating)
            assertTrue(OsmatWorkOverlayManager.isOverlayHiddenNow())

            OsmatWorkOverlayManager.onScreenInteractiveChanged(
                interactive = false,
                hasOverlay = { false },
                closeOverlay = {},
                pauseStoppedWebView = {},
                notifyRemote = {},
            )

            assertFalse(coordinator.isActive)
            assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())
            assertEquals(1, deliveries.size)
            assertNull(deliveries[0])
            assertEquals(0, restoreCalls)
            assertTrue(
                OsmatWorkOverlayManager.shouldOpenSessionWindow(
                    hasExistingWindow = false,
                    floatingSessionKey = "session-1",
                    enabled = true,
                    overlayPermissionGranted = true,
                    keyguardLocked = false,
                    fileChooserHidden = OsmatWorkOverlayManager.isOverlayHiddenNow(),
                    screenInteractive = true,
                ),
            )

            // Late result or destroy after screen-off abandonment must not re-deliver or restore.
            coordinator.onResultUris(resultOk = true, uris = listOf(Uri.EMPTY))
            coordinator.onDestroy()
            assertEquals(1, deliveries.size)
            assertEquals(0, restoreCalls)
        } finally {
            OsmatWorkOverlayManager.clearFileChooserHook()
            OsmatWorkOverlayManager.setFileChooserHidden(false)
        }
    }

    @Test
    fun `closeSessionWindow clears fileChooserHidden and abandons active picker once`() {
        val deliveries = mutableListOf<Array<Uri>?>()
        val coordinator = FloatingFileChooserCoordinator(
            setOverlayHidden = OsmatWorkOverlayManager::setFileChooserHidden,
        )
        OsmatWorkOverlayManager.registerFileChooserHook(
            isActive = { coordinator.isActive },
            onAbandon = coordinator::onAbandoned,
        )
        try {
            coordinator.startWithDeliver(deliver = deliveries::add, launchPicker = {})
            assertTrue(OsmatWorkOverlayManager.isOverlayHiddenNow())

            OsmatWorkOverlayManager.closeSessionWindow()

            assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())
            assertFalse(coordinator.isActive)
            assertEquals(1, deliveries.size)
            assertNull(deliveries[0])
        } finally {
            OsmatWorkOverlayManager.clearFileChooserHook()
            OsmatWorkOverlayManager.setFileChooserHidden(false)
        }
    }

    @Test
    fun `reconcileFileChooserHidden preserves active picker on backgrounding and clears stale flag`() {
        try {
            OsmatWorkOverlayManager.setFileChooserHidden(true)
            assertFalse(
                OsmatWorkOverlayManager.reconcileFileChooserHidden(
                    inForeground = false,
                    isPickerActive = { true },
                ),
            )
            assertTrue(OsmatWorkOverlayManager.isOverlayHiddenNow())

            assertTrue(
                OsmatWorkOverlayManager.reconcileFileChooserHidden(
                    inForeground = false,
                    isPickerActive = { false },
                ),
            )
            assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())

            OsmatWorkOverlayManager.setFileChooserHidden(true)
            assertTrue(
                OsmatWorkOverlayManager.reconcileFileChooserHidden(
                    inForeground = true,
                    isPickerActive = { true },
                ),
            )
            assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())
        } finally {
            OsmatWorkOverlayManager.setFileChooserHidden(false)
        }
    }

    @Test
    fun `floating-initiated picker restores overlay on completion and cancel but not on abandonment`() {
        val events = mutableListOf<String>()
        var floatingActive = true
        val coordinator = FloatingFileChooserCoordinator(
            setOverlayHidden = { hidden -> events.add(if (hidden) "hide" else "show") },
            isFloatingSessionActive = { floatingActive },
            onRestoreFloatingOverlay = { events.add("restore") },
        )

        coordinator.startWithDeliver(
            deliver = { uris -> events.add("deliver:${uris?.size ?: "null"}") },
            launchPicker = {},
        )
        coordinator.onResultUris(resultOk = true, uris = listOf(Uri.EMPTY))
        assertEquals(listOf("hide", "show", "deliver:1", "restore"), events)

        events.clear()
        coordinator.startWithDeliver(deliver = { events.add("deliver:${it?.size ?: "null"}") }, launchPicker = {})
        coordinator.onResultUris(resultOk = false, uris = emptyList())
        assertEquals(listOf("hide", "show", "deliver:null", "restore"), events)

        events.clear()
        coordinator.startWithDeliver(deliver = { events.add("deliver:${it?.size ?: "null"}") }, launchPicker = {})
        coordinator.onAbandoned()
        assertEquals(listOf("hide", "show", "deliver:null"), events)

        events.clear()
        floatingActive = false
        coordinator.startWithDeliver(deliver = { events.add("deliver:${it?.size ?: "null"}") }, launchPicker = {})
        coordinator.onResultUris(resultOk = true, uris = listOf(Uri.EMPTY))
        assertEquals(listOf("hide", "show", "deliver:1"), events)

        OsmatWorkOverlayManager.requestRestoreExpandedOnNextBackground()
        assertTrue(OsmatWorkOverlayManager.consumeRestoreExpandedOnNextBackground())
        assertFalse(OsmatWorkOverlayManager.consumeRestoreExpandedOnNextBackground())

        OsmatWorkOverlayManager.requestRestoreExpandedOnNextBackground()
        OsmatWorkOverlayManager.onScreenInteractiveChanged(
            interactive = false,
            hasOverlay = { false },
            closeOverlay = {},
            pauseStoppedWebView = {},
            notifyRemote = {},
        )
        assertFalse(OsmatWorkOverlayManager.consumeRestoreExpandedOnNextBackground())
    }

    @Test
    fun `external link handoff validates schemes, control chars, hosts, and NEW_TASK flag`() {
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://example.com/docs", "https", "example.com"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://example.com", "HTTP", "example.com"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("mailto:tanner@example.com", "mailto", null))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("javascript:alert(1)", "javascript", null))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("file:///etc/hosts", "file", ""))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://example.com\n", "https", "example.com"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://", "https", ""))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://   ", "http", "   "))
        assertTrue((OverlayExternalLinkHandoff.EXTERNAL_INTENT_FLAGS and Intent.FLAG_ACTIVITY_NEW_TASK) != 0)
    }

    @Test
    fun `external link handoff rejects loopback hosts and ephemeral token urls`() {
        assertFalse(
            OverlayExternalLinkHandoff.isAllowedExternalUrl(
                "http://127.0.0.1:43912/index.html?osmat_token=secret-token",
                "http",
                "127.0.0.1",
            ),
        )
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://localhost:4391/", "http", "localhost"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://app.localhost/", "http", "app.localhost"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://127.0.0.2/", "http", "127.0.0.2"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://127.example.com/", "https", "127.example.com"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://LOCALHOST.:4391/", "https", "LOCALHOST."))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://  localhost. :4391/", "http", "  localhost. "))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::1]:4391/", "http", "[::1]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::1]:4391/", "http", "::1"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://0.0.0.0:4391/", "http", "0.0.0.0"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::ffff:127.0.0.1]:4391/", "http", "[::ffff:127.0.0.1]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::ffff:7f00:1]:4391/", "http", "[::ffff:7f00:1]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[0:0:0:0:0:0:0:1]:4391/", "http", "[0:0:0:0:0:0:0:1]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::]:4391/", "http", "[::]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::127.0.0.1]:4391/", "http", "[::127.0.0.1]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::ffff:0:127.0.0.1]:4391/", "http", "[::ffff:0:127.0.0.1]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::ffff:0.0.0.0]:4391/", "http", "[::ffff:0.0.0.0]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://2130706433:4391/", "http", "2130706433"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://0x7f000001:4391/", "http", "0x7f000001"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://0177.0.0.1:4391/", "http", "0177.0.0.1"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://127.1:4391/", "http", "127.1"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://0:4391/", "http", "0"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://0.1.2.3:4391/", "http", "0.1.2.3"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[::1:4391/", "http", "[::1"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[example.com]/", "http", "[example.com]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://[not:ipv6]/", "http", "[not:ipv6]"))
        assertFalse(OverlayExternalLinkHandoff.isAllowedExternalUrl("http://foo:bar/", "http", "foo:bar"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://0x7f.example.com/", "https", "0x7f.example.com"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://1.1.1.1/", "https", "1.1.1.1"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://[2606:4700:4700::1111]/", "https", "[2606:4700:4700::1111]"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://[::ffff:1.1.1.1]/", "https", "[::ffff:1.1.1.1]"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("https://example.com/docs", "https", "example.com"))
        assertTrue(OverlayExternalLinkHandoff.isAllowedExternalUrl("mailto:tanner@example.com", "mailto", null))
    }

    @Test
    fun `external link handoff collapses overlay before launch on main and background threads`() {
        val mainEvents = mutableListOf<String>()
        val mainOk = OverlayExternalLinkHandoff.dispatchOnUiThread(
            isMainThread = { true },
            runOnUiThread = { error("should run inline on main thread") },
            collapseOverlay = { mainEvents.add("collapse") },
            launch = { mainEvents.add("launch") },
        )
        assertEquals(OverlayExternalLinkHandoff.DispatchResult.LAUNCHED, mainOk)
        assertEquals(listOf("collapse", "launch"), mainEvents)

        val mainFailed = OverlayExternalLinkHandoff.dispatchOnUiThread(
            isMainThread = { true },
            runOnUiThread = { error("should run inline on main thread") },
            collapseOverlay = { mainEvents.add("collapse_fail") },
            launch = { throw IllegalStateException("no browser") },
        )
        assertEquals(OverlayExternalLinkHandoff.DispatchResult.FAILED, mainFailed)
        assertEquals(listOf("collapse", "launch", "collapse_fail"), mainEvents)

        val bgEvents = mutableListOf<String>()
        val bgOk = OverlayExternalLinkHandoff.dispatchOnUiThread(
            isMainThread = { false },
            runOnUiThread = { runnable ->
                val uiThread = Thread(runnable, "test-ui-handoff")
                uiThread.start()
            },
            collapseOverlay = { bgEvents.add("collapse") },
            launch = { bgEvents.add("launch") },
        )
        assertEquals(OverlayExternalLinkHandoff.DispatchResult.LAUNCHED, bgOk)
        assertEquals(listOf("collapse", "launch"), bgEvents)

        val bgFailed = OverlayExternalLinkHandoff.dispatchOnUiThread(
            isMainThread = { false },
            runOnUiThread = { runnable -> Thread(runnable, "test-ui-handoff-fail").start() },
            collapseOverlay = { bgEvents.add("collapse_bg_fail") },
            launch = { throw SecurityException("blocked") },
        )
        assertEquals(OverlayExternalLinkHandoff.DispatchResult.FAILED, bgFailed)
        assertEquals(listOf("collapse", "launch", "collapse_bg_fail"), bgEvents)

        val postFailed = OverlayExternalLinkHandoff.dispatchOnUiThread(
            isMainThread = { false },
            runOnUiThread = { throw IllegalStateException("looper dead") },
            collapseOverlay = { error("must not run") },
            launch = { error("must not run") },
        )
        assertEquals(OverlayExternalLinkHandoff.DispatchResult.FAILED, postFailed)
    }

    @Test
    fun `external link handoff reports PENDING rather than LAUNCHED on timeout with delayed success or failure`() {
        val releaseDelayedSuccess = CountDownLatch(1)
        val delayedSuccessDone = CountDownLatch(1)
        val delayedSuccess = OverlayExternalLinkHandoff.dispatchOnUiThread(
            isMainThread = { false },
            runOnUiThread = { runnable ->
                Thread({
                    releaseDelayedSuccess.await(5, TimeUnit.SECONDS)
                    runnable.run()
                    delayedSuccessDone.countDown()
                }, "test-ui-delayed-ok").start()
            },
            collapseOverlay = {},
            launch = {},
            awaitTimeoutMs = 15L,
        )
        assertEquals(OverlayExternalLinkHandoff.DispatchResult.PENDING, delayedSuccess)
        assertFalse(delayedSuccess == OverlayExternalLinkHandoff.DispatchResult.LAUNCHED)
        releaseDelayedSuccess.countDown()
        assertTrue(delayedSuccessDone.await(5, TimeUnit.SECONDS))

        val releaseDelayedFailure = CountDownLatch(1)
        val delayedFailureDone = CountDownLatch(1)
        val delayedFailure = OverlayExternalLinkHandoff.dispatchOnUiThread(
            isMainThread = { false },
            runOnUiThread = { runnable ->
                Thread({
                    releaseDelayedFailure.await(5, TimeUnit.SECONDS)
                    runnable.run()
                    delayedFailureDone.countDown()
                }, "test-ui-delayed-fail").start()
            },
            collapseOverlay = {},
            launch = { throw SecurityException("late activity launch failure") },
            awaitTimeoutMs = 15L,
        )
        assertEquals(OverlayExternalLinkHandoff.DispatchResult.PENDING, delayedFailure)
        assertFalse(delayedFailure == OverlayExternalLinkHandoff.DispatchResult.LAUNCHED)
        releaseDelayedFailure.countDown()
        assertTrue(delayedFailureDone.await(5, TimeUnit.SECONDS))
    }

    @Test
    fun `startExpanded merges WebView recovery with one-shot picker restore and keeps normal background docked`() {
        // Normal background entry with no pending picker restore starts docked (not expanded).
        assertFalse(OsmatWorkOverlayManager.consumeRestoreExpandedOnNextBackground())
        assertFalse(OsmatWorkOverlayManager.resolveStartExpanded(requestedStartExpanded = false))
        val normalDocked = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.RIGHT,
            startExpanded = false,
        )
        assertEquals(OsmatWorkOverlayView.Dock.RIGHT, normalDocked.dock)
        assertEquals(1f, normalDocked.collapseProgress)

        // WebView recovery startExpanded=true stays expanded even without a pending picker flag.
        assertTrue(OsmatWorkOverlayManager.resolveStartExpanded(requestedStartExpanded = true))

        // #1240 recovery startExpanded=true stays expanded and also consumes any pending picker flag.
        OsmatWorkOverlayManager.requestRestoreExpandedOnNextBackground()
        assertTrue(OsmatWorkOverlayManager.resolveStartExpanded(requestedStartExpanded = true))
        assertFalse(OsmatWorkOverlayManager.consumeRestoreExpandedOnNextBackground())

        // Normal backgrounding (startExpanded=false) honors and consumes pending picker restore once.
        OsmatWorkOverlayManager.requestRestoreExpandedOnNextBackground()
        assertTrue(OsmatWorkOverlayManager.resolveStartExpanded(requestedStartExpanded = false))
        assertFalse(OsmatWorkOverlayManager.resolveStartExpanded(requestedStartExpanded = false))

        // Overlay opened expanded (via #1240 recovery or picker restore) collapses on external link
        // and transitions cleanly back to expanded when the user returns and taps the handle.
        val initial = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.LEFT,
            startExpanded = true,
        )
        assertEquals(OsmatWorkOverlayView.Dock.NONE, initial.dock)
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, initial.visualEdge)
        assertEquals(0f, initial.collapseProgress)

        var currentDock = initial.dock
        var currentEdge = initial.visualEdge
        var currentProgress = initial.collapseProgress
        val events = mutableListOf<String>()

        val launched = OverlayExternalLinkHandoff.dispatchOnUiThread(
            isMainThread = { true },
            runOnUiThread = { error("inline on main") },
            collapseOverlay = {
                val collapsePlan = checkNotNull(
                    OsmatWorkOverlayView.computeInterruptibleTransition(
                        currentDock = currentDock,
                        nextDock = currentEdge,
                        currentEdge = currentEdge,
                        currentProgress = currentProgress,
                    ),
                )
                assertFalse(collapsePlan.opening)
                currentDock = collapsePlan.nextDock
                currentEdge = collapsePlan.visualEdge
                currentProgress = collapsePlan.targetProgress
                events.add("collapse:${currentDock.name}")
            },
            launch = { events.add("launch") },
        )
        assertEquals(OverlayExternalLinkHandoff.DispatchResult.LAUNCHED, launched)
        assertEquals(listOf("collapse:LEFT", "launch"), events)
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, currentDock)
        assertEquals(1f, currentProgress)

        // Returning from external app and tapping the docked handle expands normally.
        val expandPlan = checkNotNull(
            OsmatWorkOverlayView.computeInterruptibleTransition(
                currentDock = currentDock,
                nextDock = OsmatWorkOverlayView.Dock.NONE,
                currentEdge = currentEdge,
                currentProgress = currentProgress,
            ),
        )
        assertTrue(expandPlan.opening)
        assertEquals(OsmatWorkOverlayView.Dock.NONE, expandPlan.nextDock)
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, expandPlan.visualEdge)
        assertEquals(0f, expandPlan.targetProgress)
    }
}
