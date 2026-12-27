package dev.tanner.osmat

import dev.tanner.osmat.keepalive.KeepAliveStateLatch
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Pure JVM unit tests verifying [OsmatKeepAliveService.teardownOnForegroundTimeout]
 * teardown ordering, fault isolation, and [KeepAliveStateLatch] recovery.
 *
 * Author: Tanner
 */
class KeepAliveTimeoutTeardownTest {

    @Test
    fun `timeout teardown stops stream, resets latch, releases wake locks, demotes foreground, cancels notification, and stops self in order`() {
        val latch = KeepAliveStateLatch()
        assertTrue(latch.requestStart())
        assertTrue(latch.onForegroundEntered())
        assertTrue(latch.snapshot().isRunning)

        val steps = mutableListOf<String>()
        OsmatKeepAliveService.teardownOnForegroundTimeout(
            stateLatch = latch,
            stopNativeKeepAliveStream = {
                assertTrue(latch.snapshot().isRunning)
                steps.add("stopStream")
            },
            forceReleaseWakeLocks = {
                assertFalse(latch.snapshot().isRunning)
                assertFalse(latch.snapshot().isStarting)
                steps.add("releaseWakeLocks")
            },
            stopForeground = { steps.add("stopForeground") },
            cancelNotification = { steps.add("cancelNotification") },
            stopSelf = { steps.add("stopSelf") },
        )

        assertEquals(
            listOf(
                "stopStream",
                "releaseWakeLocks",
                "stopForeground",
                "cancelNotification",
                "stopSelf",
            ),
            steps,
        )
        val after = latch.snapshot()
        assertFalse(after.isStarting)
        assertFalse(after.isRunning)
        assertFalse(after.stopRequested)
        assertTrue(latch.requestStart())
    }

    @Test
    fun `timeout teardown still cancels notification, stops self, and allows restart when stopForeground throws`() {
        val latch = KeepAliveStateLatch()
        assertTrue(latch.requestStart())
        assertTrue(latch.onForegroundEntered())

        val steps = mutableListOf<String>()
        OsmatKeepAliveService.teardownOnForegroundTimeout(
            stateLatch = latch,
            stopNativeKeepAliveStream = { steps.add("stopStream") },
            forceReleaseWakeLocks = { steps.add("releaseWakeLocks") },
            stopForeground = {
                steps.add("stopForeground")
                throw IllegalStateException("stopForeground failed")
            },
            cancelNotification = { steps.add("cancelNotification") },
            stopSelf = { steps.add("stopSelf") },
        )

        assertEquals(
            listOf(
                "stopStream",
                "releaseWakeLocks",
                "stopForeground",
                "cancelNotification",
                "stopSelf",
            ),
            steps,
        )
        val after = latch.snapshot()
        assertFalse(after.isStarting)
        assertFalse(after.isRunning)
        assertFalse(after.stopRequested)
        assertTrue(latch.requestStart())
    }

    @Test
    fun `timeout teardown still calls stopSelf when notification cancellation throws`() {
        val latch = KeepAliveStateLatch()
        assertTrue(latch.requestStart())

        var stopSelfCalled = false
        OsmatKeepAliveService.teardownOnForegroundTimeout(
            stateLatch = latch,
            stopNativeKeepAliveStream = {},
            forceReleaseWakeLocks = {},
            stopForeground = {},
            cancelNotification = { throw RuntimeException("cancelNotification failed") },
            stopSelf = { stopSelfCalled = true },
        )

        assertTrue(stopSelfCalled)
        assertTrue(latch.requestStart())
    }
}
