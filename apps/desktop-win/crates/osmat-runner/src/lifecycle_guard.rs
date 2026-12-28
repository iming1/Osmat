// Author: Tanner
// Pure lifecycle generation, bounded non-blocking stop, and legacy takeover wait helpers.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, TryLockError};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupCommitOutcome {
    Committed,
    ShuttingDown,
    StopRequested,
    Superseded,
}

/// Checks whether an in-flight startup attempt belonging to `expected_gen` is still valid.
pub fn check_startup_generation(
    expected_gen: u64,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    lifecycle_gen: &AtomicU64,
) -> StartupCommitOutcome {
    if shutting_down.load(Ordering::SeqCst) {
        StartupCommitOutcome::ShuttingDown
    } else if stop_requested.load(Ordering::SeqCst) {
        StartupCommitOutcome::StopRequested
    } else if lifecycle_gen.load(Ordering::SeqCst) != expected_gen {
        StartupCommitOutcome::Superseded
    } else {
        StartupCommitOutcome::Committed
    }
}

/// Verifies `shutting_down`, `stop_requested`, and `lifecycle_gen == expected_gen` under the
/// narrow `state_lock` before committing a freshly spawned resource. If stale, drops the lock
/// and immediately reaps the spawned resource via `reap_stale`.
#[allow(clippy::too_many_arguments)]
pub fn commit_spawned_runner_if_current<T, FCommit, FReap>(
    state_lock: &Mutex<()>,
    expected_gen: u64,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    lifecycle_gen: &AtomicU64,
    spawned: T,
    commit: FCommit,
    reap_stale: FReap,
) -> StartupCommitOutcome
where
    FCommit: FnOnce(T),
    FReap: FnOnce(T),
{
    let guard = state_lock.lock().unwrap_or_else(|e| e.into_inner());
    let outcome =
        check_startup_generation(expected_gen, shutting_down, stop_requested, lifecycle_gen);
    if outcome != StartupCommitOutcome::Committed {
        drop(guard);
        reap_stale(spawned);
        return outcome;
    }
    commit(spawned);
    drop(guard);
    StartupCommitOutcome::Committed
}

/// Marks shutdown, increments `lifecycle_gen`, wakes the watchdog, and reaps managed state
/// without blocking indefinitely on `state_lock`.
pub fn request_managed_runner_stop<FWake, FReap>(
    state_lock: &Mutex<()>,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
    lifecycle_gen: &AtomicU64,
    mut wake_watchdog: FWake,
    mut reap_managed: FReap,
) -> u64
where
    FWake: FnMut(),
    FReap: FnMut(),
{
    shutting_down.store(true, Ordering::SeqCst);
    stop_requested.store(true, Ordering::SeqCst);
    watchdog_armed.store(false, Ordering::SeqCst);
    let next_gen = lifecycle_gen.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    wake_watchdog();
    reap_managed();
    let deadline = Instant::now() + Duration::from_millis(50);
    loop {
        match state_lock.try_lock() {
            Ok(_guard) => {
                reap_managed();
                break;
            }
            Err(TryLockError::Poisoned(poisoned)) => {
                let _guard = poisoned.into_inner();
                reap_managed();
                break;
            }
            Err(TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    reap_managed();
                    break;
                }
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }
    next_gen
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyTakeoverWaitOutcome {
    Released,
    ShuttingDown,
    Superseded,
    TimedOut,
}

/// Polls until terminated legacy runner processes and their port are released, aborting
/// immediately if `shutting_down` becomes `true` or `lifecycle_gen` advances.
pub fn wait_for_legacy_runner_release<FActive, FSleep>(
    timeout: Duration,
    poll_interval: Duration,
    expected_gen: u64,
    shutting_down: &AtomicBool,
    lifecycle_gen: &AtomicU64,
    mut is_legacy_active: FActive,
    mut sleep: FSleep,
) -> LegacyTakeoverWaitOutcome
where
    FActive: FnMut() -> bool,
    FSleep: FnMut(Duration),
{
    let deadline = Instant::now() + timeout;
    let check_abort = || {
        if shutting_down.load(Ordering::SeqCst) {
            Some(LegacyTakeoverWaitOutcome::ShuttingDown)
        } else if lifecycle_gen.load(Ordering::SeqCst) != expected_gen {
            Some(LegacyTakeoverWaitOutcome::Superseded)
        } else {
            None
        }
    };
    loop {
        if let Some(abort) = check_abort() {
            return abort;
        }
        if !is_legacy_active() {
            return LegacyTakeoverWaitOutcome::Released;
        }
        if let Some(abort) = check_abort() {
            return abort;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return LegacyTakeoverWaitOutcome::TimedOut;
        };
        if remaining.is_zero() {
            return LegacyTakeoverWaitOutcome::TimedOut;
        }
        sleep(poll_interval.min(remaining));
    }
}
