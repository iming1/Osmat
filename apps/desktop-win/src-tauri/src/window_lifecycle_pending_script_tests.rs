use super::*;

#[test]
fn cloaked_toast_script_is_stored_overwritten_preserved_on_none_and_drained_once() {
    let mut machine = WindowRevealMachine::new();
    let gen = machine.begin_window_create(false);

    let first_script =
        "window.dispatchEvent(new CustomEvent('osmat-desktop-notification-click',{detail:{\"sessionId\":\"s-1\"}}))"
            .to_string();
    let second_script =
        "window.dispatchEvent(new CustomEvent('osmat-desktop-notification-click',{detail:{\"sessionId\":\"s-2\"}}))"
            .to_string();

    // First toast click during Cloaked stores its script.
    assert_eq!(
        machine.on_open_or_focus_existing(false, Some(first_script)),
        ExistingWindowAction::MergedIntoPendingReveal
    );

    // A newer toast click during Cloaked overwrites the older script (latest click wins).
    assert_eq!(
        machine.on_open_or_focus_existing(false, Some(second_script.clone())),
        ExistingWindowAction::MergedIntoPendingReveal
    );

    // A plain tray wake (None) during Cloaked merges focus without erasing the queued toast script.
    assert_eq!(
        machine.on_open_or_focus_existing(true, None),
        ExistingWindowAction::MergedIntoPendingReveal
    );

    // A stale generation claim must not drain or consume the queued script.
    assert_eq!(machine.claim_initial_reveal(Some(gen + 99)), None);

    // Claiming initial reveal returns the latest queued script exactly once.
    assert_eq!(
        machine.claim_initial_reveal(Some(gen)),
        Some(InitialRevealClaim {
            generation: gen,
            activate_focus: true,
            pending_eval_script: Some(second_script),
        })
    );

    // Subsequent claim attempts return None.
    assert_eq!(machine.claim_initial_reveal(Some(gen)), None);
    assert_eq!(machine.claim_initial_reveal(None), None);
}

#[test]
fn release_window_clears_queued_cloaked_toast_script() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    assert_eq!(
        machine.on_open_or_focus_existing(true, Some("toast-before-release".to_string())),
        ExistingWindowAction::MergedIntoPendingReveal
    );

    // Closing or failing window creation clears any queued script.
    let release_gen = machine.on_release_window();
    assert!(release_gen > gen1);
    assert_eq!(machine.state(), WindowRevealState::Closed);

    // Reopening starts fresh with no stale script replayed on reveal.
    let gen2 = machine.begin_window_create(true);
    assert_eq!(
        machine.claim_initial_reveal(Some(gen2)),
        Some(InitialRevealClaim {
            generation: gen2,
            activate_focus: true,
            pending_eval_script: None,
        })
    );
}

#[test]
fn begin_window_create_clears_any_stale_queued_toast_script() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(false);
    assert_eq!(
        machine.on_open_or_focus_existing(true, Some("stale-gen1-script".to_string())),
        ExistingWindowAction::MergedIntoPendingReveal
    );

    // Starting a new window generation without an intervening claim must clear the old script.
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
}

#[test]
fn revealed_and_closed_open_or_focus_do_not_queue_script_for_future_generations() {
    let mut machine = WindowRevealMachine::new();
    // Closed fallback arm returns RevealNow and must not enqueue for a later Cloaked window.
    assert_eq!(
        machine.on_open_or_focus_existing(true, Some("immediate-closed-script".to_string())),
        ExistingWindowAction::RevealNow {
            generation: 0,
            activate_focus: true,
        }
    );

    // Revealed state returns RevealNow and must not enqueue for a later Cloaked window.
    assert_eq!(
        machine.on_open_or_focus_existing(true, Some("immediate-revealed-script".to_string())),
        ExistingWindowAction::RevealNow {
            generation: 0,
            activate_focus: true,
        }
    );

    let gen = machine.begin_window_create(true);
    assert_eq!(
        machine.claim_initial_reveal(Some(gen)),
        Some(InitialRevealClaim {
            generation: gen,
            activate_focus: true,
            pending_eval_script: None,
        })
    );
}
