// Author: Tanner
// Osmat — WebView2 Runtime ProcessFailed Classifier, Single-Retry RecoveryBudget & COM Hook

use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, WebviewWindow};

#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use tauri::Manager;

pub const DEFAULT_RECOVERY_MAX_RETRIES: u32 = 1;

// Raw COREWEBVIEW2_PROCESS_FAILED_KIND values from WebView2.h.
pub const KIND_BROWSER_PROCESS_EXITED: i32 = 0;
pub const KIND_RENDER_PROCESS_EXITED: i32 = 1;
pub const KIND_RENDER_PROCESS_UNRESPONSIVE: i32 = 2;
pub const KIND_FRAME_RENDER_PROCESS_EXITED: i32 = 3;
pub const KIND_UTILITY_PROCESS_EXITED: i32 = 4;
pub const KIND_SANDBOX_HELPER_PROCESS_EXITED: i32 = 5;
pub const KIND_GPU_PROCESS_EXITED: i32 = 6;
pub const KIND_PPAPI_PLUGIN_PROCESS_EXITED: i32 = 7;
pub const KIND_PPAPI_BROKER_PROCESS_EXITED: i32 = 8;
pub const KIND_UNKNOWN_PROCESS_EXITED: i32 = 9;

// Raw COREWEBVIEW2_PROCESS_FAILED_REASON values from WebView2.h.
pub const REASON_UNEXPECTED: i32 = 0;
pub const REASON_UNRESPONSIVE: i32 = 1;
pub const REASON_TERMINATED: i32 = 2;
pub const REASON_CRASHED: i32 = 3;
pub const REASON_LAUNCH_FAILED: i32 = 4;
pub const REASON_OUT_OF_MEMORY: i32 = 5;
pub const REASON_PROFILE_DELETED: i32 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessFailedAction {
    /// Browser process died; dead HWND must be torn down and recreated.
    RecreateWindow,
    /// Main-frame renderer exited or hung; attempt in-place reload or recreate under same budget.
    ReloadOrRecreate,
    /// Non-fatal subframe, utility, GPU, or unknown process failure; log only.
    LogOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessFailedClassification {
    pub raw_kind: i32,
    pub kind_name: &'static str,
    pub action: ProcessFailedAction,
}

/// Classifies a raw `COREWEBVIEW2_PROCESS_FAILED_KIND` value into a recovery action.
pub fn classify_process_failed_kind(raw_kind: i32) -> ProcessFailedClassification {
    match raw_kind {
        KIND_BROWSER_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "BrowserProcessExited",
            action: ProcessFailedAction::RecreateWindow,
        },
        KIND_RENDER_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "RenderProcessExited",
            action: ProcessFailedAction::ReloadOrRecreate,
        },
        KIND_RENDER_PROCESS_UNRESPONSIVE => ProcessFailedClassification {
            raw_kind,
            kind_name: "RenderProcessUnresponsive",
            action: ProcessFailedAction::ReloadOrRecreate,
        },
        KIND_FRAME_RENDER_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "FrameRenderProcessExited",
            action: ProcessFailedAction::LogOnly,
        },
        KIND_UTILITY_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "UtilityProcessExited",
            action: ProcessFailedAction::LogOnly,
        },
        KIND_SANDBOX_HELPER_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "SandboxHelperProcessExited",
            action: ProcessFailedAction::LogOnly,
        },
        KIND_GPU_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "GpuProcessExited",
            action: ProcessFailedAction::LogOnly,
        },
        KIND_PPAPI_PLUGIN_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "PpapiPluginProcessExited",
            action: ProcessFailedAction::LogOnly,
        },
        KIND_PPAPI_BROKER_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "PpapiBrokerProcessExited",
            action: ProcessFailedAction::LogOnly,
        },
        KIND_UNKNOWN_PROCESS_EXITED => ProcessFailedClassification {
            raw_kind,
            kind_name: "UnknownProcessExited",
            action: ProcessFailedAction::LogOnly,
        },
        _ => ProcessFailedClassification {
            raw_kind,
            kind_name: "UnrecognizedProcessFailedKind",
            action: ProcessFailedAction::LogOnly,
        },
    }
}

pub fn format_process_failed_reason(raw_reason: Option<i32>) -> &'static str {
    match raw_reason {
        Some(REASON_UNEXPECTED) => "Unexpected",
        Some(REASON_UNRESPONSIVE) => "Unresponsive",
        Some(REASON_TERMINATED) => "Terminated",
        Some(REASON_CRASHED) => "Crashed",
        Some(REASON_LAUNCH_FAILED) => "LaunchFailed",
        Some(REASON_OUT_OF_MEMORY) => "OutOfMemory",
        Some(REASON_PROFILE_DELETED) => "ProfileDeleted",
        _ => "Unknown",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryDecision {
    /// Callback belongs to an already-released/stale generation or shutdown is in progress.
    Ignore,
    /// Non-fatal process failure; log without tearing down or reloading the main window.
    LogOnly { generation: u64 },
    /// Consume budget and tear down + recreate the dead main window off the UI thread.
    RecreateWindow { generation: u64, retry_count: u32 },
    /// Consume budget and attempt in-place reload (falling back to recreate if reload fails).
    ReloadOrRecreate { generation: u64, retry_count: u32 },
    /// Budget exhausted before healthy first-frame reveal; log crash.log and release HWND to tray.
    TripCircuitBreaker { generation: u64 },
}

/// Single-retry circuit breaker (`max_retries = 1` per unhealthy cycle) tracking the active
/// main window generation so stale COM callbacks from already-released windows are ignored.
#[derive(Debug)]
pub struct RecoveryBudget {
    max_retries: u32,
    retries_used: u32,
    active_generation: Option<u64>,
}

impl Default for RecoveryBudget {
    fn default() -> Self {
        Self::new(DEFAULT_RECOVERY_MAX_RETRIES)
    }
}

impl RecoveryBudget {
    pub fn new(max_retries: u32) -> Self {
        Self {
            max_retries,
            retries_used: 0,
            active_generation: None,
        }
    }

    pub fn retries_used(&self) -> u32 {
        self.retries_used
    }

    pub fn active_generation(&self) -> Option<u64> {
        self.active_generation
    }

    /// Registers a newly built main window generation without resetting `retries_used`;
    /// the budget only resets once the new generation reports `osmat_first_frame_ready`.
    pub fn on_window_created(&mut self, generation: u64) {
        self.active_generation = Some(generation);
    }

    /// Clears the active generation when the main window is intentionally released to tray.
    pub fn on_window_released(&mut self) {
        self.active_generation = None;
    }

    /// Invalidates a specific generation (e.g., when escalating a failed reload into teardown)
    /// so duplicate callbacks from the dying window cannot double-trigger recovery.
    pub fn invalidate_generation(&mut self, generation: u64) {
        if self.active_generation == Some(generation) {
            self.active_generation = None;
        }
    }

    /// Resets the retry budget when `osmat_first_frame_ready` confirms the active generation
    /// is healthy. Stale generations are ignored.
    pub fn on_first_frame_ready(&mut self, generation: u64) -> bool {
        if self.active_generation == Some(generation) {
            self.retries_used = 0;
            true
        } else {
            false
        }
    }

    /// Evaluates a `ProcessFailed` callback for `generation`.
    pub fn on_process_failed(
        &mut self,
        generation: u64,
        action: ProcessFailedAction,
        quit_requested: bool,
    ) -> RecoveryDecision {
        if quit_requested || self.active_generation != Some(generation) {
            return RecoveryDecision::Ignore;
        }
        if action == ProcessFailedAction::LogOnly {
            return RecoveryDecision::LogOnly { generation };
        }
        if self.retries_used < self.max_retries {
            self.retries_used += 1;
            let retry_count = self.retries_used;
            match action {
                ProcessFailedAction::RecreateWindow => {
                    // Detach the dying generation immediately so duplicate callbacks on the
                    // same dead HWND cannot trip the breaker before the recreated window boots.
                    self.active_generation = None;
                    RecoveryDecision::RecreateWindow {
                        generation,
                        retry_count,
                    }
                }
                ProcessFailedAction::ReloadOrRecreate => RecoveryDecision::ReloadOrRecreate {
                    generation,
                    retry_count,
                },
                ProcessFailedAction::LogOnly => RecoveryDecision::LogOnly { generation },
            }
        } else {
            // Unhealthy cycle ends here: release to tray and reset retry counter so a subsequent
            // manual reopen from the tray starts a fresh cycle.
            self.active_generation = None;
            self.retries_used = 0;
            RecoveryDecision::TripCircuitBreaker { generation }
        }
    }
}

fn global_recovery_budget() -> &'static Mutex<RecoveryBudget> {
    static BUDGET: OnceLock<Mutex<RecoveryBudget>> = OnceLock::new();
    BUDGET.get_or_init(|| Mutex::new(RecoveryBudget::default()))
}

pub fn on_window_created(generation: u64) {
    global_recovery_budget()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .on_window_created(generation);
}

pub fn on_window_released() {
    global_recovery_budget()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .on_window_released();
}

pub fn on_first_frame_ready(generation: u64) {
    let _ = global_recovery_budget()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .on_first_frame_ready(generation);
}

#[cfg(windows)]
fn invalidate_generation(generation: u64) {
    global_recovery_budget()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .invalidate_generation(generation);
}

#[cfg(windows)]
fn handle_process_failed_event(
    app: &AppHandle,
    generation: u64,
    raw_kind: i32,
    raw_reason: Option<i32>,
) {
    if crate::is_quit_requested() {
        return;
    }
    let classification = classify_process_failed_kind(raw_kind);
    let reason_name = format_process_failed_reason(raw_reason);
    let decision = {
        let mut budget = global_recovery_budget()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        budget.on_process_failed(
            generation,
            classification.action,
            crate::is_quit_requested(),
        )
    };

    match decision {
        RecoveryDecision::Ignore => {}
        RecoveryDecision::LogOnly { generation } => {
            eprintln!(
                "Osmat WebView2 non-fatal ProcessFailed (gen={generation}, kind={} [{}], reason={reason_name})",
                classification.kind_name, classification.raw_kind
            );
        }
        RecoveryDecision::RecreateWindow {
            generation,
            retry_count,
        } => {
            eprintln!(
                "Osmat WebView2 ProcessFailed (gen={generation}, kind={} [{}], reason={reason_name}); recreating main window (retry {retry_count}/{DEFAULT_RECOVERY_MAX_RETRIES})",
                classification.kind_name, classification.raw_kind
            );
            let app_handle = app.clone();
            thread::spawn(move || {
                recover_by_recreate(&app_handle, generation);
            });
        }
        RecoveryDecision::ReloadOrRecreate {
            generation,
            retry_count,
        } => {
            eprintln!(
                "Osmat WebView2 ProcessFailed (gen={generation}, kind={} [{}], reason={reason_name}); reloading main webview (retry {retry_count}/{DEFAULT_RECOVERY_MAX_RETRIES})",
                classification.kind_name, classification.raw_kind
            );
            let app_handle = app.clone();
            thread::spawn(move || {
                recover_by_reload_or_recreate(&app_handle, generation);
            });
        }
        RecoveryDecision::TripCircuitBreaker { generation } => {
            let detail = format!(
                "WebView2 ProcessFailed circuit breaker tripped (gen={generation}, kind={} [{}], reason={reason_name})",
                classification.kind_name, classification.raw_kind
            );
            eprintln!("Osmat {detail}");
            let app_handle = app.clone();
            thread::spawn(move || {
                trip_circuit_breaker(&app_handle, generation, &detail);
            });
        }
    }
}

#[cfg(windows)]
fn recover_by_recreate(app: &AppHandle, generation: u64) {
    if crate::is_quit_requested() {
        return;
    }
    if !crate::force_release_dead_main_webview(app, generation) {
        return;
    }
    if !crate::is_quit_requested() {
        crate::tray_and_selftest::open_or_focus_main_window_with_feedback(app, true, None);
    }
}

#[cfg(windows)]
fn recover_by_reload_or_recreate(app: &AppHandle, generation: u64) {
    if crate::is_quit_requested() {
        return;
    }
    if crate::window_lifecycle::current_window_generation() != generation {
        return;
    }
    let reload_ok = app
        .get_webview_window("main")
        .is_some_and(|win| win.reload().is_ok());
    if reload_ok {
        return;
    }
    eprintln!(
        "Osmat WebView2 in-place reload failed for gen={generation}; falling back to window recreate"
    );
    invalidate_generation(generation);
    recover_by_recreate(app, generation);
}

#[cfg(windows)]
fn trip_circuit_breaker(app: &AppHandle, generation: u64, detail: &str) {
    if crate::is_quit_requested() {
        return;
    }
    crate::window_lifecycle::write_recovery_crash_log(detail);
    let _ = crate::force_release_dead_main_webview(app, generation);
    if !crate::is_quit_requested() {
        crate::tray_and_selftest::report_webview_crash_circuit_breaker(app, detail);
    }
}

/// Registers an `ICoreWebView2::add_ProcessFailed` COM event handler on Windows via
/// `win.with_webview(...)`. The COM callback runs on the Win32 UI thread and never performs
/// blocking teardown, disk writes, or window recreation synchronously.
#[cfg(windows)]
pub fn attach_process_failed_handler(app: &AppHandle, win: &WebviewWindow, generation: u64) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2ProcessFailedEventArgs2, COREWEBVIEW2_PROCESS_FAILED_KIND,
        COREWEBVIEW2_PROCESS_FAILED_REASON,
    };
    use webview2_com::ProcessFailedEventHandler;
    use windows::core::Interface;

    let app_handle = app.clone();
    if let Err(err) = win.with_webview(move |webview| {
        let controller = webview.controller();
        let core_webview = match unsafe { controller.CoreWebView2() } {
            Ok(wv) => wv,
            Err(err) => {
                eprintln!(
                    "Osmat WebView2 CoreWebView2() lookup failed for ProcessFailed hook (gen={generation}): {err}"
                );
                return;
            }
        };

        let callback_app = app_handle.clone();
        let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
            if crate::is_quit_requested() {
                return Ok(());
            }
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if let Err(err) = unsafe { args.ProcessFailedKind(&mut kind) } {
                eprintln!("Osmat WebView2 ProcessFailedKind() read failed (gen={generation}): {err}");
                return Ok(());
            }
            let reason = args
                .cast::<ICoreWebView2ProcessFailedEventArgs2>()
                .ok()
                .and_then(|args2| {
                    let mut raw_reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                    unsafe { args2.Reason(&mut raw_reason) }
                        .ok()
                        .map(|()| raw_reason.0)
                });
            handle_process_failed_event(&callback_app, generation, kind.0, reason);
            Ok(())
        }));

        let mut token: i64 = 0;
        if let Err(err) = unsafe { core_webview.add_ProcessFailed(&handler, &mut token) } {
            eprintln!(
                "Osmat WebView2 add_ProcessFailed registration failed (gen={generation}): {err}"
            );
        }
    }) {
        eprintln!(
            "Osmat WebView2 with_webview dispatch failed for ProcessFailed hook (gen={generation}): {err}"
        );
    }
}

#[cfg(not(windows))]
pub fn attach_process_failed_handler(_app: &AppHandle, _win: &WebviewWindow, _generation: u64) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_process_failed_kinds_into_expected_actions() {
        let browser = classify_process_failed_kind(KIND_BROWSER_PROCESS_EXITED);
        assert_eq!(browser.kind_name, "BrowserProcessExited");
        assert_eq!(browser.action, ProcessFailedAction::RecreateWindow);

        for (raw, name) in [
            (KIND_RENDER_PROCESS_EXITED, "RenderProcessExited"),
            (
                KIND_RENDER_PROCESS_UNRESPONSIVE,
                "RenderProcessUnresponsive",
            ),
        ] {
            let classified = classify_process_failed_kind(raw);
            assert_eq!(classified.kind_name, name);
            assert_eq!(classified.action, ProcessFailedAction::ReloadOrRecreate);
        }

        for raw in [
            KIND_FRAME_RENDER_PROCESS_EXITED,
            KIND_UTILITY_PROCESS_EXITED,
            KIND_SANDBOX_HELPER_PROCESS_EXITED,
            KIND_GPU_PROCESS_EXITED,
            KIND_PPAPI_PLUGIN_PROCESS_EXITED,
            KIND_PPAPI_BROKER_PROCESS_EXITED,
            KIND_UNKNOWN_PROCESS_EXITED,
            99,
        ] {
            let classified = classify_process_failed_kind(raw);
            assert_eq!(
                classified.action,
                ProcessFailedAction::LogOnly,
                "kind {raw} should be LogOnly"
            );
        }
    }

    #[test]
    fn formats_process_failed_reasons() {
        assert_eq!(
            format_process_failed_reason(Some(REASON_CRASHED)),
            "Crashed"
        );
        assert_eq!(
            format_process_failed_reason(Some(REASON_TERMINATED)),
            "Terminated"
        );
        assert_eq!(
            format_process_failed_reason(Some(REASON_OUT_OF_MEMORY)),
            "OutOfMemory"
        );
        assert_eq!(format_process_failed_reason(None), "Unknown");
        assert_eq!(format_process_failed_reason(Some(999)), "Unknown");
    }

    #[test]
    fn browser_crash_recovers_once_then_trips_circuit_breaker_on_second_consecutive_crash() {
        let mut budget = RecoveryBudget::default();
        budget.on_window_created(1);

        // First fatal browser crash consumes budget and requests recreate.
        assert_eq!(
            budget.on_process_failed(1, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::RecreateWindow {
                generation: 1,
                retry_count: 1,
            }
        );
        assert_eq!(budget.retries_used(), 1);
        assert_eq!(budget.active_generation(), None);

        // Duplicate callback for the same dying generation is ignored while recreating.
        assert_eq!(
            budget.on_process_failed(1, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::Ignore
        );

        // Recreated window (gen 2) crashes again before first frame -> trips circuit breaker.
        budget.on_window_created(2);
        assert_eq!(
            budget.on_process_failed(2, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::TripCircuitBreaker { generation: 2 }
        );
        assert_eq!(budget.active_generation(), None);
        assert_eq!(budget.retries_used(), 0);

        // Duplicate callback on gen 2 after tripping is ignored.
        assert_eq!(
            budget.on_process_failed(2, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::Ignore
        );

        // Manual reopen from tray (gen 3) starts a fresh recovery cycle.
        budget.on_window_created(3);
        assert_eq!(
            budget.on_process_failed(3, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::RecreateWindow {
                generation: 3,
                retry_count: 1,
            }
        );
    }

    #[test]
    fn renderer_crash_reloads_once_and_trips_on_second_crash_before_first_frame() {
        let mut budget = RecoveryBudget::default();
        budget.on_window_created(10);

        assert_eq!(
            budget.on_process_failed(10, ProcessFailedAction::ReloadOrRecreate, false),
            RecoveryDecision::ReloadOrRecreate {
                generation: 10,
                retry_count: 1,
            }
        );
        // Active generation stays 10 during in-place reload.
        assert_eq!(budget.active_generation(), Some(10));
        assert_eq!(budget.retries_used(), 1);

        // Second crash on gen 10 before osmat_first_frame_ready trips circuit breaker.
        assert_eq!(
            budget.on_process_failed(10, ProcessFailedAction::ReloadOrRecreate, false),
            RecoveryDecision::TripCircuitBreaker { generation: 10 }
        );
    }

    #[test]
    fn first_frame_ready_resets_budget_only_for_active_generation() {
        let mut budget = RecoveryBudget::default();
        budget.on_window_created(1);
        assert_eq!(
            budget.on_process_failed(1, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::RecreateWindow {
                generation: 1,
                retry_count: 1,
            }
        );

        budget.on_window_created(2);
        // Stale gen 1 first-frame callback must NOT reset budget.
        assert!(!budget.on_first_frame_ready(1));
        assert_eq!(budget.retries_used(), 1);

        // Healthy gen 2 first-frame callback resets budget.
        assert!(budget.on_first_frame_ready(2));
        assert_eq!(budget.retries_used(), 0);

        // Subsequent crash on gen 2 recovers again instead of tripping immediately.
        assert_eq!(
            budget.on_process_failed(2, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::RecreateWindow {
                generation: 2,
                retry_count: 1,
            }
        );
    }

    #[test]
    fn ignores_stale_generations_released_windows_and_quit_in_progress() {
        let mut budget = RecoveryBudget::default();
        budget.on_window_created(5);

        // Quit in progress ignores fatal crashes without consuming budget.
        assert_eq!(
            budget.on_process_failed(5, ProcessFailedAction::RecreateWindow, true),
            RecoveryDecision::Ignore
        );
        assert_eq!(budget.retries_used(), 0);
        assert_eq!(budget.active_generation(), Some(5));

        // Stale generation callback is ignored.
        assert_eq!(
            budget.on_process_failed(4, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::Ignore
        );
        assert_eq!(budget.retries_used(), 0);

        // Non-fatal subframe/utility failure logs only without consuming budget.
        assert_eq!(
            budget.on_process_failed(5, ProcessFailedAction::LogOnly, false),
            RecoveryDecision::LogOnly { generation: 5 }
        );
        assert_eq!(budget.retries_used(), 0);
        assert_eq!(budget.active_generation(), Some(5));

        // Normal release to tray invalidates active generation.
        budget.on_window_released();
        assert_eq!(
            budget.on_process_failed(5, ProcessFailedAction::RecreateWindow, false),
            RecoveryDecision::Ignore
        );
    }
}
