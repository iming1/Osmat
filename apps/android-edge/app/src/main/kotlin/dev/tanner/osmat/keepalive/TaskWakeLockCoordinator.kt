package dev.tanner.osmat.keepalive

/**
 * Pure JVM coordinator for bounded `PARTIAL_WAKE_LOCK` leases with monotonic per-lease tokens
 * and generation invalidation on forced teardown.
 *
 * Author: Tanner
 */
internal class TaskWakeLockCoordinator(
    private val maxTimeoutMs: Long = OsmatKeepAliveService.MAX_WAKE_LOCK_TIMEOUT_MS,
    private val minTimeoutMs: Long = 1_000L,
    private val onAcquireUnderlying: (Long) -> Unit,
    private val onReleaseUnderlying: () -> Unit,
) {
    private val mutex = Any()
    private var generation: Long = 1L
    private var nextLeaseId: Long = 1L
    private val activeLeases = HashSet<Long>()

    val activeLeaseCount: Int
        get() = synchronized(mutex) { activeLeases.size }

    val currentGeneration: Long
        get() = synchronized(mutex) { generation }

    fun acquire(timeoutMs: Long = maxTimeoutMs): Long {
        val clamped = timeoutMs.coerceIn(minTimeoutMs, maxTimeoutMs)
        return synchronized(mutex) {
            val leaseId = nextLeaseId++
            activeLeases.add(leaseId)
            runCatching { onAcquireUnderlying(clamped) }
            leaseId
        }
    }

    fun release(leaseId: Long): Boolean {
        if (leaseId <= 0L) return false
        return synchronized(mutex) {
            if (!activeLeases.remove(leaseId)) return false
            if (activeLeases.isEmpty()) {
                runCatching { onReleaseUnderlying() }
            }
            true
        }
    }

    fun forceReleaseAll(): Long = synchronized(mutex) {
        generation += 1L
        activeLeases.clear()
        runCatching { onReleaseUnderlying() }
        generation
    }
}
