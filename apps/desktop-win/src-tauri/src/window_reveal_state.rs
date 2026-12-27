// Author: Tanner
// Osmat — Main Window Reveal Plan & Deferred Maximized Restore State Machine

use std::sync::atomic::{AtomicU8, Ordering};

const PENDING_MAXIMIZE_NONE: u8 = 0;
const PENDING_MAXIMIZE_HIDDEN_PENDING_REVEAL: u8 = 1;
const PENDING_MAXIMIZE_DEFERRED_AFTER_UNFOCUSED_REVEAL: u8 = 2;

static PENDING_RESTORE_MAXIMIZED: AtomicU8 = AtomicU8::new(PENDING_MAXIMIZE_NONE);

#[cfg(test)]
pub(crate) static PENDING_MAXIMIZE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PendingMaximizeState {
    None,
    /// Window is still hidden/cloaked before initial reveal; non-maximized bounds are temporary.
    HiddenPendingReveal,
    /// Window was revealed unfocused (`SW_SHOWNA`) without calling `maximize()`;
    /// maximize stays deferred until a focused reveal, or is consumed when the user interacts.
    DeferredAfterUnfocusedReveal,
}

impl PendingMaximizeState {
    fn from_u8(raw: u8) -> Self {
        match raw {
            PENDING_MAXIMIZE_HIDDEN_PENDING_REVEAL => Self::HiddenPendingReveal,
            PENDING_MAXIMIZE_DEFERRED_AFTER_UNFOCUSED_REVEAL => Self::DeferredAfterUnfocusedReveal,
            _ => Self::None,
        }
    }
}

pub fn pending_restore_maximized_state() -> PendingMaximizeState {
    PendingMaximizeState::from_u8(PENDING_RESTORE_MAXIMIZED.load(Ordering::SeqCst))
}

pub fn set_pending_restore_maximized(maximized: bool) {
    let next = if maximized {
        PENDING_MAXIMIZE_HIDDEN_PENDING_REVEAL
    } else {
        PENDING_MAXIMIZE_NONE
    };
    PENDING_RESTORE_MAXIMIZED.store(next, Ordering::SeqCst);
}

pub fn is_pending_restore_maximized() -> bool {
    pending_restore_maximized_state() != PendingMaximizeState::None
}

pub fn take_pending_restore_maximized() -> bool {
    PENDING_RESTORE_MAXIMIZED.swap(PENDING_MAXIMIZE_NONE, Ordering::SeqCst) != PENDING_MAXIMIZE_NONE
}

/// Transitions hidden-phase pending maximize into deferred post-reveal state after an unfocused
/// `SW_SHOWNA` reveal completes. Returns `true` only when transitioning from `HiddenPendingReveal`.
pub fn mark_pending_restore_maximized_deferred() -> bool {
    PENDING_RESTORE_MAXIMIZED
        .compare_exchange(
            PENDING_MAXIMIZE_HIDDEN_PENDING_REVEAL,
            PENDING_MAXIMIZE_DEFERRED_AFTER_UNFOCUSED_REVEAL,
            Ordering::SeqCst,
            Ordering::SeqCst,
        )
        .is_ok()
}

/// Consumes a deferred post-reveal maximize flag when the user directly interacts with the
/// already-visible window (focus, drag, move/resize, maximize toggle). Never clears the
/// hidden-phase `HiddenPendingReveal` guard.
pub fn consume_deferred_restore_maximized_on_user_interaction() -> bool {
    PENDING_RESTORE_MAXIMIZED
        .compare_exchange(
            PENDING_MAXIMIZE_DEFERRED_AFTER_UNFOCUSED_REVEAL,
            PENDING_MAXIMIZE_NONE,
            Ordering::SeqCst,
            Ordering::SeqCst,
        )
        .is_ok()
}

/// Skips non-maximized move/resize updates while initial saved bounds are being applied
/// or while a saved maximized restore is still pending reveal.
pub fn should_skip_window_event_update(
    applying_saved_placement: bool,
    pending_restore_maximized: bool,
    is_maximized: bool,
) -> bool {
    !is_maximized && (applying_saved_placement || pending_restore_maximized)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RevealPlan {
    pub maximize: bool,
    pub show: bool,
    pub uncloak: bool,
    pub focus: bool,
}

pub fn plan_window_reveal(should_maximize: bool, activate_focus: bool) -> RevealPlan {
    RevealPlan {
        maximize: should_maximize && activate_focus,
        show: activate_focus,
        uncloak: true,
        focus: activate_focus,
    }
}
