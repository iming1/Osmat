// Author: Tanner
// Osmat — Unit tests for window reveal planning, deferred maximize, and user-adjusted persistence

use super::*;
use crate::window_reveal_state::PENDING_MAXIMIZE_TEST_LOCK;

fn reveal_test_bounds(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale_factor: f64,
) -> MonitorWorkArea {
    MonitorWorkArea {
        x,
        y,
        width,
        height,
        scale_factor,
    }
}

#[test]
fn pending_restore_maximized_consumes_once() {
    let _lock = PENDING_MAXIMIZE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    set_pending_restore_maximized(true);
    assert_eq!(
        pending_restore_maximized_state(),
        PendingMaximizeState::HiddenPendingReveal
    );
    assert!(is_pending_restore_maximized());
    assert!(take_pending_restore_maximized());
    assert_eq!(
        pending_restore_maximized_state(),
        PendingMaximizeState::None
    );
    assert!(!is_pending_restore_maximized());
    assert!(!take_pending_restore_maximized());

    set_pending_restore_maximized(false);
    assert!(!is_pending_restore_maximized());
    assert!(!take_pending_restore_maximized());
}

#[test]
fn reveal_plan_covers_all_maximized_and_focus_pairs() {
    assert_eq!(
        plan_window_reveal(false, false),
        RevealPlan {
            maximize: false,
            show: false,
            uncloak: true,
            focus: false,
        }
    );
    assert_eq!(
        plan_window_reveal(false, true),
        RevealPlan {
            maximize: false,
            show: true,
            uncloak: true,
            focus: true,
        }
    );
    assert_eq!(
        plan_window_reveal(true, false),
        RevealPlan {
            maximize: false,
            show: false,
            uncloak: true,
            focus: false,
        }
    );
    assert_eq!(
        plan_window_reveal(true, true),
        RevealPlan {
            maximize: true,
            show: true,
            uncloak: true,
            focus: true,
        }
    );
}

#[test]
fn pending_restore_maximized_guards_events_until_ui_thread_maximize_finishes() {
    let _lock = PENDING_MAXIMIZE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut tracker = PlacementTracker::default();
    let saved = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 120,
        y: 80,
        width: 1400,
        height: 900,
        maximized: true,
        scale_factor: 1.0,
    };
    tracker.seed(saved.clone());
    set_pending_restore_maximized(true);

    // An unfocused reveal skips maximize/show and moves pending maximize to deferred state.
    let unfocused_plan = plan_window_reveal(is_pending_restore_maximized(), false);
    assert!(!unfocused_plan.maximize && !unfocused_plan.show && unfocused_plan.uncloak);
    assert!(mark_pending_restore_maximized_deferred());
    assert_eq!(
        pending_restore_maximized_state(),
        PendingMaximizeState::DeferredAfterUnfocusedReveal
    );
    assert!(is_pending_restore_maximized());

    // Without user interaction, a later focused reveal still plans maximize.
    let plan = plan_window_reveal(is_pending_restore_maximized(), true);
    assert!(plan.maximize);
    assert!(is_pending_restore_maximized());

    // Intermediate non-maximized Moved/Resized emitted before or during unminimize/maximize are skipped.
    assert!(should_skip_window_event_update(
        false,
        is_pending_restore_maximized(),
        false
    ));
    if !should_skip_window_event_update(false, is_pending_restore_maximized(), false) {
        let _ = tracker.update(reveal_test_bounds(120, 80, 1280, 820, 1.0), false, false);
    }
    assert_eq!(tracker.current, Some(saved.clone()));

    // Maximized event emitted once live_win.maximize() completes is accepted and keeps maximized=true.
    assert!(!should_skip_window_event_update(
        false,
        is_pending_restore_maximized(),
        true
    ));
    let after_max = tracker
        .update(reveal_test_bounds(0, 0, 1920, 1040, 1.0), true, false)
        .expect("maximized update");
    assert!(after_max.maximized);

    // Clearing via take_pending_restore_maximized() after maximize finishes re-enables normal tracking.
    assert!(take_pending_restore_maximized());
    assert!(!is_pending_restore_maximized());
    assert!(!should_skip_window_event_update(
        false,
        is_pending_restore_maximized(),
        false
    ));
}

#[test]
fn unfocused_reveal_then_user_focus_and_resize_persists_adjusted_placement() {
    let _lock = PENDING_MAXIMIZE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let dir = std::env::temp_dir().join(format!(
        "osmat-window-state-reveal-focus-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    let path = dir.join(WINDOW_STATE_FILENAME);

    let saved = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 120,
        y: 80,
        width: 1400,
        height: 900,
        maximized: true,
        scale_factor: 1.0,
    };
    save_window_placement_atomic(&path, &saved).expect("seed saved maximized placement");

    let mut tracker = PlacementTracker::default();
    tracker.seed(saved.clone());
    set_pending_restore_maximized(true);

    // Hidden-phase temporary bounds and stray user-interaction checks must not clear HiddenPendingReveal.
    assert!(!consume_deferred_restore_maximized_on_user_interaction());
    assert_eq!(
        handle_tracked_window_event(
            &mut tracker,
            reveal_test_bounds(0, 0, 1280, 820, 1.0),
            false,
            false,
            false,
            true,
        ),
        None
    );
    assert_eq!(
        pending_restore_maximized_state(),
        PendingMaximizeState::HiddenPendingReveal
    );
    assert_eq!(tracker.current, Some(saved.clone()));

    // Unfocused reveal completes and transitions into DeferredAfterUnfocusedReveal.
    let plan = plan_window_reveal(is_pending_restore_maximized(), false);
    assert!(!plan.maximize && !plan.show && plan.uncloak && !plan.focus);
    assert!(mark_pending_restore_maximized_deferred());

    // Identical-bounds resize or OS DPI change without user interaction keeps deferred maximize intact.
    assert_eq!(
        handle_tracked_window_event(
            &mut tracker,
            reveal_test_bounds(120, 80, 1400, 900, 1.0),
            false,
            false,
            false,
            true,
        ),
        None
    );
    assert_eq!(
        handle_tracked_window_event(
            &mut tracker,
            reveal_test_bounds(120, 80, 1750, 1125, 1.25),
            false,
            false,
            false,
            false,
        ),
        None
    );
    assert_eq!(
        pending_restore_maximized_state(),
        PendingMaximizeState::DeferredAfterUnfocusedReveal
    );

    // User clicks the visible window (`WindowEvent::Focused(true)`), consuming deferred maximize.
    assert!(consume_deferred_restore_maximized_on_user_interaction());
    assert_eq!(
        pending_restore_maximized_state(),
        PendingMaximizeState::None
    );

    // User moves and resizes the window, then closes it; adjusted normal bounds must persist.
    let adjusted = handle_tracked_window_event(
        &mut tracker,
        reveal_test_bounds(260, 140, 1160, 760, 1.0),
        false,
        false,
        false,
        true,
    )
    .expect("user move/resize must record after focus consumes deferred maximize");
    assert!(!adjusted.maximized);

    let to_persist = resolve_placement_for_persist(
        &mut tracker,
        Some(reveal_test_bounds(260, 140, 1160, 760, 1.0)),
        false,
        false,
        false,
    )
    .expect("persist adjusted placement");
    save_window_placement_atomic(&path, &to_persist).expect("save adjusted placement");
    let loaded = load_window_placement_from_path(&path).expect("reload adjusted placement");
    assert_eq!(
        loaded,
        WindowPlacement {
            version: WINDOW_STATE_VERSION,
            x: 260,
            y: 140,
            width: 1160,
            height: 760,
            maximized: false,
            scale_factor: 1.0,
        }
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn unfocused_reveal_then_direct_resize_without_focus_consumes_deferred_and_persists() {
    let _lock = PENDING_MAXIMIZE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let dir = std::env::temp_dir().join(format!(
        "osmat-window-state-reveal-resize-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    let path = dir.join(WINDOW_STATE_FILENAME);

    let saved = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 120,
        y: 80,
        width: 1400,
        height: 900,
        maximized: true,
        scale_factor: 1.0,
    };
    let mut tracker = PlacementTracker::default();
    tracker.seed(saved);
    set_pending_restore_maximized(true);
    assert!(mark_pending_restore_maximized_deferred());

    // Direct user resize/move on the visible window (even without a prior Focused(true) event)
    // consumes DeferredAfterUnfocusedReveal and records the new geometry.
    let resized = handle_tracked_window_event(
        &mut tracker,
        reveal_test_bounds(310, 170, 1100, 740, 1.0),
        false,
        false,
        false,
        true,
    )
    .expect("direct user resize must consume deferred maximize and record");
    assert!(!resized.maximized);
    assert_eq!(
        pending_restore_maximized_state(),
        PendingMaximizeState::None
    );

    let to_persist = resolve_placement_for_persist(
        &mut tracker,
        Some(reveal_test_bounds(310, 170, 1100, 740, 1.0)),
        false,
        false,
        false,
    )
    .expect("persist directly resized placement");
    save_window_placement_atomic(&path, &to_persist).expect("save directly resized placement");
    let loaded = load_window_placement_from_path(&path).expect("reload directly resized placement");
    assert_eq!(
        (
            loaded.x,
            loaded.y,
            loaded.width,
            loaded.height,
            loaded.maximized
        ),
        (310, 170, 1100, 740, false)
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn unfocused_reveal_without_user_interaction_preserves_saved_maximized_on_close() {
    let _lock = PENDING_MAXIMIZE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let saved = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 120,
        y: 80,
        width: 1400,
        height: 900,
        maximized: true,
        scale_factor: 1.0,
    };
    let mut tracker = PlacementTracker::default();
    tracker.seed(saved.clone());
    set_pending_restore_maximized(true);
    assert!(mark_pending_restore_maximized_deferred());

    // Background self-test closes without user ever interacting: saved maximized=true is preserved.
    let to_persist = resolve_placement_for_persist(
        &mut tracker,
        Some(reveal_test_bounds(120, 80, 1400, 900, 1.0)),
        false,
        false,
        false,
    )
    .expect("persist preserved maximized placement");
    assert_eq!(to_persist, saved);

    set_pending_restore_maximized(false);
}
