use super::*;
use std::sync::Arc;
use std::thread;

#[test]
fn window_destroy_gate_wakes_on_async_signal_and_handles_immediate_signal() {
    let gate = Arc::new(WindowDestroyGate::new());

    // Async signal before timeout.
    let token1 = gate.begin();
    let signal_gate = Arc::clone(&gate);
    let t = thread::spawn(move || {
        thread::sleep(Duration::from_millis(20));
        assert!(signal_gate.notify_destroyed());
    });
    let started = Instant::now();
    assert!(gate.wait_for(token1, Duration::from_millis(500)));
    assert!(started.elapsed() < Duration::from_millis(400));
    t.join().expect("signal thread");

    // Synchronous signal arriving before wait_for starts.
    let token2 = gate.begin();
    assert!(gate.notify_destroyed());
    assert!(gate.wait_for(token2, Duration::from_millis(500)));
    assert!(!gate.notify_destroyed());
}

#[test]
fn window_destroy_gate_times_out_and_clears_state_cleanly() {
    let gate = WindowDestroyGate::new();
    let token = gate.begin();
    let started = Instant::now();
    assert!(!gate.wait_for(token, Duration::from_millis(40)));
    assert!(started.elapsed() >= Duration::from_millis(30));
    assert!(!gate.notify_destroyed());

    // Cancel path clears active token immediately without waiting.
    let token2 = gate.begin();
    gate.cancel(token2);
    assert!(!gate.wait_for(token2, Duration::from_millis(200)));
    assert!(!gate.notify_destroyed());
}

#[test]
fn single_instance_ack_parses_host_pid_legacy_and_rejects_malformed() {
    let formatted = format_single_instance_ack(4242);
    assert_eq!(formatted, "OSMAT_ACK 4242\n");
    assert_eq!(
        parse_single_instance_ack(&formatted),
        Some(SingleInstanceAck {
            host_pid: Some(4242)
        })
    );
    assert_eq!(
        parse_single_instance_ack("OSMAT_ACK 9001\r\n"),
        Some(SingleInstanceAck {
            host_pid: Some(9001)
        })
    );
    // Backward-compatible legacy ACK without PID.
    assert_eq!(
        parse_single_instance_ack("OSMAT_ACK\n"),
        Some(SingleInstanceAck { host_pid: None })
    );
    assert_eq!(
        parse_single_instance_ack("OSMAT_ACK\r\n"),
        Some(SingleInstanceAck { host_pid: None })
    );

    // Malformed and foreign responses must be rejected.
    for invalid in [
        "",
        "HTTP/1.1 400 Bad Request\r\n",
        "OSMAT_ACK123\n",
        "OSMAT_ACK 0\n",
        "OSMAT_ACK -1\n",
        "OSMAT_ACK abc\n",
        "OSMAT_ACK 123 456\n",
        "OSMAT_ACK 4294967295\n",
        "OSMAT_ACK 999999999999\n",
    ] {
        assert_eq!(
            parse_single_instance_ack(invalid),
            None,
            "should reject {invalid:?}"
        );
    }
}

#[test]
fn reveal_state_machine_blocks_late_callbacks_and_webview_reloads() {
    let mut machine = WindowRevealMachine::new();
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.claim_initial_reveal(None), None);

    // Fallback claims initial reveal after 1200ms; late first-frame callback is ignored.
    let gen1 = machine.begin_window_create(true);
    assert_eq!(
        machine.claim_initial_reveal(Some(gen1)),
        Some(InitialRevealClaim {
            generation: gen1,
            activate_focus: true,
            pending_eval_script: None,
        })
    );
    assert_eq!(
        machine.state(),
        WindowRevealState::Revealed { generation: gen1 }
    );
    assert_eq!(machine.claim_initial_reveal(Some(gen1)), None);
    assert_eq!(machine.claim_initial_reveal(None), None);

    // WebView reload after initial first-frame reveal is also ignored.
    let gen2 = machine.begin_window_create(false);
    assert!(gen2 > gen1);
    assert_eq!(
        machine.claim_initial_reveal(Some(gen2)),
        Some(InitialRevealClaim {
            generation: gen2,
            activate_focus: false,
            pending_eval_script: None,
        })
    );
    assert_eq!(machine.claim_initial_reveal(Some(gen2)), None);
    assert_eq!(machine.claim_initial_reveal(None), None);

    assert_eq!(FALLBACK_UNCLOAK_TIMEOUT_MS, 1200);
    const { assert!(FALLBACK_UNCLOAK_TIMEOUT_MS < 1500) };
}

#[test]
fn reveal_state_machine_rejects_stale_cross_generation_callbacks() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    let release_gen = machine.on_release_window();
    assert!(release_gen > gen1);
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.claim_initial_reveal(Some(gen1)), None);

    let gen2 = machine.begin_window_create(false);
    assert!(gen2 > release_gen);
    // Stale gen1 callback must not reveal or mutate gen2's Cloaked state.
    assert_eq!(machine.claim_initial_reveal(Some(gen1)), None);
    assert_eq!(
        machine.state(),
        WindowRevealState::Cloaked {
            generation: gen2,
            pending_activate_focus: false,
        }
    );
    assert_eq!(
        machine.claim_initial_reveal(Some(gen2)),
        Some(InitialRevealClaim {
            generation: gen2,
            activate_focus: false,
            pending_eval_script: None,
        })
    );
}

#[test]
fn reveal_state_machine_merges_cloaked_wakes_and_forwards_post_claim_wakes() {
    let mut machine = WindowRevealMachine::new();
    let gen = machine.begin_window_create(false);

    // Background open followed by foreground tray wake while cloaked merges focus.
    assert_eq!(
        machine.on_open_or_focus_existing(true, None),
        ExistingWindowAction::MergedIntoPendingReveal
    );
    assert_eq!(
        machine.on_open_or_focus_existing(false, None),
        ExistingWindowAction::MergedIntoPendingReveal
    );
    assert_eq!(
        machine.claim_initial_reveal(Some(gen)),
        Some(InitialRevealClaim {
            generation: gen,
            activate_focus: true,
            pending_eval_script: None,
        })
    );

    // Concurrent tray wake arriving immediately after claim transitions synchronously to Revealed.
    assert_eq!(
        machine.on_open_or_focus_existing(true, None),
        ExistingWindowAction::RevealNow {
            generation: gen,
            activate_focus: true,
        }
    );
    assert_eq!(
        machine.on_open_or_focus_existing(false, None),
        ExistingWindowAction::RevealNow {
            generation: gen,
            activate_focus: false,
        }
    );

    // Release resets state to Closed and invalidates the old generation.
    let next_gen = machine.on_release_window();
    assert!(next_gen > gen);
    assert_eq!(machine.current_generation(), next_gen);
    assert_eq!(machine.state(), WindowRevealState::Closed);
}

#[test]
fn ui_thread_guard_distinguishes_registered_thread_from_worker_threads() {
    register_ui_thread();
    assert!(is_ui_thread());
    let worker_saw_ui = thread::spawn(is_ui_thread).join().expect("worker thread");
    assert!(!worker_saw_ui);
}

#[test]
fn exit_requested_prevents_exit_until_quit_cleanup_done_and_allows_after() {
    let quit_requested = AtomicBool::new(false);
    let cleanup_started = AtomicBool::new(false);
    let cleanup_done = AtomicBool::new(false);

    // Close-to-tray window destroy without app quit must prevent exit.
    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::PreventExit
    );
    assert!(!cleanup_started.load(Ordering::SeqCst));

    // Background quit teardown in flight (e.g. win.destroy() inside release_main_webview)
    // must prevent premature exit until QUIT_CLEANUP_DONE becomes true.
    quit_requested.store(true, Ordering::SeqCst);
    cleanup_started.store(true, Ordering::SeqCst);
    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::PreventExit
    );

    // Once background teardown completes and sets QUIT_CLEANUP_DONE, exit is allowed.
    cleanup_done.store(true, Ordering::SeqCst);
    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::AllowExit
    );
}

#[test]
fn exit_requested_runs_synchronous_cleanup_when_quit_requested_without_worker() {
    let quit_requested = AtomicBool::new(true);
    let cleanup_started = AtomicBool::new(false);
    let cleanup_done = AtomicBool::new(false);

    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::RunCleanupAndAllowExit
    );
    assert!(cleanup_started.load(Ordering::SeqCst));

    // A second ExitRequested while synchronous cleanup has not finished still blocks exit.
    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::PreventExit
    );
}

#[test]
fn release_scheduling_deduplicates_per_generation_and_skips_closed() {
    let mut machine = WindowRevealMachine::new();
    assert_eq!(machine.try_schedule_release(), None);

    let gen1 = machine.begin_window_create(true);
    assert_eq!(machine.try_schedule_release(), Some(gen1));
    assert_eq!(machine.try_schedule_release(), None);
    assert!(machine.claim_initial_reveal(Some(gen1)).is_some());
    assert_eq!(machine.try_schedule_release(), None);

    let gen2 = machine.begin_window_create(false);
    assert!(gen2 > gen1);
    assert!(machine.claim_initial_reveal(Some(gen2)).is_some());
    assert_eq!(machine.try_schedule_release(), Some(gen2));
    assert_eq!(machine.try_schedule_release(), None);
}

#[test]
fn begin_release_window_rejects_stale_generation_after_reopen() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    assert_eq!(machine.try_schedule_release(), Some(gen1));

    let closed_gen = machine
        .begin_release_window(Some(gen1))
        .expect("release gen1");
    assert!(closed_gen > gen1);
    assert_eq!(machine.state(), WindowRevealState::Closed);

    let gen2 = machine.begin_window_create(true);
    assert!(gen2 > closed_gen);
    assert_eq!(machine.begin_release_window(Some(gen1)), None);
    assert_eq!(
        machine.state(),
        WindowRevealState::Cloaked {
            generation: gen2,
            pending_activate_focus: true,
        }
    );

    assert_eq!(machine.try_schedule_release(), Some(gen2));
    let closed_gen2 = machine
        .begin_release_window(Some(gen2))
        .expect("release gen2");
    assert!(closed_gen2 > gen2);
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.begin_release_window(Some(gen2)), None);
}

#[test]
fn begin_release_window_none_allows_unconditional_quit_teardown() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    assert_eq!(machine.try_schedule_release(), Some(gen1));

    let quit_gen = machine
        .begin_release_window(None)
        .expect("unconditional quit");
    assert!(quit_gen > gen1);
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.begin_release_window(Some(gen1)), None);

    let quit_gen2 = machine.begin_release_window(None).expect("idempotent quit");
    assert!(quit_gen2 > quit_gen);
    assert_eq!(machine.state(), WindowRevealState::Closed);
}

#[test]
fn restore_alive_after_release_failure_reopens_retry_path_after_timeout() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    assert_eq!(machine.try_schedule_release(), Some(gen1));

    machine.restore_alive_after_release_failure();
    assert_eq!(
        machine.state(),
        WindowRevealState::Cloaked {
            generation: gen1,
            pending_activate_focus: true,
        }
    );

    let failed_gen = machine
        .begin_release_window(Some(gen1))
        .expect("begin release");
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.try_schedule_release(), None);

    machine.restore_alive_after_release_failure();
    assert_eq!(
        machine.state(),
        WindowRevealState::Revealed {
            generation: failed_gen,
        }
    );
    assert_eq!(machine.try_schedule_release(), Some(failed_gen));
    assert_eq!(machine.try_schedule_release(), None);
    let retry_closed_gen = machine
        .begin_release_window(Some(failed_gen))
        .expect("retry release");
    assert!(retry_closed_gen > failed_gen);
    assert_eq!(machine.state(), WindowRevealState::Closed);
}

#[test]
fn reopen_cancels_pending_release_in_revealed_state_and_allows_reschedule() {
    let mut machine = WindowRevealMachine::new();
    let gen = machine.begin_window_create(true);
    assert!(machine.claim_initial_reveal(Some(gen)).is_some());
    assert_eq!(machine.try_schedule_release(), Some(gen));

    assert_eq!(
        machine.on_open_or_focus_existing(true, None),
        ExistingWindowAction::RevealNow {
            generation: gen,
            activate_focus: true,
        }
    );
    assert_eq!(machine.begin_release_window(Some(gen)), None);
    assert_eq!(
        machine.state(),
        WindowRevealState::Revealed { generation: gen }
    );

    assert_eq!(machine.try_schedule_release(), Some(gen));
    let closed_gen = machine
        .begin_release_window(Some(gen))
        .expect("release after reschedule");
    assert!(closed_gen > gen);
    assert_eq!(machine.state(), WindowRevealState::Closed);
}

#[test]
fn reopen_cancels_pending_release_in_cloaked_state_and_allows_reschedule() {
    let mut machine = WindowRevealMachine::new();
    let gen = machine.begin_window_create(false);
    assert_eq!(machine.try_schedule_release(), Some(gen));

    assert_eq!(
        machine.on_open_or_focus_existing(true, None),
        ExistingWindowAction::MergedIntoPendingReveal
    );
    assert_eq!(machine.begin_release_window(Some(gen)), None);
    assert_eq!(
        machine.state(),
        WindowRevealState::Cloaked {
            generation: gen,
            pending_activate_focus: true,
        }
    );

    assert_eq!(machine.try_schedule_release(), Some(gen));
    let closed_gen = machine
        .begin_release_window(Some(gen))
        .expect("release after reschedule");
    assert!(closed_gen > gen);
    assert_eq!(machine.state(), WindowRevealState::Closed);
}

#[test]
fn can_eval_live_toast_requires_revealed_without_pending_release() {
    let mut machine = WindowRevealMachine::new();
    // Closed initial state cannot eval live toast scripts.
    assert!(!machine.can_eval_live_toast());

    // Newly created Cloaked window must rely on mount-time pending target pickup.
    let gen1 = machine.begin_window_create(true);
    assert!(!machine.can_eval_live_toast());

    // Once revealed with no pending release, live toast eval is allowed.
    assert!(machine.claim_initial_reveal(Some(gen1)).is_some());
    assert!(machine.can_eval_live_toast());

    // Scheduling close-to-tray immediately blocks live toast eval before lock acquisition.
    assert_eq!(machine.try_schedule_release(), Some(gen1));
    assert!(!machine.can_eval_live_toast());

    // Entering release teardown transitions to Closed and stays ineligible during flush/destroy.
    assert!(machine.begin_release_window(Some(gen1)).is_some());
    assert!(!machine.can_eval_live_toast());

    // Recreating the window starts Cloaked (ineligible) until first-frame reveal completes.
    let gen2 = machine.begin_window_create(true);
    assert!(gen2 > gen1);
    assert!(!machine.can_eval_live_toast());
    assert!(machine.claim_initial_reveal(Some(gen2)).is_some());
    assert!(machine.can_eval_live_toast());
}

#[test]
fn can_eval_live_toast_recovers_after_release_failure_and_blocks_cloaked_schedule() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(false);
    assert_eq!(machine.try_schedule_release(), Some(gen1));
    // Claiming reveal while a release is already pending for gen1 must stay ineligible.
    assert!(machine.claim_initial_reveal(Some(gen1)).is_some());
    assert!(!machine.can_eval_live_toast());

    let failed_gen = machine
        .begin_release_window(Some(gen1))
        .expect("begin release");
    assert!(!machine.can_eval_live_toast());

    // If win.destroy() fails/times out and the window stays alive, live eval recovers.
    machine.restore_alive_after_release_failure();
    assert!(machine.can_eval_live_toast());

    assert_eq!(machine.try_schedule_release(), Some(failed_gen));
    assert!(!machine.can_eval_live_toast());
}

#[test]
fn reopen_canceling_pending_release_restores_live_toast_eval_eligibility() {
    // 1) Revealed with pending close-to-tray release: toast click cancels release and restores live eval.
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    assert!(machine.claim_initial_reveal(Some(gen1)).is_some());
    assert_eq!(machine.try_schedule_release(), Some(gen1));
    assert!(!machine.can_eval_live_toast());

    assert_eq!(
        machine.on_open_or_focus_existing(true, None),
        ExistingWindowAction::RevealNow {
            generation: gen1,
            activate_focus: true,
        }
    );
    assert!(machine.can_eval_live_toast());
    assert_eq!(machine.begin_release_window(Some(gen1)), None);

    // 2) Closed fallback arm (existing window handle still present) transitions to Revealed and allows live eval.
    let mut closed_machine = WindowRevealMachine::new();
    assert!(!closed_machine.can_eval_live_toast());
    assert_eq!(
        closed_machine.on_open_or_focus_existing(true, None),
        ExistingWindowAction::RevealNow {
            generation: 0,
            activate_focus: true,
        }
    );
    assert_eq!(
        closed_machine.state(),
        WindowRevealState::Revealed { generation: 0 }
    );
    assert!(closed_machine.can_eval_live_toast());

    // 3) Cloaked window stays MergedIntoPendingReveal and ineligible for live eval even after canceling release.
    let mut cloaked_machine = WindowRevealMachine::new();
    let gen2 = cloaked_machine.begin_window_create(false);
    assert_eq!(cloaked_machine.try_schedule_release(), Some(gen2));
    assert_eq!(
        cloaked_machine.on_open_or_focus_existing(true, None),
        ExistingWindowAction::MergedIntoPendingReveal
    );
    assert_eq!(cloaked_machine.begin_release_window(Some(gen2)), None);
    assert!(!cloaked_machine.can_eval_live_toast());
}

#[test]
fn per_attempt_retry_recovers_from_single_transient_error() {
    let mut attempts = 0usize;
    let mut sleeps = Vec::new();

    let result = try_build_window_with_retry(
        || {
            attempts += 1;
            if attempts == 1 {
                Err("transient webview2 lock")
            } else {
                Ok("window-handle")
            }
        },
        |delay| sleeps.push(delay),
        WEBVIEW_CREATE_RETRY_DELAY,
    );

    assert_eq!(result, Ok("window-handle"));
    assert_eq!(attempts, 2);
    assert_eq!(sleeps, vec![Duration::from_millis(120)]);
}

#[test]
fn double_failure_in_one_open_does_not_block_later_open_from_retrying() {
    let mut first_open_attempts = 0usize;
    let mut first_open_sleeps = Vec::new();
    let first_open: Result<&str, &str> = try_build_window_with_retry(
        || {
            first_open_attempts += 1;
            Err("webview2 busy during sleep resume")
        },
        |delay| first_open_sleeps.push(delay),
        WEBVIEW_CREATE_RETRY_DELAY,
    );
    assert_eq!(first_open, Err("webview2 busy during sleep resume"));
    assert_eq!(first_open_attempts, 2);
    assert_eq!(first_open_sleeps, vec![WEBVIEW_CREATE_RETRY_DELAY]);

    // A later tray click gets a fresh retry budget and recovers on its retry.
    let mut second_open_attempts = 0usize;
    let mut second_open_sleeps = Vec::new();
    let second_open = try_build_window_with_retry(
        || {
            second_open_attempts += 1;
            if second_open_attempts == 1 {
                Err("still settling")
            } else {
                Ok("recovered-window")
            }
        },
        |delay| second_open_sleeps.push(delay),
        WEBVIEW_CREATE_RETRY_DELAY,
    );
    assert_eq!(second_open, Ok("recovered-window"));
    assert_eq!(second_open_attempts, 2);
    assert_eq!(second_open_sleeps, vec![WEBVIEW_CREATE_RETRY_DELAY]);
}

#[test]
fn alert_cooldown_suppresses_rapid_duplicate_notifications_and_resets_on_recovery() {
    let mut cooldown = AlertCooldown::new(WINDOW_ERROR_NOTIFY_COOLDOWN);
    let t0 = Instant::now();

    assert!(cooldown.should_notify_at(t0));
    assert!(!cooldown.should_notify_at(t0 + Duration::from_secs(1)));
    assert!(!cooldown.should_notify_at(t0 + Duration::from_secs(14)));
    assert!(cooldown.should_notify_at(t0 + WINDOW_ERROR_NOTIFY_COOLDOWN));
    assert!(!cooldown.should_notify_at(t0 + WINDOW_ERROR_NOTIFY_COOLDOWN + Duration::from_secs(2)));

    // After a successful window open resets cooldown, a subsequent failure alerts immediately.
    cooldown.reset();
    assert!(cooldown.should_notify_at(t0 + WINDOW_ERROR_NOTIFY_COOLDOWN + Duration::from_secs(3)));
}

#[test]
fn stale_failure_arriving_after_newer_success_is_ignored() {
    let mut feedback = WindowOpenFeedbackState::new(WINDOW_ERROR_NOTIFY_COOLDOWN);
    let t0 = Instant::now();

    // Attempt 1 fails under window_create_lock, but attempt 2 succeeds and reports feedback first.
    assert_eq!(
        feedback.record_outcome(2, true, t0),
        WindowOpenFeedbackAction::RestoreDefaultTooltip
    );

    // Attempt 1's delayed failure must not overwrite tooltip or emit an error toast.
    assert_eq!(
        feedback.record_outcome(1, false, t0 + Duration::from_millis(50)),
        WindowOpenFeedbackAction::IgnoreStale
    );

    // A genuine later failure (attempt 3) still alerts immediately because attempt 1 did not pollute cooldown.
    assert_eq!(
        feedback.record_outcome(3, false, t0 + Duration::from_secs(1)),
        WindowOpenFeedbackAction::ShowError { notify: true }
    );
}

#[test]
fn stale_success_arriving_after_newer_failure_does_not_hide_error_or_reset_cooldown() {
    let mut feedback = WindowOpenFeedbackState::new(WINDOW_ERROR_NOTIFY_COOLDOWN);
    let t0 = Instant::now();

    // Attempt 2 fails and reports feedback first.
    assert_eq!(
        feedback.record_outcome(2, false, t0),
        WindowOpenFeedbackAction::ShowError { notify: true }
    );

    // Attempt 1's delayed success must not restore default tooltip or reset cooldown.
    assert_eq!(
        feedback.record_outcome(1, true, t0 + Duration::from_millis(50)),
        WindowOpenFeedbackAction::IgnoreStale
    );

    // Attempt 3 failing within the cooldown window stays rate-limited.
    assert_eq!(
        feedback.record_outcome(3, false, t0 + Duration::from_secs(2)),
        WindowOpenFeedbackAction::ShowError { notify: false }
    );
}

#[test]
fn coordinator_serializes_in_flight_error_notification_before_newer_success_tooltip() {
    use std::sync::{mpsc, Arc};
    use std::thread;

    let coordinator = Arc::new(WindowOpenFeedbackCoordinator::new(
        WINDOW_ERROR_NOTIFY_COOLDOWN,
    ));
    let events = Arc::new(Mutex::new(Vec::<String>::new()));
    let (entered_notify_tx, entered_notify_rx) = mpsc::channel();
    let (release_notify_tx, release_notify_rx) = mpsc::channel();
    let t0 = Instant::now();

    // Thread A (attempt 1, failed) enters feedback commit, updates error tooltip,
    // and pauses right before/during actual toast dispatch.
    let coord_a = Arc::clone(&coordinator);
    let events_a = Arc::clone(&events);
    let handle_a = thread::spawn(move || {
        coord_a.commit_outcome(
            1,
            Err("err-1"),
            t0,
            || false,
            |tooltip| {
                events_a
                    .lock()
                    .unwrap()
                    .push(format!("tooltip:{tooltip:?}"));
            },
            |err| {
                entered_notify_tx.send(()).unwrap();
                release_notify_rx.recv().unwrap();
                events_a.lock().unwrap().push(format!("notify:{err}"));
            },
        );
    });

    entered_notify_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("attempt 1 should reach notification dispatch");

    // Thread B (attempt 2, succeeded) arrives while attempt 1 is paused before dispatch.
    let coord_b = Arc::clone(&coordinator);
    let events_b = Arc::clone(&events);
    let (b_started_tx, b_started_rx) = mpsc::channel();
    let handle_b = thread::spawn(move || {
        b_started_tx.send(()).unwrap();
        coord_b.commit_outcome(
            2,
            Ok::<(), &str>(()),
            t0 + Duration::from_millis(50),
            || false,
            |tooltip| {
                events_b
                    .lock()
                    .unwrap()
                    .push(format!("tooltip:{tooltip:?}"));
            },
            |err| {
                events_b.lock().unwrap().push(format!("notify:{err}"));
            },
        );
    });

    b_started_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("attempt 2 should start");
    // Give thread B a chance to contend on the coordinator lock; it must not restore the
    // default tooltip ahead of attempt 1's in-flight notification.
    thread::sleep(Duration::from_millis(30));
    assert_eq!(
        *events.lock().unwrap(),
        vec!["tooltip:Error".to_string()],
        "newer success must wait for in-flight error notification rather than restoring tooltip first"
    );

    release_notify_tx.send(()).unwrap();
    handle_a.join().unwrap();
    handle_b.join().unwrap();

    assert_eq!(
        *events.lock().unwrap(),
        vec![
            "tooltip:Error".to_string(),
            "notify:err-1".to_string(),
            "tooltip:Default".to_string(),
        ]
    );
}

#[test]
fn coordinator_drops_delayed_failure_notification_when_newer_success_commits_first() {
    use std::cell::RefCell;

    let coordinator = WindowOpenFeedbackCoordinator::new(WINDOW_ERROR_NOTIFY_COOLDOWN);
    let events = RefCell::new(Vec::<String>::new());
    let t0 = Instant::now();

    // Attempt 2 succeeds and commits feedback first.
    coordinator.commit_outcome(
        2,
        Ok::<(), &str>(()),
        t0,
        || false,
        |tooltip| events.borrow_mut().push(format!("tooltip:{tooltip:?}")),
        |err| events.borrow_mut().push(format!("notify:{err}")),
    );

    // Attempt 1's delayed failure arrives later and must emit neither tooltip nor toast.
    coordinator.commit_outcome(
        1,
        Err("stale-err-1"),
        t0 + Duration::from_millis(50),
        || false,
        |tooltip| events.borrow_mut().push(format!("tooltip:{tooltip:?}")),
        |err| events.borrow_mut().push(format!("notify:{err}")),
    );

    assert_eq!(*events.borrow(), vec!["tooltip:Default".to_string()]);
}

#[test]
fn coordinator_skips_feedback_when_quit_requested() {
    use std::cell::RefCell;

    let coordinator = WindowOpenFeedbackCoordinator::new(WINDOW_ERROR_NOTIFY_COOLDOWN);
    let events = RefCell::new(Vec::<String>::new());
    let t0 = Instant::now();

    coordinator.commit_outcome(
        1,
        Err("err-during-quit"),
        t0,
        || true,
        |tooltip| events.borrow_mut().push(format!("tooltip:{tooltip:?}")),
        |err| events.borrow_mut().push(format!("notify:{err}")),
    );

    assert!(events.borrow().is_empty());
}
