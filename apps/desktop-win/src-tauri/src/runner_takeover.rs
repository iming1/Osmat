// Author: Tanner
// Osmat — Legacy `agenthub-runner.exe` Cutover & Shutdown-Aware Release Wait (extracted from runner_runtime.rs)

use super::*;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum LegacyTakeoverPrepError {
    Precondition(&'static str, String),
    Lifecycle(StartupCommitOutcome),
}

/// Validates shutdown, legacy takeover preconditions, and `op_gen` right before terminating
/// legacy processes, then clears any stale `RUNNER_STOP_REQUESTED` flag from an earlier stop.
pub(super) fn prepare_legacy_takeover(
    live: &osmat_runner::LocalRunnerLiveProbe,
    op_gen: u64,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    lifecycle_gen: &AtomicU64,
) -> Result<Vec<osmat_runner::DetectedRunnerProcess>, LegacyTakeoverPrepError> {
    if shutting_down.load(Ordering::SeqCst) {
        return Err(LegacyTakeoverPrepError::Lifecycle(
            StartupCommitOutcome::ShuttingDown,
        ));
    }
    let legacy_procs = validate_legacy_takeover_preconditions(live)
        .map_err(|(code, msg)| LegacyTakeoverPrepError::Precondition(code, msg))?;
    if shutting_down.load(Ordering::SeqCst) {
        return Err(LegacyTakeoverPrepError::Lifecycle(
            StartupCommitOutcome::ShuttingDown,
        ));
    }
    if lifecycle_gen.load(Ordering::SeqCst) != op_gen {
        return Err(LegacyTakeoverPrepError::Lifecycle(
            StartupCommitOutcome::Superseded,
        ));
    }
    stop_requested.store(false, Ordering::SeqCst);
    if shutting_down.load(Ordering::SeqCst) {
        stop_requested.store(true, Ordering::SeqCst);
        return Err(LegacyTakeoverPrepError::Lifecycle(
            StartupCommitOutcome::ShuttingDown,
        ));
    }
    if lifecycle_gen.load(Ordering::SeqCst) != op_gen {
        return Err(LegacyTakeoverPrepError::Lifecycle(
            StartupCommitOutcome::Superseded,
        ));
    }
    Ok(legacy_procs)
}

/// Safely cuts over this machine from an external standalone `agenthub-runner.exe` to
/// Osmat-managed `osmat-runner.exe` using the unified `~/.Osmat/runner/` store.
pub fn takeover_legacy_runner(disable_legacy_autostart: bool) -> RunnerActionOutcome {
    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    WATCHDOG_RESET_GEN.fetch_add(1, Ordering::SeqCst);
    notify_runner_watchdog_wake();
    let _guard = runner_op_lock().lock().unwrap_or_else(|e| e.into_inner());
    let op_gen = RUNNER_LIFECYCLE_GEN.load(Ordering::SeqCst);
    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    if is_managed_runner_alive().is_some() {
        return RunnerActionOutcome {
            ok: true,
            status: get_osmat_runner_status(),
            message: "当前已由 Osmat 托管 osmat-runner，无需接管".to_string(),
            error: None,
        };
    }
    let exe_dir = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from));
    if discover_osmat_runner_binary(exe_dir.as_deref()).is_none() {
        return runner_err_refresh(
            "RUNNER_BINARY_NOT_FOUND",
            "未找到内置 osmat-runner 可执行文件，拒绝停止现有外部 Runner".to_string(),
        );
    }

    let port = configured_runner_port();
    let osmat_dir = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let live = probe_local_runner_live(port, &osmat_dir, &legacy_dir);
    let legacy_procs = match prepare_legacy_takeover(
        &live,
        op_gen,
        &APP_SHUTTING_DOWN,
        &RUNNER_STOP_REQUESTED,
        &RUNNER_LIFECYCLE_GEN,
    ) {
        Ok(procs) => procs,
        Err(LegacyTakeoverPrepError::Precondition(code, msg)) => {
            return runner_err_refresh(code, msg);
        }
        Err(LegacyTakeoverPrepError::Lifecycle(abort)) => {
            return outcome_for_startup_abort(abort).unwrap_or_else(|| {
                runner_err(
                    "RUNNER_STOP_REQUESTED",
                    "接管过程中已收到停止请求，已中止接管旧版 Runner".to_string(),
                    get_osmat_runner_status(),
                )
            });
        }
    };

    let terminated_pids: Vec<u32> = legacy_procs.iter().map(|p| p.pid).collect();
    for proc in &legacy_procs {
        if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
            return outcome;
        }
        if let Err(err) = terminate_verified_legacy_runner(proc.pid, Path::new(&proc.exe_path)) {
            set_last_error(Some(err.clone()));
            return runner_err(
                "LEGACY_STOP_FAILED",
                format!("停止旧版 agenthub-runner 失败: {err}"),
                get_osmat_runner_status(),
            );
        }
    }

    if !terminated_pids.is_empty() {
        match wait_for_legacy_runner_release(
            Duration::from_secs(4),
            Duration::from_millis(120),
            op_gen,
            &APP_SHUTTING_DOWN,
            &RUNNER_LIFECYCLE_GEN,
            || {
                let http = probe_runner_http_api(port, 150);
                let http_active =
                    http.reachable || http.starting || http.host_not_running || http.unauthorized;
                let pid_alive = list_running_runner_processes()
                    .iter()
                    .any(|p| terminated_pids.contains(&p.pid));
                http_active || pid_alive
            },
            thread::sleep,
        ) {
            LegacyTakeoverWaitOutcome::Released => {}
            LegacyTakeoverWaitOutcome::ShuttingDown => {
                return runner_err(
                    "APP_SHUTTING_DOWN",
                    "Osmat 正在退出，已中止接管旧版 Runner".to_string(),
                    get_osmat_runner_status(),
                );
            }
            LegacyTakeoverWaitOutcome::Superseded => {
                return runner_err(
                    "RUNNER_STOP_REQUESTED",
                    "接管过程中已收到停止请求，已中止接管旧版 Runner".to_string(),
                    get_osmat_runner_status(),
                );
            }
            LegacyTakeoverWaitOutcome::TimedOut => {
                return runner_err_refresh(
                    "LEGACY_STOP_FAILED",
                    "旧版 agenthub-runner 进程或本地端口在超时内未完全退出，已中止接管".to_string(),
                );
            }
        }
    }

    if let Some(outcome) = check_start_phase_guard(op_gen) {
        return outcome;
    }

    let mut outcome = start_osmat_runner_locked(None, false, true);
    if outcome.ok && outcome.status.managed_by_osmat && disable_legacy_autostart {
        let startup_dir = default_windows_startup_dir();
        let backup_dir = osmat_dir.join("legacy-startup-backup");
        if let Err(err) =
            disable_legacy_startup_after_start(true, true, startup_dir.as_deref(), &backup_dir)
        {
            return runner_err_refresh(
                "LEGACY_STARTUP_BACKUP_FAILED",
                format!("osmat-runner 已启动，但禁用旧版自启动项失败: {err}"),
            );
        }
        outcome.status = get_osmat_runner_status();
    }
    outcome
}
