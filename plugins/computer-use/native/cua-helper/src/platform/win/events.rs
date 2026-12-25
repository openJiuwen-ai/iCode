// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! PID-scoped WinEvents delivered on the owning worker. Callbacks only record hints.
//!
//! Scope boundary: opt-in, default-off best-effort optimization (`ICODE_CUA_LOCAL_REFRESH`).
//! Providers may omit WinEvents; any unrecognized, structural, focus, selection, or child-item
//! event fails closed to a full UIA walk. Verified checks never rely on local refresh.

use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
use windows::Win32::UI::WindowsAndMessaging::{
    CHILDID_SELF, EVENT_OBJECT_CREATE, EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_STATECHANGE,
    EVENT_OBJECT_VALUECHANGE, MSG, OBJID_CLIENT, PM_NOREMOVE, PeekMessageW, WINEVENT_OUTOFCONTEXT,
};

#[derive(Default)]
pub(super) struct Changes {
    pub reset: bool,
    pub names: HashSet<usize>,
}

impl Changes {
    fn record(&mut self, event: u32, id: usize, id_object: i32, id_child: i32) {
        // Exhaustive fail-closed allowlist: only direct client-self name/value/state events
        // on a live non-null HWND may be coalesced; every other subscribed WinEvent
        // (structure, location, focus, selection, child items, non-client objects, overflow)
        // conservatively forces a full UIA scan.
        if id != 0
            && self.names.len() < 256
            && id_object == OBJID_CLIENT.0
            && id_child == CHILDID_SELF as i32
            && matches!(
                event,
                EVENT_OBJECT_NAMECHANGE | EVENT_OBJECT_VALUECHANGE | EVENT_OBJECT_STATECHANGE
            )
        {
            self.names.insert(id);
        } else {
            self.reset = true;
        }
    }
}

#[derive(Default)]
struct EventQueue {
    version: u64,
    changes: Changes,
}

thread_local! {
    static QUEUE: RefCell<EventQueue> = RefCell::default();
}

unsafe extern "system" fn receive(
    _: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    id_object: i32,
    id_child: i32,
    _: u32,
    _: u32,
) {
    QUEUE.with_borrow_mut(|q| {
        q.version = q.version.wrapping_add(1);
        q.changes
            .record(event, hwnd.0 as usize, id_object, id_child);
    });
}

pub(super) struct Watch {
    hook: HWINEVENTHOOK,
    pub window_id: String,
    pub rounds: u8,
}

impl Watch {
    pub fn start(pid: u32, window_id: &str) -> Option<Self> {
        if pid == 0 {
            return None;
        }
        let hook = unsafe {
            SetWinEventHook(
                EVENT_OBJECT_CREATE,
                EVENT_OBJECT_VALUECHANGE,
                None,
                Some(receive),
                pid,
                0,
                WINEVENT_OUTOFCONTEXT,
            )
        };
        if hook.is_invalid() {
            return None;
        }
        let watch = Self {
            hook,
            window_id: window_id.into(),
            rounds: 0,
        };
        watch.take();
        Some(watch)
    }
    /// Waiters observe a generation without consuming the refresh queue.
    pub fn version(&self) -> u64 {
        unsafe {
            let _ = PeekMessageW(&mut MSG::default(), None, 0, 0, PM_NOREMOVE);
        }
        QUEUE.with_borrow(|q| q.version)
    }

    pub fn wait_change(&self, version: u64, budget: Duration, cancel: &AtomicBool) -> bool {
        use windows::Win32::UI::WindowsAndMessaging::{MsgWaitForMultipleObjectsEx, QS_ALLINPUT};
        let deadline = Instant::now() + budget.min(Duration::from_millis(300));
        while !cancel.load(Ordering::SeqCst) && Instant::now() < deadline {
            if self.version() != version {
                return true;
            }
            let ms = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .clamp(1, 20) as u32;
            unsafe {
                let _ = MsgWaitForMultipleObjectsEx(None, ms, QS_ALLINPUT, Default::default());
            }
        }
        false
    }

    pub fn take(&self) -> Changes {
        // Peek dispatches sent messages without consuming the host's posted messages.
        unsafe {
            let _ = PeekMessageW(&mut MSG::default(), None, 0, 0, PM_NOREMOVE);
        }
        QUEUE.with_borrow_mut(|q| std::mem::take(&mut q.changes))
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        unsafe {
            let _ = UnhookWinEvent(self.hook);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn coalesces_names_but_invalidates_structure_and_child_items() {
        let mut events = Changes::default();
        events.record(
            EVENT_OBJECT_NAMECHANGE,
            42,
            OBJID_CLIENT.0,
            CHILDID_SELF as i32,
        );
        events.record(
            EVENT_OBJECT_NAMECHANGE,
            42,
            OBJID_CLIENT.0,
            CHILDID_SELF as i32,
        );
        events.record(
            EVENT_OBJECT_STATECHANGE,
            99,
            OBJID_CLIENT.0,
            CHILDID_SELF as i32,
        );
        assert_eq!(events.names.len(), 2);
        assert!(events.names.contains(&99));
        assert!(!events.reset);
        events.record(EVENT_OBJECT_CREATE, 42, OBJID_CLIENT.0, CHILDID_SELF as i32);
        assert!(events.reset);

        // Container child-item event (id_child = 1 on shared container HWND 50) must force full scan.
        let mut child_ev = Changes::default();
        child_ev.record(
            EVENT_OBJECT_NAMECHANGE,
            42,
            OBJID_CLIENT.0,
            CHILDID_SELF as i32,
        );
        child_ev.record(EVENT_OBJECT_NAMECHANGE, 50, OBJID_CLIENT.0, 1);
        assert!(child_ev.reset);
        assert!(!child_ev.names.contains(&50));

        // Non-client object event (e.g. OBJID_WINDOW = 0) must also force full scan.
        let mut non_client = Changes::default();
        non_client.record(EVENT_OBJECT_NAMECHANGE, 50, 0, CHILDID_SELF as i32);
        assert!(non_client.reset);
        assert!(non_client.names.is_empty());

        // Focus and selection events inside the subscribed range must force full scan (never dropped).
        use windows::Win32::UI::WindowsAndMessaging::{
            EVENT_OBJECT_FOCUS, EVENT_OBJECT_SELECTION, EVENT_OBJECT_SELECTIONADD,
        };
        for ev in [
            EVENT_OBJECT_FOCUS,
            EVENT_OBJECT_SELECTION,
            EVENT_OBJECT_SELECTIONADD,
        ] {
            let mut late = Changes::default();
            late.record(ev, 42, OBJID_CLIENT.0, CHILDID_SELF as i32);
            assert!(late.reset, "event {ev:#x} must trigger reset");
            assert!(late.names.is_empty());
        }
    }
}
