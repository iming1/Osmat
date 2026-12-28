// Author: Tanner
// Osmat — Bounded Main Window Teardown Gate & Authenticated Single-Instance IPC ACK Parsing

use std::env;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::thread::ThreadId;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const FALLBACK_UNCLOAK_TIMEOUT_MS: u64 = 1200;
pub const WINDOW_DESTROY_TIMEOUT: Duration = Duration::from_millis(1500);
pub const WEBVIEW_CREATE_RETRY_DELAY: Duration = Duration::from_millis(120);
pub const WINDOW_ERROR_NOTIFY_COOLDOWN: Duration = Duration::from_secs(15);
pub const SINGLE_INSTANCE_ACK_PREFIX: &str = "OSMAT_ACK";

static UI_THREAD_ID: OnceLock<ThreadId> = OnceLock::new();

pub fn register_ui_thread() {
    let _ = UI_THREAD_ID.set(std::thread::current().id());
}

pub fn is_ui_thread() -> bool {
    UI_THREAD_ID
        .get()
        .is_some_and(|&id| id == std::thread::current().id())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowRevealState {
    Closed,
    Cloaked {
        generation: u64,
        pending_activate_focus: bool,
    },
    Revealed {
        generation: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExistingWindowAction {
    MergedIntoPendingReveal,
    RevealNow {
        generation: u64,
        activate_focus: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitialRevealClaim {
    pub generation: u64,
    pub activate_focus: bool,
    pub pending_eval_script: Option<String>,
}

#[derive(Debug)]
pub struct WindowRevealMachine {
    next_generation: u64,
    state: WindowRevealState,
    pending_release_generation: Option<u64>,
    pending_eval_script: Option<String>,
}

impl Default for WindowRevealMachine {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowRevealMachine {
    pub fn new() -> Self {
        Self {
            next_generation: 0,
            state: WindowRevealState::Closed,
            pending_release_generation: None,
            pending_eval_script: None,
        }
    }

    pub fn state(&self) -> WindowRevealState {
        self.state
    }

    pub fn current_generation(&self) -> u64 {
        self.next_generation
    }

    pub fn can_eval_live_toast(&self) -> bool {
        matches!(self.state, WindowRevealState::Revealed { .. })
            && self.pending_release_generation.is_none()
    }

    pub fn begin_window_create(&mut self, activate_focus: bool) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        let generation = self.next_generation;
        self.state = WindowRevealState::Cloaked {
            generation,
            pending_activate_focus: activate_focus,
        };
        self.pending_release_generation = None;
        self.pending_eval_script = None;
        generation
    }

    pub fn on_open_or_focus_existing(
        &mut self,
        activate_focus: bool,
        eval_script: Option<String>,
    ) -> ExistingWindowAction {
        self.pending_release_generation = None;
        match self.state {
            WindowRevealState::Cloaked {
                generation,
                pending_activate_focus,
            } => {
                if let Some(script) = eval_script {
                    self.pending_eval_script = Some(script);
                }
                self.state = WindowRevealState::Cloaked {
                    generation,
                    pending_activate_focus: pending_activate_focus || activate_focus,
                };
                ExistingWindowAction::MergedIntoPendingReveal
            }
            WindowRevealState::Revealed { generation } => ExistingWindowAction::RevealNow {
                generation,
                activate_focus,
            },
            WindowRevealState::Closed => {
                let generation = self.next_generation;
                self.state = WindowRevealState::Revealed { generation };
                ExistingWindowAction::RevealNow {
                    generation,
                    activate_focus,
                }
            }
        }
    }

    pub fn claim_initial_reveal(
        &mut self,
        expected_generation: Option<u64>,
    ) -> Option<InitialRevealClaim> {
        let WindowRevealState::Cloaked {
            generation,
            pending_activate_focus,
        } = self.state
        else {
            return None;
        };
        if let Some(expected) = expected_generation {
            if expected != generation {
                return None;
            }
        }
        self.state = WindowRevealState::Revealed { generation };
        Some(InitialRevealClaim {
            generation,
            activate_focus: pending_activate_focus,
            pending_eval_script: self.pending_eval_script.take(),
        })
    }

    fn active_generation(&self) -> Option<u64> {
        match self.state {
            WindowRevealState::Cloaked { generation, .. }
            | WindowRevealState::Revealed { generation } => Some(generation),
            WindowRevealState::Closed => None,
        }
    }

    pub fn try_schedule_release(&mut self) -> Option<u64> {
        let generation = self.active_generation()?;
        if self.pending_release_generation == Some(generation) {
            return None;
        }
        self.pending_release_generation = Some(generation);
        Some(generation)
    }

    pub fn begin_release_window(&mut self, expected_generation: Option<u64>) -> Option<u64> {
        if let Some(expected) = expected_generation {
            if self.active_generation() != Some(expected)
                || self.pending_release_generation != Some(expected)
            {
                return None;
            }
        }
        Some(self.on_release_window())
    }

    pub fn restore_alive_after_release_failure(&mut self) {
        if matches!(self.state, WindowRevealState::Closed) {
            self.state = WindowRevealState::Revealed {
                generation: self.next_generation,
            };
            self.pending_release_generation = None;
        }
    }

    pub fn on_release_window(&mut self) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        self.state = WindowRevealState::Closed;
        self.pending_release_generation = None;
        self.pending_eval_script = None;
        self.next_generation
    }
}

fn main_window_reveal_machine() -> &'static Mutex<WindowRevealMachine> {
    static MACHINE: OnceLock<Mutex<WindowRevealMachine>> = OnceLock::new();
    MACHINE.get_or_init(|| Mutex::new(WindowRevealMachine::new()))
}

pub fn begin_window_create(activate_focus: bool) -> u64 {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .begin_window_create(activate_focus)
}

pub fn on_open_or_focus_existing(
    activate_focus: bool,
    eval_script: Option<String>,
) -> ExistingWindowAction {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .on_open_or_focus_existing(activate_focus, eval_script)
}

pub fn claim_initial_reveal(expected_generation: Option<u64>) -> Option<InitialRevealClaim> {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .claim_initial_reveal(expected_generation)
}

pub fn try_schedule_release() -> Option<u64> {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .try_schedule_release()
}

pub fn begin_release_window(expected_generation: Option<u64>) -> Option<u64> {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .begin_release_window(expected_generation)
}

pub fn restore_alive_after_release_failure() {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .restore_alive_after_release_failure();
}

pub fn on_release_window() -> u64 {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .on_release_window()
}

pub fn current_window_generation() -> u64 {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .current_generation()
}

pub fn can_eval_live_toast() -> bool {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .can_eval_live_toast()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitRequestedAction {
    PreventExit,
    RunCleanupAndAllowExit,
    AllowExit,
}

/// Evaluates whether `RunEvent::ExitRequested` should prevent exit while background
/// quit teardown is still running, run synchronous fallback cleanup, or allow exit.
pub fn decide_exit_requested(
    quit_requested: &AtomicBool,
    cleanup_started: &AtomicBool,
    cleanup_done: &AtomicBool,
) -> ExitRequestedAction {
    if !quit_requested.load(Ordering::SeqCst) {
        return ExitRequestedAction::PreventExit;
    }
    if cleanup_done.load(Ordering::SeqCst) {
        return ExitRequestedAction::AllowExit;
    }
    if !cleanup_started.swap(true, Ordering::SeqCst) {
        return ExitRequestedAction::RunCleanupAndAllowExit;
    }
    if cleanup_done.load(Ordering::SeqCst) {
        ExitRequestedAction::AllowExit
    } else {
        ExitRequestedAction::PreventExit
    }
}

/// Runs one initial window build and at most one retry after `retry_delay` within a single
/// open attempt, so a double failure never locks out subsequent open attempts.
pub fn try_build_window_with_retry<T, E, F, S>(
    mut build_once: F,
    mut sleep_fn: S,
    retry_delay: Duration,
) -> Result<T, E>
where
    F: FnMut() -> Result<T, E>,
    S: FnMut(Duration),
{
    match build_once() {
        Ok(win) => Ok(win),
        Err(_first_err) => {
            sleep_fn(retry_delay);
            build_once()
        }
    }
}

/// Cooldown gate that suppresses rapid duplicate desktop error alerts while allowing
/// immediate notification again after recovery or once the cooldown window elapses.
#[derive(Debug)]
pub struct AlertCooldown {
    cooldown: Duration,
    last_notified_at: Option<Instant>,
}

impl AlertCooldown {
    pub fn new(cooldown: Duration) -> Self {
        Self {
            cooldown,
            last_notified_at: None,
        }
    }

    pub fn should_notify_at(&mut self, now: Instant) -> bool {
        if let Some(last) = self.last_notified_at {
            if now.saturating_duration_since(last) < self.cooldown {
                return false;
            }
        }
        self.last_notified_at = Some(now);
        true
    }

    pub fn reset(&mut self) {
        self.last_notified_at = None;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowOpenTooltip {
    Default,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowOpenFeedbackAction {
    /// A newer open attempt already committed feedback; drop this stale result.
    IgnoreStale,
    /// Open succeeded; restore default tray tooltip.
    RestoreDefaultTooltip,
    /// Open failed; show error tray tooltip and optionally emit a toast notification.
    ShowError { notify: bool },
}

/// Orders concurrent window-open feedback by monotonic attempt sequence so an older
/// delayed result can never overwrite a newer outcome's tooltip or alert state.
#[derive(Debug)]
pub struct WindowOpenFeedbackState {
    last_applied_seq: u64,
    cooldown: AlertCooldown,
}

impl WindowOpenFeedbackState {
    pub fn new(notify_cooldown: Duration) -> Self {
        Self {
            last_applied_seq: 0,
            cooldown: AlertCooldown::new(notify_cooldown),
        }
    }

    pub fn record_outcome(
        &mut self,
        attempt_seq: u64,
        succeeded: bool,
        now: Instant,
    ) -> WindowOpenFeedbackAction {
        if attempt_seq == 0 || attempt_seq <= self.last_applied_seq {
            return WindowOpenFeedbackAction::IgnoreStale;
        }
        self.last_applied_seq = attempt_seq;
        if succeeded {
            self.cooldown.reset();
            WindowOpenFeedbackAction::RestoreDefaultTooltip
        } else {
            let notify = self.cooldown.should_notify_at(now);
            WindowOpenFeedbackAction::ShowError { notify }
        }
    }
}

/// Serializes both success and failure window-open feedback (tray tooltip updates
/// and rate-limited error notifications) under one lock so an older failure can
/// never emit a late error toast after a newer success has restored the default
/// tooltip, without holding `window_create_lock` or blocking the UI thread.
#[derive(Debug)]
pub struct WindowOpenFeedbackCoordinator {
    state: Mutex<WindowOpenFeedbackState>,
}

impl WindowOpenFeedbackCoordinator {
    pub fn new(notify_cooldown: Duration) -> Self {
        Self {
            state: Mutex::new(WindowOpenFeedbackState::new(notify_cooldown)),
        }
    }

    pub fn commit_outcome<E, Q, T, N>(
        &self,
        attempt_seq: u64,
        result: Result<(), E>,
        now: Instant,
        is_quit_requested: Q,
        mut on_tooltip: T,
        mut on_notify: N,
    ) where
        Q: Fn() -> bool,
        T: FnMut(WindowOpenTooltip),
        N: FnMut(E),
    {
        if is_quit_requested() || attempt_seq == 0 {
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if is_quit_requested() {
            return;
        }
        match state.record_outcome(attempt_seq, result.is_ok(), now) {
            WindowOpenFeedbackAction::IgnoreStale => {}
            WindowOpenFeedbackAction::RestoreDefaultTooltip => {
                on_tooltip(WindowOpenTooltip::Default);
            }
            WindowOpenFeedbackAction::ShowError { notify } => {
                on_tooltip(WindowOpenTooltip::Error);
                if notify && !is_quit_requested() {
                    if let Err(err) = result {
                        on_notify(err);
                    }
                }
            }
        }
    }
}

pub fn write_recovery_crash_log(reason: &str) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let log_dir = env::temp_dir().join("osmat-desktop");
    let _ = fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("crash.log");
    let entry = format!("[{ts}] WebView2 open failed after per-attempt retry (max=1): {reason}\n");
    let _ = fs::write(log_path, entry);
}

#[derive(Default)]
struct DestroyGateState {
    next_token: u64,
    active_token: Option<u64>,
    destroyed: bool,
}

/// Serializes asynchronous `win.destroy()` teardown with concurrent window creation
/// so a rapid close-to-tray reopen waits for `WindowEvent::Destroyed` up to a strict timeout.
pub struct WindowDestroyGate {
    state: Mutex<DestroyGateState>,
    cvar: Condvar,
}

impl WindowDestroyGate {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(DestroyGateState::default()),
            cvar: Condvar::new(),
        }
    }

    pub fn begin(&self) -> u64 {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.next_token = st.next_token.wrapping_add(1).max(1);
        let token = st.next_token;
        st.active_token = Some(token);
        st.destroyed = false;
        token
    }

    pub fn notify_destroyed(&self) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_token.is_some() {
            st.destroyed = true;
            self.cvar.notify_all();
            true
        } else {
            false
        }
    }

    pub fn cancel(&self, token: u64) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_token == Some(token) {
            st.active_token = None;
            st.destroyed = false;
            self.cvar.notify_all();
        }
    }

    pub fn wait_for(&self, token: u64, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if st.active_token != Some(token) {
                return false;
            }
            if st.destroyed {
                st.active_token = None;
                st.destroyed = false;
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                st.active_token = None;
                st.destroyed = false;
                return false;
            }
            let remaining = deadline.saturating_duration_since(now);
            let (guard, wait_res) = self
                .cvar
                .wait_timeout(st, remaining)
                .unwrap_or_else(|e| e.into_inner());
            st = guard;
            if wait_res.timed_out() && !st.destroyed {
                if st.active_token == Some(token) {
                    st.active_token = None;
                    st.destroyed = false;
                }
                return false;
            }
        }
    }
}

impl Default for WindowDestroyGate {
    fn default() -> Self {
        Self::new()
    }
}

fn main_window_destroy_gate() -> &'static WindowDestroyGate {
    static GATE: OnceLock<WindowDestroyGate> = OnceLock::new();
    GATE.get_or_init(WindowDestroyGate::new)
}

pub fn begin_main_window_destroy() -> u64 {
    main_window_destroy_gate().begin()
}

pub fn notify_main_window_destroyed() -> bool {
    main_window_destroy_gate().notify_destroyed()
}

pub fn cancel_main_window_destroy(token: u64) {
    main_window_destroy_gate().cancel(token);
}

pub fn wait_for_main_window_destroyed(token: u64, timeout: Duration) -> bool {
    main_window_destroy_gate().wait_for(token, timeout)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SingleInstanceAck {
    pub host_pid: Option<u32>,
}

pub fn format_single_instance_ack(host_pid: u32) -> String {
    format!("{SINGLE_INSTANCE_ACK_PREFIX} {host_pid}\n")
}

/// Parses an authenticated single-instance IPC reply (`OSMAT_ACK <host_pid>` or legacy `OSMAT_ACK`).
/// Rejects foreign responses and malformed/zero/sentinel PID values.
pub fn parse_single_instance_ack(raw: &str) -> Option<SingleInstanceAck> {
    let trimmed = raw.trim();
    if trimmed == SINGLE_INSTANCE_ACK_PREFIX {
        return Some(SingleInstanceAck { host_pid: None });
    }
    let rest = trimmed.strip_prefix(SINGLE_INSTANCE_ACK_PREFIX)?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let pid_str = rest.trim();
    if pid_str.is_empty() || !pid_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let pid = pid_str.parse::<u32>().ok()?;
    if pid == 0 || pid == u32::MAX {
        return None;
    }
    Some(SingleInstanceAck {
        host_pid: Some(pid),
    })
}

#[cfg(test)]
#[path = "window_lifecycle_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "window_lifecycle_pending_script_tests.rs"]
mod pending_script_tests;
