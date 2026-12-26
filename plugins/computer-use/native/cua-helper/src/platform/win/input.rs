// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Windows HID input dispatch, held-input tracking, and human-takeover detection.
//!
//! Scope boundary: takeover detection uses `GetLastInputInfo` plus a 12 px cursor delta
//! (no global low-level `WH_MOUSE_LL`/`WH_KEYBOARD_LL` hook). Sub-threshold micro-movements
//! (`<= 12 px` without a tick change), third-party synthetic input ticks, and post-final-HID
//! readback ticks in the same focused control are explicit Win32 physical limits.

use super::{before_input, mark_uncertain};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, GetLastError, HWND, POINT};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    self as keys, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT,
    SendInput, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, SetCursorPos};

use super::polling::sleep_cancellable;
use super::target::KeyboardTarget;
use super::windows_util::{foreground_root_matches, get_last_input_tick, is_point_occluded};
use crate::protocol::HelperError;

// A step may span several sends. Recheck focus after pointer motion and before
// each text chunk or key-down, but never suppress a required key/button release.
fn check_destination(hwnd: HWND, (x, y): (i32, i32)) -> Result<(), HelperError> {
    if !foreground_root_matches(hwnd)
        || get_cursor_pos() != Some((x, y))
        || is_point_occluded(hwnd, x, y)
    {
        return Err(HelperError::new(
            "occluded",
            "Input target changed during the step. Inspect before continuing.",
        ));
    }
    Ok(())
}

const WHEEL_DELTA: i32 = 120;
const TAKEOVER_CURSOR_PX: i32 = 12;
const TYPE_CHUNK_UNITS: usize = 8;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct InputSample {
    cursor: Option<(i32, i32)>,
    tick: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Activity {
    Clear,
    Unavailable,
    Takeover,
}

#[derive(Clone, Copy)]
pub(super) enum Readback {
    Strict,
    BeforeRefresh,
    AfterRefresh,
}

pub struct InputController {
    held_vks: Vec<u16>,
    held_unicode: Vec<u16>,
    held_left_mouse: bool,
    held_right_mouse: bool,
    sends: usize,
    last_known_cursor: Option<(i32, i32)>,
    last_input_tick: std::cell::Cell<Option<u32>>,
    // UIA can activate its own root during a blocking call. Neither losing
    // foreground again nor observing a later passive step ends this interval.
    monitoring: std::cell::Cell<bool>,
    // Monotonic batch latch: Clear < Unavailable < Takeover.
    // Non-destructive sampling failures do not latch Unavailable; destructive key/button
    // releases do, because the release event itself overwrites LastInputInfo.
    latched: std::cell::Cell<Activity>,
    #[cfg(test)]
    simulated_input: std::cell::Cell<Option<InputSample>>,
    #[cfg(test)]
    simulated_sequence: std::cell::RefCell<std::collections::VecDeque<InputSample>>,
}

fn guarded_check<T>(
    activity: impl Fn() -> Result<(), HelperError>,
    cancel: &AtomicBool,
    check: impl FnOnce() -> Result<T, HelperError>,
) -> Result<T, HelperError> {
    activity()?;
    before_input(cancel)?;
    let result = check();
    let post = activity();
    if let Err(err) = post {
        if err.code == "human_takeover" {
            return Err(err);
        }
        if result.as_ref().is_err_and(|e| e.code == "human_takeover") {
            return result;
        }
        before_input(cancel)?;
        return match result {
            Err(inner) => Err(inner),
            Ok(_) => Err(err),
        };
    }
    if result.as_ref().is_err_and(|e| e.code == "human_takeover") {
        return result;
    }
    before_input(cancel)?;
    result
}

impl InputController {
    pub fn new() -> Self {
        Self {
            held_vks: Vec::new(),
            held_unicode: Vec::new(),
            held_left_mouse: false,
            held_right_mouse: false,
            sends: 0,
            last_known_cursor: None,
            last_input_tick: None.into(),
            monitoring: false.into(),
            latched: Activity::Clear.into(),
            #[cfg(test)]
            simulated_input: None.into(),
            #[cfg(test)]
            simulated_sequence: std::cell::RefCell::new(std::collections::VecDeque::new()),
        }
    }

    #[cfg(test)]
    pub(super) fn simulate_input(&self, x: i32, y: i32, tick: u32) {
        self.simulate_sample(Some((x, y)), Some(tick));
    }

    #[cfg(test)]
    pub(super) fn simulate_sample(&self, cursor: Option<(i32, i32)>, tick: Option<u32>) {
        self.simulated_sequence.borrow_mut().clear();
        self.simulated_input.set(Some(InputSample { cursor, tick }));
    }

    #[cfg(test)]
    pub(super) fn simulate_sequence(
        &self,
        samples: impl IntoIterator<Item = (Option<(i32, i32)>, Option<u32>)>,
    ) {
        self.simulated_input.set(None);
        *self.simulated_sequence.borrow_mut() = samples
            .into_iter()
            .map(|(cursor, tick)| InputSample { cursor, tick })
            .collect();
    }

    fn sample_cursor(&self) -> Option<(i32, i32)> {
        #[cfg(test)]
        if let Some(sample) = self.simulated_input.get() {
            return sample.cursor;
        }
        get_cursor_pos()
    }

    fn sample_tick(&self) -> Option<u32> {
        #[cfg(test)]
        {
            if let Some(sample) = self.simulated_sequence.borrow_mut().pop_front() {
                return sample.tick;
            }
            if let Some(sample) = self.simulated_input.get() {
                return sample.tick;
            }
        }
        get_last_input_tick()
    }

    fn sample_input(&self) -> InputSample {
        #[cfg(test)]
        if let Some(sample) = self.simulated_sequence.borrow_mut().pop_front() {
            return sample;
        }
        InputSample {
            cursor: self.sample_cursor(),
            tick: self.sample_tick(),
        }
    }

    fn update_baseline(&mut self, sample: InputSample) {
        if let Some(cursor) = sample.cursor {
            self.last_known_cursor = Some(cursor);
        }
        if let Some(tick) = sample.tick {
            self.last_input_tick.set(Some(tick));
        }
    }

    fn latch(&self, status: Activity) {
        match (self.latched.get(), status) {
            (Activity::Takeover, _) | (_, Activity::Clear) => {}
            (_, next) => self.latched.set(next),
        }
    }

    pub fn begin_batch(&mut self) {
        self.sends = 0;
        self.latched.set(Activity::Clear);
        self.monitoring.set(false);
        let sample = self.sample_input();
        self.last_known_cursor = sample.cursor;
        self.last_input_tick.set(sample.tick);
    }

    pub(super) fn watch(&self, exposed: bool) -> bool {
        if exposed || self.is_hid_engaged() {
            self.monitoring.set(true);
        }
        self.monitoring.get()
    }

    pub(super) fn check_exposure(&self, exposed: bool) -> Result<(), HelperError> {
        if self.watch(exposed) {
            self.ensure_not_taken_over()?;
        }
        Ok(())
    }

    /// Only a successful, entirely passive capture starts a new input interval.
    /// Sample before the last foreground check so a promotion retains the old baseline.
    /// Update each field independently so a transient read failure keeps the prior valid value.
    pub(super) fn finish_follow_up(
        &mut self,
        exposed: impl FnOnce() -> bool,
        published: bool,
    ) -> Result<(), HelperError> {
        let passive_sample = (published && !self.watch(false)).then(|| self.sample_input());
        if self.watch(exposed()) {
            return self.ensure_not_taken_over();
        }
        if let Some(sample) = passive_sample {
            self.update_baseline(sample);
        }
        Ok(())
    }

    pub fn is_hid_engaged(&self) -> bool {
        self.sends > 0
    }

    pub(super) fn send_count(&self) -> usize {
        self.sends
    }

    /// While any input or validation remains, every change interrupts. After a
    /// confirmed final HID send an edit control can receive injected keyboard
    /// messages during readback. LastInputInfo has no source, so a tick alone
    /// at that point cannot establish takeover when the same child retains focus.
    pub(super) fn conflict_during_refresh(
        &self,
        acknowledged: Option<KeyboardTarget>,
        phase: Readback,
    ) -> Result<(), HelperError> {
        Self::activity_result(self.check_activity(acknowledged, phase))
    }

    fn check_activity(&self, acknowledged: Option<KeyboardTarget>, phase: Readback) -> Activity {
        self.check_activity_with(phase, || {
            acknowledged.is_some_and(|target| target.verify().is_ok())
        })
    }

    fn check_activity_with(&self, phase: Readback, acknowledge: impl FnOnce() -> bool) -> Activity {
        if self.latched.get() == Activity::Takeover {
            return Activity::Takeover;
        }
        let sample = self.sample_input();
        let cursor_state = match (self.last_known_cursor, sample.cursor) {
            (Some((ex, ey)), Some((cx, cy))) => {
                if cx.abs_diff(ex) > TAKEOVER_CURSOR_PX as u32
                    || cy.abs_diff(ey) > TAKEOVER_CURSOR_PX as u32
                {
                    self.latch(Activity::Takeover);
                    return Activity::Takeover;
                }
                Activity::Clear
            }
            _ => Activity::Unavailable,
        };
        // Only commit an acknowledged HID readback tick when pointer stability was also verified
        // and no earlier destructive release already lost verification for this batch.
        let can_commit = cursor_state == Activity::Clear && self.latched.get() == Activity::Clear;
        let tick_phase = if can_commit {
            phase
        } else if matches!(phase, Readback::AfterRefresh) {
            Readback::BeforeRefresh
        } else {
            phase
        };
        let tick_state = self.check_tick(sample.tick, tick_phase, acknowledge);
        match (cursor_state, tick_state, self.latched.get()) {
            (_, Activity::Takeover, _) | (_, _, Activity::Takeover) => Activity::Takeover,
            (Activity::Clear, Activity::Clear, Activity::Clear) => Activity::Clear,
            _ => Activity::Unavailable,
        }
    }

    fn check_tick(
        &self,
        sampled: Option<u32>,
        phase: Readback,
        acknowledge: impl FnOnce() -> bool,
    ) -> Activity {
        let (Some(baseline), Some(sampled)) = (self.last_input_tick.get(), sampled) else {
            return Activity::Unavailable;
        };
        if baseline == sampled {
            return Activity::Clear;
        }
        if !matches!(phase, Readback::Strict) && acknowledge() {
            // Leave the original tick in force through refresh: the child can
            // lose focus after the first check without another physical event.
            // Never absorb input that arrived while verifying the final sample.
            if matches!(phase, Readback::AfterRefresh) {
                self.last_input_tick.set(Some(sampled));
            }
            Activity::Clear
        } else {
            self.latch(Activity::Takeover);
            Activity::Takeover
        }
    }

    fn activity_result(status: Activity) -> Result<(), HelperError> {
        match status {
            Activity::Clear => Ok(()),
            Activity::Takeover => Err(HelperError::new(
                "human_takeover",
                "User physical pointer/keyboard input detected; yielding desktop control.",
            )),
            Activity::Unavailable => Err(HelperError::new(
                "unavailable",
                "Cannot verify desktop user input baseline or live input state (fail-closed).",
            )),
        }
    }

    pub fn ensure_not_taken_over(&self) -> Result<(), HelperError> {
        self.conflict_during_refresh(None, Readback::Strict)
    }

    fn record_synthetic_state(&mut self) {
        // A key, wheel or button transition cannot authorize a pointer move.
        self.sends += 1;
        if let Some(tick) = self.sample_tick() {
            self.last_input_tick.set(Some(tick));
        }
    }

    /// The same gate applies before the first HID event and after a synthetic baseline.
    /// A failed target check cannot conceal concurrent user activity.
    pub(super) fn guarded<T>(
        &self,
        cancel: &AtomicBool,
        check: impl FnOnce() -> Result<T, HelperError>,
    ) -> Result<T, HelperError> {
        guarded_check(|| self.ensure_not_taken_over(), cancel, check)
    }

    fn check_interrupted(&self, cancel: &AtomicBool) -> Result<(), HelperError> {
        self.ensure_not_taken_over()?;
        before_input(cancel)
    }

    pub fn move_cursor(&mut self, x: i32, y: i32, cancel: &AtomicBool) -> Result<(), HelperError> {
        self.ensure_not_taken_over()?;
        before_input(cancel)?;
        unsafe {
            SetCursorPos(x, y).map_err(|e| {
                if e.code().0 as u32 == 0x8007_0005 {
                    HelperError::new(
                        "permission_denied",
                        "Global mouse/keyboard HID input is blocked because the Windows desktop is locked or non-interactive (SetCursorPos Access Denied). Unlock the screen or use UIA ref actions.",
                    )
                } else {
                    HelperError::new("unavailable", format!("SetCursorPos failed: {e}"))
                }
            })?;
        }
        self.last_known_cursor = Some((x, y));
        self.record_synthetic_state();
        self.ensure_not_taken_over()
    }

    pub fn click_verified(
        &mut self,
        hwnd: HWND,
        point: (i32, i32),
        right: bool,
        double: bool,
        cancel: &AtomicBool,
        verify_target: impl FnMut() -> Result<(), HelperError>,
    ) -> Result<(), HelperError> {
        struct LiveClickOps<'a> {
            ctrl: &'a mut InputController,
            hwnd: HWND,
            point: (i32, i32),
            right: bool,
            cancel: &'a AtomicBool,
        }
        impl ClickOps for LiveClickOps<'_> {
            fn move_cursor(&mut self) -> Result<(), HelperError> {
                self.ctrl
                    .move_cursor(self.point.0, self.point.1, self.cancel)
            }

            fn ensure_not_taken_over(&self) -> Result<(), HelperError> {
                self.ctrl.ensure_not_taken_over()
            }

            fn check_destination(&self) -> Result<(), HelperError> {
                check_destination(self.hwnd, self.point)
            }

            fn dispatch_click(&mut self, sent_prior: bool) -> Result<(), HelperError> {
                let map_err = |err: HelperError| if sent_prior { mark_uncertain(err) } else { err };
                if self.right {
                    send_mouse(MOUSEEVENTF_RIGHTDOWN, 0).map_err(map_err)?;
                    self.ctrl.held_right_mouse = true;
                } else {
                    send_mouse(MOUSEEVENTF_LEFTDOWN, 0).map_err(map_err)?;
                    self.ctrl.held_left_mouse = true;
                }
                self.ctrl.record_synthetic_state();
                self.ctrl.release_held_inputs().map_err(mark_uncertain)?;
                InputController::activity_result(self.ctrl.latched.get()).map_err(mark_uncertain)
            }

            fn sleep_between(&mut self) -> bool {
                sleep_cancellable(45, self.cancel)
            }
        }
        let mut ops = LiveClickOps {
            ctrl: self,
            hwnd,
            point,
            right,
            cancel,
        };
        run_verified_click(&mut ops, double, cancel, verify_target)
    }

    pub fn drag(
        &mut self,
        hwnd: HWND,
        from: (i32, i32),
        to: (i32, i32),
        cancel: &AtomicBool,
        verify_start: impl FnMut() -> Result<(), HelperError>,
        verify_point: impl FnMut((i32, i32)) -> Result<(), HelperError>,
    ) -> Result<(), HelperError> {
        struct LiveDragOps<'a> {
            ctrl: &'a mut InputController,
            hwnd: HWND,
            cancel: &'a AtomicBool,
        }
        impl DragOps for LiveDragOps<'_> {
            fn move_cursor(&mut self, point: (i32, i32)) -> Result<(), HelperError> {
                self.ctrl.move_cursor(point.0, point.1, self.cancel)
            }

            fn check_interrupted(&self) -> Result<(), HelperError> {
                self.ctrl.check_interrupted(self.cancel)
            }

            fn guarded_check(
                &self,
                check: impl FnOnce() -> Result<(), HelperError>,
            ) -> Result<(), HelperError> {
                self.ctrl.guarded(self.cancel, check)
            }

            fn check_destination(&self, point: (i32, i32)) -> Result<(), HelperError> {
                check_destination(self.hwnd, point)
            }

            fn press_left(&mut self) -> Result<(), HelperError> {
                send_mouse(MOUSEEVENTF_LEFTDOWN, 0)?;
                self.ctrl.held_left_mouse = true;
                self.ctrl.record_synthetic_state();
                Ok(())
            }

            fn release_held_inputs(&mut self) -> Result<(), HelperError> {
                self.ctrl.release_held_inputs()
            }

            fn latched_activity(&self) -> Result<(), HelperError> {
                InputController::activity_result(self.ctrl.latched.get())
            }

            fn sleep_step(&mut self) -> bool {
                sleep_cancellable(12, self.cancel)
            }
        }
        let mut ops = LiveDragOps {
            ctrl: self,
            hwnd,
            cancel,
        };
        run_verified_drag(&mut ops, from, to, cancel, verify_start, verify_point)
    }

    pub fn scroll(
        &mut self,
        hwnd: HWND,
        direction: &str,
        amount: i32,
        at: Option<(i32, i32)>,
        cancel: &AtomicBool,
        mut verify_target: impl FnMut() -> Result<(), HelperError>,
    ) -> Result<(), HelperError> {
        if let Some((x, y)) = at {
            self.move_cursor(x, y, cancel)?;
        } else {
            self.ensure_not_taken_over()?;
        }
        let point = at
            .or_else(get_cursor_pos)
            .ok_or_else(|| HelperError::new("occluded", "Scroll target unavailable."))?;
        self.guarded(cancel, || {
            verify_target()?;
            check_destination(hwnd, point)
        })?;
        before_input(cancel)?;
        let ticks = amount.clamp(1, 50) * WHEEL_DELTA;
        match direction {
            "up" => send_mouse(MOUSEEVENTF_WHEEL, ticks as u32)?,
            "down" => send_mouse(MOUSEEVENTF_WHEEL, (-ticks) as u32)?,
            "right" => send_mouse(MOUSEEVENTF_HWHEEL, ticks as u32)?,
            "left" => send_mouse(MOUSEEVENTF_HWHEEL, (-ticks) as u32)?,
            other => {
                return Err(HelperError::new(
                    "bad_request",
                    format!("Invalid scroll direction {other:?}."),
                ));
            }
        }
        self.record_synthetic_state();
        Ok(())
    }

    /// Type arbitrary Unicode/CJK text in small chunks, polling cancel & human takeover mid-string.
    pub fn type_unicode(
        &mut self,
        target: KeyboardTarget,
        text: &str,
        cancel: &Arc<AtomicBool>,
    ) -> Result<(), HelperError> {
        let units: Vec<u16> = text.encode_utf16().collect();
        for (chunk_idx, chunk) in chunk_utf16_units(&units, TYPE_CHUNK_UNITS)
            .into_iter()
            .enumerate()
        {
            let map_err = |err: HelperError| {
                if chunk_idx > 0 {
                    mark_uncertain(err)
                } else {
                    err
                }
            };
            if chunk_idx == 0 {
                self.ensure_not_taken_over()?;
                before_input(cancel)?;
            } else {
                self.check_interrupted(cancel).map_err(map_err)?;
            }
            self.guarded(cancel, || target.verify()).map_err(map_err)?;
            let mut batch: Vec<INPUT> = Vec::with_capacity(chunk.len() * 2);
            for &unit in chunk {
                batch.push(unicode_key_input(unit, false));
                batch.push(unicode_key_input(unit, true));
            }
            self.check_interrupted(cancel).map_err(map_err)?;
            if let Err((sent, err)) = send_inputs_counted(&batch) {
                if sent > 0 {
                    self.record_synthetic_state();
                }
                if let Some(unpaired) = unpaired_unicode_unit(chunk, sent) {
                    self.held_unicode.push(unpaired);
                    let _ = self.release_held_inputs();
                }
                return Err(map_err(err));
            }
            self.record_synthetic_state();
        }
        Ok(())
    }

    pub fn send_key_combo(
        &mut self,
        target: KeyboardTarget,
        combo: &str,
        cancel: &AtomicBool,
    ) -> Result<(), HelperError> {
        self.send_key_combo_with(
            combo,
            cancel,
            || target.verify(),
            |event| send_inputs(&[event]),
        )
    }

    fn send_key_combo_with(
        &mut self,
        combo: &str,
        cancel: &AtomicBool,
        mut verify: impl FnMut() -> Result<(), HelperError>,
        mut send: impl FnMut(INPUT) -> Result<(), HelperError>,
    ) -> Result<(), HelperError> {
        self.ensure_not_taken_over()?;
        let vks = parse_combo(combo)?;
        for (idx, &vk) in vks.iter().enumerate() {
            let map_err = |err: HelperError| if idx > 0 { mark_uncertain(err) } else { err };
            if idx > 0
                && let Err(err) = self.ensure_not_taken_over()
            {
                let _ = self.release_with(
                    |ctrl| ctrl.check_activity(None, Readback::Strict),
                    &mut send,
                    Self::record_synthetic_state,
                );
                return Err(map_err(err));
            }
            if let Err(err) = self.guarded(cancel, &mut verify) {
                let _ = self.release_with(
                    |ctrl| ctrl.check_activity(None, Readback::Strict),
                    &mut send,
                    Self::record_synthetic_state,
                );
                return Err(map_err(err));
            }
            if let Err(err) = send(vk_input(vk, false)) {
                let _ = self.release_with(
                    |ctrl| ctrl.check_activity(None, Readback::Strict),
                    &mut send,
                    Self::record_synthetic_state,
                );
                return Err(map_err(err));
            }
            self.held_vks.push(vk);
            self.record_synthetic_state();
        }
        self.release_with(
            |ctrl| ctrl.check_activity(None, Readback::Strict),
            &mut send,
            Self::record_synthetic_state,
        )
        .map_err(mark_uncertain)?;
        Self::activity_result(self.latched.get()).map_err(mark_uncertain)
    }

    pub(super) fn has_held_inputs(&self) -> bool {
        self.held_left_mouse
            || self.held_right_mouse
            || !self.held_vks.is_empty()
            || !self.held_unicode.is_empty()
    }

    /// Release all held mouse buttons and modifier keys.
    /// Keeps any item whose key-up failed so retries remain honest and never reports false success.
    pub fn release_held_inputs(&mut self) -> Result<(), HelperError> {
        self.release_with(
            |ctrl| ctrl.check_activity(None, Readback::Strict),
            |event| send_inputs(&[event]),
            Self::record_synthetic_state,
        )
    }

    // A release cannot be vetoed. Preserve evidence (including inability to verify
    // input before the release overwrites LastInputInfo) before each release and
    // advance the baseline only after Windows accepts that individual event.
    fn release_with(
        &mut self,
        activity: impl Fn(&Self) -> Activity,
        mut send: impl FnMut(INPUT) -> Result<(), HelperError>,
        record: impl Fn(&mut Self),
    ) -> Result<(), HelperError> {
        let mut release = |ctrl: &mut Self, event| {
            ctrl.latch(activity(ctrl));
            send(event)?;
            record(ctrl);
            Ok::<(), HelperError>(())
        };
        let mut failures = Vec::new();
        if self.held_left_mouse {
            if release(self, mouse_input(MOUSEEVENTF_LEFTUP, 0)).is_ok() {
                self.held_left_mouse = false;
            } else {
                failures.push("left_mouse".to_string());
            }
        }
        if self.held_right_mouse {
            if release(self, mouse_input(MOUSEEVENTF_RIGHTUP, 0)).is_ok() {
                self.held_right_mouse = false;
            } else {
                failures.push("right_mouse".to_string());
            }
        }
        let mut remaining = Vec::new();
        while let Some(vk) = self.held_vks.pop() {
            if release(self, vk_input(vk, true)).is_err() {
                remaining.push(vk);
                failures.push(format!("vk:{vk:#x}"));
            }
        }
        remaining.reverse();
        self.held_vks = remaining;
        let mut remaining_unicode = Vec::new();
        while let Some(unit) = self.held_unicode.pop() {
            if release(self, unicode_key_input(unit, true)).is_err() {
                remaining_unicode.push(unit);
                failures.push(format!("unicode:{unit:#x}"));
            }
        }
        remaining_unicode.reverse();
        self.held_unicode = remaining_unicode;
        if failures.is_empty() {
            Ok(())
        } else {
            Err(HelperError::new(
                "unavailable",
                format!("Failed to release held inputs: {}", failures.join(", ")),
            ))
        }
    }
}

trait ClickOps {
    fn move_cursor(&mut self) -> Result<(), HelperError>;
    fn ensure_not_taken_over(&self) -> Result<(), HelperError>;
    fn check_destination(&self) -> Result<(), HelperError>;
    fn dispatch_click(&mut self, sent_prior: bool) -> Result<(), HelperError>;
    fn sleep_between(&mut self) -> bool;
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn double_click_interval(&self) -> Duration {
        Duration::from_millis(u64::from(unsafe { keys::GetDoubleClickTime() }))
    }
}

fn run_verified_click(
    ops: &mut impl ClickOps,
    double: bool,
    cancel: &AtomicBool,
    mut verify_target: impl FnMut() -> Result<(), HelperError>,
) -> Result<(), HelperError> {
    ops.move_cursor()?;
    let interval = double.then(|| ops.double_click_interval());
    let mut deadline = None;
    let count = if double { 2 } else { 1 };
    for i in 0..count {
        let sent_prior = i > 0;
        let map_err = |err: HelperError| if sent_prior { mark_uncertain(err) } else { err };
        if sent_prior {
            ops.ensure_not_taken_over().map_err(map_err)?;
        }
        // UIA can block while physical input also moves the target. The host must
        // latch the takeover even when the very same validation returns stale_ref.
        let target = verify_target();
        ops.ensure_not_taken_over().map_err(map_err)?;
        target.map_err(map_err)?;
        let destination = ops.check_destination();
        ops.ensure_not_taken_over().map_err(map_err)?;
        destination.map_err(map_err)?;
        before_input(cancel).map_err(map_err)?;
        if let Some(interval) = interval {
            let now = ops.now();
            if deadline.is_some_and(|end| now >= end) {
                return Err(mark_uncertain(HelperError::new(
                    "unavailable",
                    "Double-click interval expired after the first press. Inspect the target before continuing.",
                )));
            }
            deadline = Some(now + interval);
        }
        ops.dispatch_click(sent_prior)?;
        if i + 1 < count && ops.sleep_between() {
            return Err(mark_uncertain(HelperError::new(
                "unavailable",
                "Input cancelled in flight.",
            )));
        }
    }
    Ok(())
}

trait DragOps {
    fn move_cursor(&mut self, point: (i32, i32)) -> Result<(), HelperError>;
    fn check_interrupted(&self) -> Result<(), HelperError>;
    fn guarded_check(
        &self,
        check: impl FnOnce() -> Result<(), HelperError>,
    ) -> Result<(), HelperError>;
    fn check_destination(&self, point: (i32, i32)) -> Result<(), HelperError>;
    fn press_left(&mut self) -> Result<(), HelperError>;
    fn release_held_inputs(&mut self) -> Result<(), HelperError>;
    fn latched_activity(&self) -> Result<(), HelperError>;
    fn sleep_step(&mut self) -> bool;
}

fn run_verified_drag(
    ops: &mut impl DragOps,
    from: (i32, i32),
    to: (i32, i32),
    cancel: &AtomicBool,
    mut verify_start: impl FnMut() -> Result<(), HelperError>,
    mut verify_point: impl FnMut((i32, i32)) -> Result<(), HelperError>,
) -> Result<(), HelperError> {
    let (x, y) = from;
    let (to_x, to_y) = to;
    ops.move_cursor(from)?;
    ops.guarded_check(|| {
        verify_point(from)?;
        verify_point(to)?;
        verify_start()?;
        verify_point(from)?;
        verify_point(to)?;
        ops.check_destination(from)
    })?;
    before_input(cancel)?;
    ops.press_left()?;
    let move_res = (|| -> Result<(), HelperError> {
        let steps = 8;
        for i in 1..=steps {
            ops.check_interrupted()?;
            let pt = (x + ((to_x - x) * i) / steps, y + ((to_y - y) * i) / steps);
            ops.guarded_check(|| verify_point(pt))?;
            ops.move_cursor(pt)?;
            ops.guarded_check(|| {
                verify_point(pt)?;
                ops.check_destination(pt)
            })?;
            if ops.sleep_step() {
                return Err(HelperError::new(
                    "unavailable",
                    "Input cancelled in flight.",
                ));
            }
        }
        ops.check_interrupted()?;
        ops.guarded_check(|| {
            verify_point(to)?;
            ops.check_destination(to)
        })
    })();
    let release_res = ops.release_held_inputs();
    let latched = ops.latched_activity();
    match (move_res, release_res, latched) {
        (Ok(()), Ok(()), Ok(())) => Ok(()),
        (_, _, Err(takeover)) if takeover.code == "human_takeover" => Err(mark_uncertain(takeover)),
        (Err(err), _, _) if err.code == "human_takeover" => Err(mark_uncertain(err)),
        (Err(err), Ok(()), _) => Err(mark_uncertain(HelperError::new(
            err.code,
            format!(
                "{} Mouse button was released; inspect the actual drop location before continuing.",
                err.message
            ),
        ))),
        (Err(err), Err(rel), _) => Err(mark_uncertain(HelperError::new(
            err.code,
            format!(
                "{} {} Inspect the actual drop location before continuing.",
                err.message, rel.message
            ),
        ))),
        (Ok(()), Err(rel), _) => Err(mark_uncertain(rel)),
        (Ok(()), Ok(()), Err(unverified)) => Err(mark_uncertain(unverified)),
    }
}

impl Drop for InputController {
    fn drop(&mut self) {
        let _ = self.release_held_inputs();
    }
}

pub(super) fn get_cursor_pos() -> Option<(i32, i32)> {
    unsafe {
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_ok() {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }
}

fn chunk_utf16_units(units: &[u16], max_chunk: usize) -> Vec<&[u16]> {
    let max_chunk = max_chunk.max(2);
    let mut chunks = Vec::new();
    let mut start = 0;
    while start < units.len() {
        let mut end = (start + max_chunk).min(units.len());
        if end < units.len()
            && (0xD800..=0xDBFF).contains(&units[end - 1])
            && (0xDC00..=0xDFFF).contains(&units[end])
        {
            end -= 1;
        }
        chunks.push(&units[start..end]);
        start = end;
    }
    chunks
}

fn unpaired_unicode_unit(chunk: &[u16], sent: usize) -> Option<u16> {
    if sent % 2 == 1 {
        chunk.get(sent / 2).copied()
    } else {
        None
    }
}

fn send_inputs_counted(inputs: &[INPUT]) -> Result<usize, (usize, HelperError)> {
    if inputs.is_empty() {
        return Ok(0);
    }
    unsafe {
        let sent = SendInput(inputs, std::mem::size_of::<INPUT>() as i32) as usize;
        if sent == inputs.len() {
            return Ok(sent);
        }
        if sent == 0 {
            let err = GetLastError();
            if err == ERROR_ACCESS_DENIED {
                return Err((
                    0,
                    HelperError::new(
                        "permission_denied",
                        "SendInput delivered 0 events (Access Denied: blocked by Windows UIPI, locked screen, or non-interactive desktop).",
                    ),
                ));
            }
            return Err((
                0,
                HelperError::new(
                    "unavailable",
                    format!(
                        "SendInput delivered 0/{} events (win32_err={}).",
                        inputs.len(),
                        err.0
                    ),
                ),
            ));
        }
        Err((
            sent,
            HelperError::new(
                "uncertain",
                format!(
                    "SendInput partially delivered only {sent}/{} events.",
                    inputs.len()
                ),
            ),
        ))
    }
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), HelperError> {
    send_inputs_counted(inputs).map(|_| ()).map_err(|(_, e)| e)
}

fn send_mouse(flags: MOUSE_EVENT_FLAGS, data: u32) -> Result<(), HelperError> {
    send_inputs(&[mouse_input(flags, data)])
}
fn mouse_input(flags: MOUSE_EVENT_FLAGS, data: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn keyboard_event(mut key: KEYBDINPUT, release: bool) -> INPUT {
    if release {
        key.dwFlags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: key },
    }
}

fn unicode_key_input(utf16_unit: u16, key_up: bool) -> INPUT {
    keyboard_event(
        KEYBDINPUT {
            wScan: utf16_unit,
            dwFlags: KEYEVENTF_UNICODE,
            ..Default::default()
        },
        key_up,
    )
}

fn vk_input(vk: u16, key_up: bool) -> INPUT {
    keyboard_event(
        KEYBDINPUT {
            wVk: VIRTUAL_KEY(vk),
            ..Default::default()
        },
        key_up,
    )
}

fn parse_combo(combo: &str) -> Result<Vec<u16>, HelperError> {
    combo.split('+').map(|part| parse_vk(part.trim())).collect()
}

#[test]
fn never_drop_missing_keys() {
    for invalid in ["ctrl++", "ctrl+shift++", "+a", "a+ +b"] {
        assert!(parse_combo(invalid).is_err());
    }
    assert_eq!(parse_combo("ctrl + enter").unwrap().len(), 2);
}

pub fn parse_vk(token: &str) -> Result<u16, HelperError> {
    let low = token.trim().to_lowercase();
    let vk: u16 = match low.as_str() {
        "ctrl" | "control" | "ctl" => keys::VK_CONTROL.0,
        "alt" | "option" | "opt" => keys::VK_MENU.0,
        "shift" => keys::VK_SHIFT.0,
        "win" | "windows" | "super" | "meta" | "cmd" | "command" => keys::VK_LWIN.0,
        "enter" | "return" => keys::VK_RETURN.0,
        "tab" => keys::VK_TAB.0,
        "esc" | "escape" => keys::VK_ESCAPE.0,
        "space" => keys::VK_SPACE.0,
        "backspace" | "bs" => keys::VK_BACK.0,
        "delete" | "del" => keys::VK_DELETE.0,
        "home" => keys::VK_HOME.0,
        "end" => keys::VK_END.0,
        "pageup" | "pgup" => keys::VK_PRIOR.0,
        "pagedown" | "pgdn" => keys::VK_NEXT.0,
        "left" | "arrowleft" => keys::VK_LEFT.0,
        "right" | "arrowright" => keys::VK_RIGHT.0,
        "up" | "arrowup" => keys::VK_UP.0,
        "down" | "arrowdown" => keys::VK_DOWN.0,
        "f1" => keys::VK_F1.0,
        "f2" => keys::VK_F2.0,
        "f3" => keys::VK_F3.0,
        "f4" => keys::VK_F4.0,
        "f5" => keys::VK_F5.0,
        "f6" => keys::VK_F6.0,
        "f7" => keys::VK_F7.0,
        "f8" => keys::VK_F8.0,
        "f9" => keys::VK_F9.0,
        "f10" => keys::VK_F10.0,
        "f11" => keys::VK_F11.0,
        "f12" => keys::VK_F12.0,
        s if s.len() == 1 => {
            let b = s.as_bytes()[0];
            if b.is_ascii_alphanumeric() {
                u16::from(b.to_ascii_uppercase())
            } else {
                return Err(HelperError::new(
                    "bad_request",
                    format!("Unsupported key token {token:?}."),
                ));
            }
        }
        _ => {
            return Err(HelperError::new(
                "bad_request",
                format!("Unsupported key token {token:?}."),
            ));
        }
    };
    Ok(vk)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn foreground_exposure_survives_fallback_to_background_and_refresh() {
        for exposed in [true, false] {
            let mut ctrl = InputController::new();
            ctrl.begin_batch();
            assert!(!ctrl.watch(false));
            assert_eq!(ctrl.watch(exposed), exposed);
            ctrl.latched.set(Activity::Takeover);
            let mut calls = 0;
            let cancel = AtomicBool::new(false);
            let gate = super::super::Dispatch {
                cancel: &cancel,
                activity: &|| ctrl.check_exposure(false),
            };
            let result = gate.commit(|| {
                calls += 1;
                Ok(())
            });
            assert_eq!(calls, usize::from(!exposed));
            assert_eq!(result.is_err(), exposed);
            assert_eq!(
                ctrl.watch(false) && ctrl.ensure_not_taken_over().is_err(),
                exposed
            );
            ctrl.begin_batch();
            assert!(!ctrl.watch(false));
        }
    }

    #[test]
    fn follow_up_inherits_scope_and_can_only_promote_it() {
        for (action, during, conflict) in [
            (false, false, false),
            (false, true, true),
            (true, false, true),
        ] {
            let mut ctrl = InputController::new();
            ctrl.simulate_input(0, 0, 100);
            ctrl.begin_batch();
            ctrl.watch(action);
            ctrl.check_exposure(during).unwrap();
            // A later observation of background cannot erase an earlier exposure.
            ctrl.latched.set(Activity::Takeover);
            assert_eq!(ctrl.check_exposure(false).is_err(), conflict);
            ctrl.begin_batch();
            assert!(!ctrl.watch(false));
        }
    }

    #[test]
    fn delayed_focus_change_during_refresh_vetoes_a_provisional_tick() {
        let ctrl = InputController::new();
        ctrl.last_input_tick.set(Some(110));
        assert_eq!(
            ctrl.check_tick(Some(111), Readback::BeforeRefresh, || true),
            Activity::Clear
        );
        assert_eq!(
            ctrl.check_tick(Some(111), Readback::AfterRefresh, || false),
            Activity::Takeover
        );
        assert_eq!(ctrl.last_input_tick.get(), Some(110));
        assert_eq!(
            ctrl.ensure_not_taken_over().unwrap_err().code,
            "human_takeover"
        );
    }

    #[test]
    fn passive_follow_up_starts_frame_protection_at_publication() {
        for (during_action, during_capture, at_publication) in [
            (false, false, false),
            (true, false, false),
            (false, true, false),
            (false, false, true),
        ] {
            let mut ctrl = InputController::new();
            ctrl.simulate_input(200, 100, 100);
            ctrl.begin_batch();
            ctrl.watch(during_action);
            ctrl.watch(during_capture);
            ctrl.simulate_input(300, 100, 150);
            let result = ctrl.finish_follow_up(|| at_publication, true);
            if during_action || during_capture || at_publication {
                assert_eq!(result.unwrap_err().code, "human_takeover");
                continue;
            }
            result.unwrap();
            let cancel = AtomicBool::new(false);
            let mut writes = 0;
            ctrl.guarded(&cancel, || {
                writes += 1;
                Ok(())
            })
            .unwrap();
            // A new displacement relative to the published frame blocks the next write.
            ctrl.simulate_input(400, 100, 150);
            let err = ctrl
                .guarded(&cancel, || {
                    writes += 1;
                    Ok(())
                })
                .unwrap_err();
            assert_eq!(err.code, "human_takeover");
            assert_eq!(writes, 1);
        }
    }

    #[test]
    fn failed_capture_cannot_rebase_and_new_keyboard_activity_after_publication_is_strict() {
        for published in [false, true] {
            let mut ctrl = InputController::new();
            ctrl.simulate_input(200, 100, 100);
            ctrl.begin_batch();
            ctrl.simulate_input(200, 100, 150);
            ctrl.finish_follow_up(|| false, published).unwrap();
            assert_eq!(
                ctrl.last_input_tick.get(),
                Some(if published { 150 } else { 100 })
            );
            ctrl.simulate_input(200, 100, 151);
            assert_eq!(
                ctrl.ensure_not_taken_over().unwrap_err().code,
                "human_takeover"
            );
        }
    }

    #[test]
    fn follow_up_only_accepts_the_exact_acknowledged_tick() {
        let ctrl = InputController::new();
        ctrl.last_input_tick.set(Some(110));
        let clock = std::cell::Cell::new(111);
        assert_eq!(
            ctrl.check_tick(Some(111), Readback::BeforeRefresh, || true),
            Activity::Clear
        );
        assert_eq!(
            ctrl.check_tick(Some(clock.get()), Readback::AfterRefresh, || {
                clock.set(112);
                true
            }),
            Activity::Clear
        );
        assert_eq!(
            ctrl.check_tick(Some(111), Readback::Strict, || panic!(
                "already acknowledged"
            )),
            Activity::Clear
        );
        assert_eq!(
            ctrl.check_tick(Some(clock.get()), Readback::Strict, || false),
            Activity::Takeover
        );
        assert_eq!(
            ctrl.ensure_not_taken_over().unwrap_err().code,
            "human_takeover"
        );
        assert_eq!(ctrl.last_input_tick.get(), Some(111));
    }

    #[test]
    fn sampling_failure_preserves_baseline_and_unverified_state_blocks_writes() {
        let cancel = AtomicBool::new(false);

        // Single-read failure during passive follow-up preserves the prior valid field.
        for (publish_sample, after_user) in [
            ((Some((0, 0)), None), (Some((0, 0)), Some(300))),
            ((None, Some(100)), (Some((220, 0)), Some(100))),
        ] {
            let mut ctrl = InputController::new();
            ctrl.simulate_input(0, 0, 100);
            ctrl.begin_batch();
            ctrl.simulate_sample(publish_sample.0, publish_sample.1);
            ctrl.finish_follow_up(|| false, true).unwrap();
            ctrl.simulate_sample(after_user.0, after_user.1);
            let mut writes = 0;
            let err = ctrl
                .guarded(&cancel, || {
                    writes += 1;
                    Ok(())
                })
                .unwrap_err();
            assert_eq!(err.code, "human_takeover");
            assert_eq!(writes, 0);
        }

        // Without any trusted prior baseline, writes stay blocked until a valid sample arrives.
        for missing in [(None, Some(100)), (Some((0, 0)), None), (None, None)] {
            let mut ctrl = InputController::new();
            ctrl.simulate_sample(missing.0, missing.1);
            ctrl.begin_batch();
            ctrl.finish_follow_up(|| false, true).unwrap();
            ctrl.simulate_sample(Some((0, 0)), Some(100));
            let mut writes = 0;
            let err = ctrl
                .guarded(&cancel, || {
                    writes += 1;
                    Ok(())
                })
                .unwrap_err();
            assert_eq!(err.code, "unavailable");
            assert_eq!(writes, 0);

            // Once a valid sample establishes the missing baseline, writes are allowed again.
            ctrl.finish_follow_up(|| false, true).unwrap();
            ctrl.guarded(&cancel, || {
                writes += 1;
                Ok(())
            })
            .unwrap();
            assert_eq!(writes, 1);
        }

        // A live sampling failure blocks writes without falsely latching human_takeover,
        // while positive takeover on the other readable signal still wins immediately.
        {
            let mut ctrl = InputController::new();
            ctrl.simulate_input(0, 0, 100);
            ctrl.begin_batch();
            let mut writes = 0;
            for transient in [(Some((0, 0)), None), (None, Some(100))] {
                ctrl.simulate_sample(transient.0, transient.1);
                let err = ctrl
                    .guarded(&cancel, || {
                        writes += 1;
                        Ok(())
                    })
                    .unwrap_err();
                assert_eq!(err.code, "unavailable");
                assert_eq!(writes, 0);
            }
            // Recovering with unchanged input allows the write (not falsely latched).
            ctrl.simulate_input(0, 0, 100);
            ctrl.guarded(&cancel, || {
                writes += 1;
                Ok(())
            })
            .unwrap();
            assert_eq!(writes, 1);

            for positive in [(Some((220, 0)), None), (None, Some(300))] {
                let mut ctrl = InputController::new();
                ctrl.simulate_input(0, 0, 100);
                ctrl.begin_batch();
                ctrl.simulate_sample(positive.0, positive.1);
                let mut writes = 0;
                let err = ctrl
                    .guarded(&cancel, || {
                        writes += 1;
                        Ok(())
                    })
                    .unwrap_err();
                assert_eq!(err.code, "human_takeover");
                assert_eq!(writes, 0);
            }
        }

        // Synthetic HID state updates also preserve the last valid tick when GetLastInputInfo fails.
        {
            let mut ctrl = InputController::new();
            ctrl.simulate_input(0, 0, 100);
            ctrl.begin_batch();
            ctrl.simulate_sample(Some((0, 0)), None);
            ctrl.record_synthetic_state();
            ctrl.simulate_input(0, 0, 300);
            assert_eq!(
                ctrl.ensure_not_taken_over().unwrap_err().code,
                "human_takeover"
            );
        }

        // A valid tick of 0 (49.7-day wraparound) is still a real baseline, never a disabled check.
        {
            let mut ctrl = InputController::new();
            ctrl.simulate_input(0, 0, 0);
            ctrl.begin_batch();
            ctrl.simulate_input(0, 0, 1);
            assert_eq!(
                ctrl.ensure_not_taken_over().unwrap_err().code,
                "human_takeover"
            );
        }

        // During AfterRefresh, an unreadable cursor withholds acknowledging the tick and does not latch takeover.
        {
            let mut ctrl = InputController::new();
            ctrl.simulate_input(0, 0, 110);
            ctrl.begin_batch();
            ctrl.simulate_sample(None, Some(111));
            assert_eq!(
                ctrl.check_activity_with(Readback::AfterRefresh, || true),
                Activity::Unavailable
            );
            assert_eq!(ctrl.last_input_tick.get(), Some(110));
            assert_eq!(ctrl.latched.get(), Activity::Clear);
            assert_eq!(
                ctrl.check_activity_with(Readback::AfterRefresh, || false),
                Activity::Takeover
            );
            assert_eq!(ctrl.latched.get(), Activity::Takeover);
        }
    }

    #[test]
    fn non_motion_events_never_authorize_a_new_pointer_location() {
        let mut input = InputController::new();
        input.begin_batch();
        let expected = Some((-100_000, -100_000));
        input.last_known_cursor = expected;
        input.record_synthetic_state();
        assert_eq!(input.last_known_cursor, expected);
        input.held_vks.push(keys::VK_CONTROL.0);
        input
            .release_with(
                |_| Activity::Clear,
                |_| Ok(()),
                InputController::record_synthetic_state,
            )
            .unwrap();
        assert_eq!(input.last_known_cursor, expected);
        if get_cursor_pos().is_some() {
            assert_eq!(
                input.ensure_not_taken_over().unwrap_err().code,
                "human_takeover"
            );
            // Returning to the original pointer location cannot undo a conflict.
            input.last_known_cursor = get_cursor_pos();
            input.record_synthetic_state();
            assert_eq!(
                input.ensure_not_taken_over().unwrap_err().code,
                "human_takeover"
            );
        }
    }

    #[test]
    fn key_release_preserves_the_encoding_and_identity() {
        for up in [false, true] {
            let release = if up {
                KEYEVENTF_KEYUP
            } else {
                Default::default()
            };
            for (event, vk, scan, flags) in [
                (
                    vk_input(keys::VK_CONTROL.0, up),
                    keys::VK_CONTROL.0,
                    0,
                    release,
                ),
                (
                    unicode_key_input(0xd83d, up),
                    0,
                    0xd83d,
                    KEYEVENTF_UNICODE | release,
                ),
            ] {
                assert_eq!(event.r#type, INPUT_KEYBOARD);
                let k = unsafe { event.Anonymous.ki };
                assert_eq!((k.wVk.0, k.wScan, k.dwFlags), (vk, scan, flags));
            }
        }
    }

    #[test]
    fn activity_preempts_success_and_failure_before_and_after_dispatch() {
        use std::cell::Cell;
        let cancel = AtomicBool::new(false);
        for sent in [false, true] {
            for failure in [false, true] {
                let moved = Cell::new(false);
                let result = guarded_check(
                    || {
                        if moved.get() {
                            Err(HelperError::new("human_takeover", "input"))
                        } else {
                            Ok(())
                        }
                    },
                    &cancel,
                    || {
                        moved.set(true);
                        if failure {
                            Err(HelperError::new("stale_ref", "lost focus"))
                        } else {
                            Ok(())
                        }
                    },
                );
                let error = result.unwrap_err();
                let error = if sent { mark_uncertain(error) } else { error };
                assert_eq!(
                    error.code,
                    if sent {
                        "uncertain_human_takeover"
                    } else {
                        "human_takeover"
                    }
                );
            }
        }
    }

    #[test]
    fn os_modifier_aliases_all_map_to_vk_lwin() {
        for alias in ["win", "windows", "super", "meta", "cmd", "command"] {
            assert_eq!(parse_vk(alias).unwrap(), keys::VK_LWIN.0, "alias={alias}");
        }
        assert!(parse_vk("not_a_key").is_err());
    }

    #[test]
    fn utf16_chunking_never_splits_surrogate_pairs() {
        // 7 ASCII units + 1 astral emoji (2 UTF-16 units) = 9 units; boundary at 8 falls inside the pair.
        let text = "abcdefg😀Z";
        let units: Vec<u16> = text.encode_utf16().collect();
        let chunks = chunk_utf16_units(&units, 8);
        assert_eq!(chunks.len(), 2);
        assert_eq!(String::from_utf16(chunks[0]).unwrap(), "abcdefg");
        assert_eq!(String::from_utf16(chunks[1]).unwrap(), "😀Z");

        // Odd chunk limit with consecutive emojis still preserves every pair.
        let emojis: Vec<u16> = "😀🧭🎉".encode_utf16().collect();
        let odd_chunks = chunk_utf16_units(&emojis, 3);
        let rebuilt: String = odd_chunks
            .iter()
            .map(|c| String::from_utf16(c).expect("every chunk must be valid UTF-16"))
            .collect();
        assert_eq!(rebuilt, "😀🧭🎉");
    }

    #[test]
    fn unpaired_unicode_unit_detects_odd_partial_send_prefix() {
        let chunk = [0x0041u16, 0x4E2Du16, 0x0042u16];
        assert_eq!(unpaired_unicode_unit(&chunk, 0), None);
        assert_eq!(unpaired_unicode_unit(&chunk, 1), Some(0x0041));
        assert_eq!(unpaired_unicode_unit(&chunk, 2), None);
        assert_eq!(unpaired_unicode_unit(&chunk, 3), Some(0x4E2D));
        assert_eq!(unpaired_unicode_unit(&chunk, 6), None);
    }

    #[test]
    fn verified_click_catches_hover_shift_mid_double_click_shift_and_passes_stable_control() {
        use std::cell::{Cell, RefCell};
        use std::rc::Rc;

        struct MockClickOps {
            control_under_cursor: Rc<RefCell<&'static str>>,
            hover_shifts_to: Option<&'static str>,
            click1_shifts_to: Option<&'static str>,
            cancel_during_sleep: bool,
            press_count: usize,
            moves: usize,
            cancel_flag: Rc<AtomicBool>,
        }

        impl ClickOps for MockClickOps {
            fn move_cursor(&mut self) -> Result<(), HelperError> {
                self.moves += 1;
                if let Some(next) = self.hover_shifts_to {
                    *self.control_under_cursor.borrow_mut() = next;
                }
                Ok(())
            }

            fn ensure_not_taken_over(&self) -> Result<(), HelperError> {
                Ok(())
            }

            fn check_destination(&self) -> Result<(), HelperError> {
                Ok(())
            }

            fn dispatch_click(&mut self, _sent_prior: bool) -> Result<(), HelperError> {
                self.press_count += 1;
                if self.press_count == 1
                    && let Some(next) = self.click1_shifts_to
                {
                    *self.control_under_cursor.borrow_mut() = next;
                }
                Ok(())
            }

            fn sleep_between(&mut self) -> bool {
                if self.cancel_during_sleep {
                    self.cancel_flag
                        .store(true, std::sync::atomic::Ordering::SeqCst);
                    return true;
                }
                false
            }
        }

        // (a) Hover (move_cursor) triggers layout shift -> 0 clicks sent, returns stale_ref.
        let hovered = Rc::new(RefCell::new("target"));
        let cancel_a = Rc::new(AtomicBool::new(false));
        let mut ops_a = MockClickOps {
            control_under_cursor: Rc::clone(&hovered),
            hover_shifts_to: Some("other_control"),
            click1_shifts_to: None,
            cancel_during_sleep: false,
            press_count: 0,
            moves: 0,
            cancel_flag: Rc::clone(&cancel_a),
        };
        let err_a = run_verified_click(&mut ops_a, false, &cancel_a, || {
            if *hovered.borrow() == "target" {
                Ok(())
            } else {
                Err(HelperError::new(
                    "stale_ref",
                    "hover shifted another control under cursor",
                ))
            }
        })
        .unwrap_err();
        assert_eq!(ops_a.moves, 1);
        assert_eq!(ops_a.press_count, 0);
        assert_eq!(err_a.code, "stale_ref");

        // (b) double_click: click 1 hits item 2, list shifts item 3 under cursor before click 2
        //     -> click 2 is NOT sent (press_count == 1) and returns uncertain.
        let active_item = Rc::new(RefCell::new("item_2"));
        let cancel_b = Rc::new(AtomicBool::new(false));
        let verify_calls = Cell::new(0usize);
        let mut ops_b = MockClickOps {
            control_under_cursor: Rc::clone(&active_item),
            hover_shifts_to: None,
            click1_shifts_to: Some("item_3"),
            cancel_during_sleep: false,
            press_count: 0,
            moves: 0,
            cancel_flag: Rc::clone(&cancel_b),
        };
        let err_b = run_verified_click(&mut ops_b, true, &cancel_b, || {
            verify_calls.set(verify_calls.get() + 1);
            if *active_item.borrow() == "item_2" {
                Ok(())
            } else {
                Err(HelperError::new(
                    "stale_ref",
                    "item_3 shifted under cursor after click 1",
                ))
            }
        })
        .unwrap_err();
        assert_eq!(verify_calls.get(), 2);
        assert_eq!(ops_b.press_count, 1);
        assert_eq!(err_b.code, "uncertain");

        // (b2) double_click cancelled during 45ms sleep between click 1 and click 2 -> 1 click, uncertain.
        let stable_cancel = Rc::new(RefCell::new("item_2"));
        let cancel_b2 = Rc::new(AtomicBool::new(false));
        let mut ops_b2 = MockClickOps {
            control_under_cursor: Rc::clone(&stable_cancel),
            hover_shifts_to: None,
            click1_shifts_to: None,
            cancel_during_sleep: true,
            press_count: 0,
            moves: 0,
            cancel_flag: Rc::clone(&cancel_b2),
        };
        let err_b2 = run_verified_click(&mut ops_b2, true, &cancel_b2, || Ok(())).unwrap_err();
        assert_eq!(ops_b2.press_count, 1);
        assert_eq!(err_b2.code, "uncertain");

        // (c) Stable layout control -> double_click verifies before both clicks and sends both cleanly (Ok).
        let stable = Rc::new(RefCell::new("item_2"));
        let cancel_c = Rc::new(AtomicBool::new(false));
        let verify_c = Cell::new(0usize);
        let mut ops_c = MockClickOps {
            control_under_cursor: Rc::clone(&stable),
            hover_shifts_to: None,
            click1_shifts_to: None,
            cancel_during_sleep: false,
            press_count: 0,
            moves: 0,
            cancel_flag: Rc::clone(&cancel_c),
        };
        run_verified_click(&mut ops_c, true, &cancel_c, || {
            verify_c.set(verify_c.get() + 1);
            if *stable.borrow() == "item_2" {
                Ok(())
            } else {
                Err(HelperError::new("stale_ref", "shifted"))
            }
        })
        .unwrap();
        assert_eq!(verify_c.get(), 2);
        assert_eq!(ops_c.press_count, 2);
    }

    #[test]
    fn verified_click_aborts_before_dispatch_on_takeover_or_destination_change_during_verify() {
        use std::cell::Cell;
        use std::rc::Rc;

        struct MidVerifyOps {
            taken_over: Rc<Cell<bool>>,
            dest_lost: Rc<Cell<bool>>,
            press_count: usize,
        }

        impl ClickOps for MidVerifyOps {
            fn move_cursor(&mut self) -> Result<(), HelperError> {
                Ok(())
            }

            fn ensure_not_taken_over(&self) -> Result<(), HelperError> {
                if self.taken_over.get() {
                    return Err(HelperError::new("human_takeover", "user moved mouse"));
                }
                Ok(())
            }

            fn check_destination(&self) -> Result<(), HelperError> {
                if self.dest_lost.get() {
                    return Err(HelperError::new("occluded", "focus or cursor shifted"));
                }
                Ok(())
            }

            fn dispatch_click(&mut self, _sent_prior: bool) -> Result<(), HelperError> {
                self.press_count += 1;
                Ok(())
            }

            fn sleep_between(&mut self) -> bool {
                false
            }
        }

        // 1. Human takeover happens DURING verify_target on click 1 -> 0 presses, human_takeover.
        let taken = Rc::new(Cell::new(false));
        let lost = Rc::new(Cell::new(false));
        let mut ops1 = MidVerifyOps {
            taken_over: Rc::clone(&taken),
            dest_lost: Rc::clone(&lost),
            press_count: 0,
        };
        let cancel = AtomicBool::new(false);
        let err1 = run_verified_click(&mut ops1, false, &cancel, || {
            taken.set(true);
            Err(HelperError::new("stale_ref", "target moved"))
        })
        .unwrap_err();
        assert_eq!(ops1.press_count, 0);
        assert_eq!(err1.code, "human_takeover");

        // 2. Cursor/foreground shift happens DURING verify_target on click 1 -> 0 presses, occluded.
        let taken2 = Rc::new(Cell::new(false));
        let lost2 = Rc::new(Cell::new(false));
        let mut ops2 = MidVerifyOps {
            taken_over: Rc::clone(&taken2),
            dest_lost: Rc::clone(&lost2),
            press_count: 0,
        };
        let err2 = run_verified_click(&mut ops2, false, &cancel, || {
            lost2.set(true);
            Ok(())
        })
        .unwrap_err();
        assert_eq!(ops2.press_count, 0);
        assert_eq!(err2.code, "occluded");

        // 3. Focus/cursor shift happens DURING verify_target on click 2 of double_click -> 1 press, uncertain.
        let taken3 = Rc::new(Cell::new(false));
        let lost3 = Rc::new(Cell::new(false));
        let mut ops3 = MidVerifyOps {
            taken_over: Rc::clone(&taken3),
            dest_lost: Rc::clone(&lost3),
            press_count: 0,
        };
        let calls = Cell::new(0usize);
        let err3 = run_verified_click(&mut ops3, true, &cancel, || {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                lost3.set(true);
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(ops3.press_count, 1);
        assert_eq!(err3.code, "uncertain");

        let ops3_taken = Rc::clone(&ops3.taken_over);
        ops3.press_count = 0;
        lost3.set(false);
        calls.set(0);
        let err = run_verified_click(&mut ops3, true, &cancel, || {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                ops3_taken.set(true);
                return Err(HelperError::new("stale_ref", "target moved"));
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(ops3.press_count, 1);
        assert_eq!(err.code, "uncertain_human_takeover");
    }

    #[test]
    fn double_click_deadline_includes_validation_and_first_release() {
        use std::cell::Cell;
        struct Timed<'a> {
            clock: &'a Cell<Instant>,
            presses: usize,
        }
        impl ClickOps for Timed<'_> {
            fn move_cursor(&mut self) -> Result<(), HelperError> {
                Ok(())
            }
            fn ensure_not_taken_over(&self) -> Result<(), HelperError> {
                Ok(())
            }
            fn check_destination(&self) -> Result<(), HelperError> {
                Ok(())
            }
            fn dispatch_click(&mut self, _: bool) -> Result<(), HelperError> {
                self.presses += 1;
                self.clock.set(self.clock.get() + Duration::from_millis(5));
                Ok(())
            }
            fn sleep_between(&mut self) -> bool {
                self.clock.set(self.clock.get() + Duration::from_millis(45));
                false
            }
            fn now(&self) -> Instant {
                self.clock.get()
            }
            fn double_click_interval(&self) -> Duration {
                Duration::from_millis(500)
            }
        }
        for delay in [0, 449, 450, 550] {
            let clock = Cell::new(Instant::now());
            let mut ops = Timed {
                clock: &clock,
                presses: 0,
            };
            let mut calls = 0;
            let res = run_verified_click(&mut ops, true, &AtomicBool::new(false), || {
                calls += 1;
                clock.set(clock.get() + Duration::from_millis(delay));
                Ok(())
            });
            assert_eq!(calls, 2);
            if delay < 450 {
                assert!(res.is_ok());
                assert_eq!(ops.presses, 2);
            } else {
                assert_eq!(res.unwrap_err().code, "uncertain");
                assert_eq!(ops.presses, 1);
            }
        }
    }
}

#[test]
fn cleanup_accounts_for_its_own_events_without_erasing_prior_takeover() {
    for mouse in [false, true] {
        for user in [false, true] {
            let mut ctrl = InputController::new();
            ctrl.last_input_tick.set(Some(60));
            if mouse {
                ctrl.held_left_mouse = true;
            } else {
                ctrl.held_vks.push(0x11);
            }
            let mut count = 0;
            ctrl.release_with(
                |c| {
                    if user || c.last_input_tick.get() != Some(60) {
                        Activity::Takeover
                    } else {
                        Activity::Clear
                    }
                },
                |_| {
                    count += 1;
                    Ok(())
                },
                |c| c.last_input_tick.set(Some(110)),
            )
            .unwrap();
            assert_eq!(count, 1);
            assert!(!ctrl.has_held_inputs());
            assert_eq!(ctrl.last_input_tick.get(), Some(110));
            assert_eq!(ctrl.latched.get() == Activity::Takeover, user);
        }
    }
}

#[test]
fn guarded_check_preserves_confirmed_takeover_over_post_sampling_failure() {
    use std::cell::Cell;
    let cancel = AtomicBool::new(false);
    let calls = Cell::new(0usize);
    let err = guarded_check::<()>(
        || {
            let n = calls.get();
            calls.set(n + 1);
            if n == 0 {
                Ok(())
            } else {
                Err(HelperError::new("unavailable", "sample failed"))
            }
        },
        &cancel,
        || {
            Err(HelperError::new(
                "human_takeover",
                "user input during focus",
            ))
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "human_takeover");
}

#[test]
fn unverified_input_before_key_release_releases_all_keys_and_stops_clear_and_type() {
    // 1. Ctrl+A presses Ctrl then A; user presses a key and only the read before releasing A fails.
    // All held keys must still be released, and neither Backspace nor "X" may be sent.
    for (pre_release_a, pre_release_ctrl, expected_code) in [
        (None, Some(210), "uncertain"),
        (Some(200), Some(210), "uncertain_human_takeover"),
        (None, Some(250), "uncertain_human_takeover"),
    ] {
        let cancel = AtomicBool::new(false);
        let mut ctrl = InputController::new();
        ctrl.simulate_sequence([
            (Some((0, 0)), Some(100)),        // begin_batch
            (Some((0, 0)), Some(100)),        // send_key_combo("ctrl+a") pre-check
            (Some((0, 0)), Some(100)),        // guarded(target.verify) pre for Ctrl
            (Some((0, 0)), Some(100)),        // guarded(target.verify) post for Ctrl
            (Some((0, 0)), Some(110)),        // record_synthetic_state after Ctrl down
            (Some((0, 0)), Some(110)),        // idx>0 ensure_not_taken_over before A
            (Some((0, 0)), Some(110)),        // guarded(target.verify) pre for A
            (Some((0, 0)), Some(110)),        // guarded(target.verify) post for A
            (Some((0, 0)), Some(120)),        // record_synthetic_state after A down
            (Some((0, 0)), pre_release_a),    // release_with pre-check before A up
            (Some((0, 0)), Some(210)),        // record_synthetic_state after A up
            (Some((0, 0)), pre_release_ctrl), // release_with pre-check before Ctrl up
            (Some((0, 0)), Some(220)),        // record_synthetic_state after Ctrl up
            (Some((0, 0)), Some(220)),        // post-release check / next step check
            (Some((0, 0)), Some(220)),        // safety extra
            (Some((0, 0)), Some(220)),        // safety extra
        ]);
        ctrl.begin_batch();
        let mut sent_vks: Vec<(u16, bool)> = Vec::new();
        let mut typed_x = false;
        let res = (|| -> Result<(), HelperError> {
            super::clear_field(&cancel, |combo| {
                ctrl.send_key_combo_with(
                    combo,
                    &cancel,
                    || Ok(()),
                    |event| {
                        let k = unsafe { event.Anonymous.ki };
                        let is_up = (k.dwFlags & KEYEVENTF_KEYUP) == KEYEVENTF_KEYUP;
                        sent_vks.push((k.wVk.0, is_up));
                        Ok(())
                    },
                )
            })?;
            ctrl.ensure_not_taken_over()?;
            typed_x = true;
            Ok(())
        })();
        assert!(!ctrl.has_held_inputs(), "no keys may remain held");
        assert_eq!(
            sent_vks,
            vec![
                (keys::VK_CONTROL.0, false),
                (u16::from(b'A'), false),
                (u16::from(b'A'), true),
                (keys::VK_CONTROL.0, true),
            ],
            "must release A and Ctrl without sending Backspace"
        );
        assert!(!typed_x, "must not proceed to type X");
        assert_eq!(res.unwrap_err().code, expected_code);
    }
}

#[test]
fn coordinate_double_click_verifies_frame_geometry_before_every_press() {
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    use crate::protocol::{Bounds, WindowInfo};

    let make_window = |x: i32, dpi: u32| WindowInfo {
        window_id: "w:100:2a:17".into(),
        app_id: "demo".into(),
        pid: 42,
        dpi,
        bounds: Some(Bounds {
            x,
            y: 100,
            width: 300,
            height: 200,
        }),
        ..Default::default()
    };
    let frame_window = make_window(100, 96);

    struct CoordClickOps {
        live: Rc<RefCell<WindowInfo>>,
        shift_on_hover: Option<WindowInfo>,
        shift_after_first: Option<WindowInfo>,
        presses: usize,
        moves: usize,
    }

    impl ClickOps for CoordClickOps {
        fn move_cursor(&mut self) -> Result<(), HelperError> {
            self.moves += 1;
            if let Some(next) = self.shift_on_hover.clone() {
                *self.live.borrow_mut() = next;
            }
            Ok(())
        }
        fn ensure_not_taken_over(&self) -> Result<(), HelperError> {
            Ok(())
        }
        fn check_destination(&self) -> Result<(), HelperError> {
            Ok(())
        }
        fn dispatch_click(&mut self, _: bool) -> Result<(), HelperError> {
            self.presses += 1;
            if self.presses == 1
                && let Some(next) = self.shift_after_first.clone()
            {
                *self.live.borrow_mut() = next;
            }
            Ok(())
        }
        fn sleep_between(&mut self) -> bool {
            false
        }
    }

    let cancel = AtomicBool::new(false);

    // 1. Window shifts right by 70 px on hover (2x crop point at screen x=200 shifts inside window): 0 presses, stale_ref.
    let live_hover = Rc::new(RefCell::new(frame_window.clone()));
    let mut ops_hover = CoordClickOps {
        live: Rc::clone(&live_hover),
        shift_on_hover: Some(make_window(170, 96)),
        shift_after_first: None,
        presses: 0,
        moves: 0,
    };
    let err = run_verified_click(&mut ops_hover, true, &cancel, || {
        super::target::verify(Some(&frame_window), "w:100:2a:17", &live_hover.borrow())
    })
    .unwrap_err();
    assert_eq!(ops_hover.moves, 1);
    assert_eq!(ops_hover.presses, 0);
    assert_eq!(err.code, "stale_ref");

    // 2. Window shifts right by 70 px after press 1: only 1 press sent, returns uncertain.
    let live_shift = Rc::new(RefCell::new(frame_window.clone()));
    let mut ops_shift = CoordClickOps {
        live: Rc::clone(&live_shift),
        shift_on_hover: None,
        shift_after_first: Some(make_window(170, 96)),
        presses: 0,
        moves: 0,
    };
    let verify_calls = Cell::new(0usize);
    let err = run_verified_click(&mut ops_shift, true, &cancel, || {
        verify_calls.set(verify_calls.get() + 1);
        super::target::verify(Some(&frame_window), "w:100:2a:17", &live_shift.borrow())
    })
    .unwrap_err();
    assert_eq!(verify_calls.get(), 2);
    assert_eq!(ops_shift.presses, 1);
    assert_eq!(err.code, "uncertain");

    // 3. DPI change after press 1 also stops press 2 with uncertain.
    let live_dpi = Rc::new(RefCell::new(frame_window.clone()));
    let mut ops_dpi = CoordClickOps {
        live: Rc::clone(&live_dpi),
        shift_on_hover: None,
        shift_after_first: Some(make_window(100, 144)),
        presses: 0,
        moves: 0,
    };
    let err = run_verified_click(&mut ops_dpi, true, &cancel, || {
        super::target::verify(Some(&frame_window), "w:100:2a:17", &live_dpi.borrow())
    })
    .unwrap_err();
    assert_eq!(ops_dpi.presses, 1);
    assert_eq!(err.code, "uncertain");

    // 4. Stable bounds & DPI: both presses are delivered cleanly.
    let live_stable = Rc::new(RefCell::new(frame_window.clone()));
    let mut ops_stable = CoordClickOps {
        live: Rc::clone(&live_stable),
        shift_on_hover: None,
        shift_after_first: None,
        presses: 0,
        moves: 0,
    };
    run_verified_click(&mut ops_stable, true, &cancel, || {
        super::target::verify(Some(&frame_window), "w:100:2a:17", &live_stable.borrow())
    })
    .unwrap();
    assert_eq!(ops_stable.presses, 2);
}

#[test]
fn coordinate_drag_verifies_frame_geometry_across_moves_and_before_release() {
    use std::cell::RefCell;
    use std::rc::Rc;

    use crate::protocol::{Bounds, WindowInfo};

    let make_window = |x: i32, dpi: u32| WindowInfo {
        window_id: "w:100:2a:17".into(),
        app_id: "demo".into(),
        pid: 42,
        dpi,
        bounds: Some(Bounds {
            x,
            y: 100,
            width: 300,
            height: 200,
        }),
        ..Default::default()
    };
    let frame_window = make_window(100, 96);

    #[derive(Clone)]
    enum Mutation {
        None,
        OnHover(WindowInfo),
        OnMoveToX(i32, WindowInfo),
        OnFinalWait(WindowInfo),
    }

    struct SimDragOps {
        live: Rc<RefCell<WindowInfo>>,
        mutation: Mutation,
        presses: usize,
        releases: usize,
        moved_after_press: Vec<(i32, i32)>,
        sleeps: usize,
    }

    impl DragOps for SimDragOps {
        fn move_cursor(&mut self, point: (i32, i32)) -> Result<(), HelperError> {
            if self.presses == 0 {
                if let Mutation::OnHover(next) = &self.mutation {
                    *self.live.borrow_mut() = next.clone();
                }
            } else {
                self.moved_after_press.push(point);
                if let Mutation::OnMoveToX(trigger_x, next) = &self.mutation
                    && point.0 == *trigger_x
                {
                    *self.live.borrow_mut() = next.clone();
                }
            }
            Ok(())
        }
        fn check_interrupted(&self) -> Result<(), HelperError> {
            Ok(())
        }
        fn guarded_check(
            &self,
            check: impl FnOnce() -> Result<(), HelperError>,
        ) -> Result<(), HelperError> {
            check()
        }
        fn check_destination(&self, _point: (i32, i32)) -> Result<(), HelperError> {
            Ok(())
        }
        fn press_left(&mut self) -> Result<(), HelperError> {
            self.presses += 1;
            Ok(())
        }
        fn release_held_inputs(&mut self) -> Result<(), HelperError> {
            self.releases += 1;
            Ok(())
        }
        fn latched_activity(&self) -> Result<(), HelperError> {
            Ok(())
        }
        fn sleep_step(&mut self) -> bool {
            self.sleeps += 1;
            if self.sleeps == 8
                && let Mutation::OnFinalWait(next) = &self.mutation
            {
                *self.live.borrow_mut() = next.clone();
            }
            false
        }
    }

    let cancel = AtomicBool::new(false);
    let run_case = |mutation: Mutation| {
        let live = Rc::new(RefCell::new(frame_window.clone()));
        let mut ops = SimDragOps {
            live: Rc::clone(&live),
            mutation,
            presses: 0,
            releases: 0,
            moved_after_press: Vec::new(),
            sleeps: 0,
        };
        let res = run_verified_drag(
            &mut ops,
            (200, 150),
            (280, 150),
            &cancel,
            || Ok(()),
            |_pt| super::target::verify(Some(&frame_window), "w:100:2a:17", &live.borrow()),
        );
        (res, ops)
    };

    // 1. Window shifts before press: 0 presses, 0 releases, stale_ref.
    let (res, ops) = run_case(Mutation::OnHover(make_window(150, 96)));
    assert_eq!(res.unwrap_err().code, "stale_ref");
    assert_eq!(ops.presses, 0);
    assert_eq!(ops.releases, 0);

    // 2. Window shifts right 50 px at step 2 (x=220): stops moving, releases button, returns uncertain.
    let (res, ops) = run_case(Mutation::OnMoveToX(220, make_window(150, 96)));
    let err = res.unwrap_err();
    assert_eq!(err.code, "uncertain");
    assert!(err.message.contains("drop location"));
    assert_eq!(ops.presses, 1);
    assert_eq!(ops.releases, 1);
    assert_eq!(ops.moved_after_press, vec![(210, 150), (220, 150)]);

    // 3. DPI changes mid-drag at step 2: stops moving, releases button, returns uncertain.
    let (res, ops) = run_case(Mutation::OnMoveToX(220, make_window(100, 144)));
    assert_eq!(res.unwrap_err().code, "uncertain");
    assert_eq!(ops.presses, 1);
    assert_eq!(ops.releases, 1);
    assert_eq!(ops.moved_after_press, vec![(210, 150), (220, 150)]);

    // 4. Window shifts during final 12 ms wait before release: still releases button and returns uncertain.
    let (res, ops) = run_case(Mutation::OnFinalWait(make_window(150, 96)));
    let err = res.unwrap_err();
    assert_eq!(err.code, "uncertain");
    assert!(err.message.contains("drop location"));
    assert_eq!(ops.presses, 1);
    assert_eq!(ops.releases, 1);
    assert_eq!(ops.moved_after_press.len(), 8);

    // 5. Stable window geometry and DPI: completes all 8 steps and releases cleanly.
    let (res, ops) = run_case(Mutation::None);
    res.unwrap();
    assert_eq!(ops.presses, 1);
    assert_eq!(ops.releases, 1);
    assert_eq!(ops.moved_after_press.len(), 8);
    assert_eq!(ops.moved_after_press.last(), Some(&(280, 150)));

    // 6. Start-region re-check runs once after move_cursor(from) and before press_left, never on mid/end points.
    let hovered = Rc::new(std::cell::Cell::new(false));
    let start_checks = Rc::new(std::cell::Cell::new(0usize));
    struct StartRecheckOps {
        hovered: Rc<std::cell::Cell<bool>>,
        presses: usize,
        releases: usize,
    }
    impl DragOps for StartRecheckOps {
        fn move_cursor(&mut self, _point: (i32, i32)) -> Result<(), HelperError> {
            self.hovered.set(true);
            Ok(())
        }
        fn check_interrupted(&self) -> Result<(), HelperError> {
            Ok(())
        }
        fn guarded_check(
            &self,
            check: impl FnOnce() -> Result<(), HelperError>,
        ) -> Result<(), HelperError> {
            check()
        }
        fn check_destination(&self, _point: (i32, i32)) -> Result<(), HelperError> {
            Ok(())
        }
        fn press_left(&mut self) -> Result<(), HelperError> {
            self.presses += 1;
            Ok(())
        }
        fn release_held_inputs(&mut self) -> Result<(), HelperError> {
            self.releases += 1;
            Ok(())
        }
        fn latched_activity(&self) -> Result<(), HelperError> {
            Ok(())
        }
        fn sleep_step(&mut self) -> bool {
            false
        }
    }

    // Hover turns start point into window chrome: rejected before press_left with 0 presses.
    let mut ops_chrome = StartRecheckOps {
        hovered: Rc::clone(&hovered),
        presses: 0,
        releases: 0,
    };
    let err = run_verified_drag(
        &mut ops_chrome,
        (200, 150),
        (280, 150),
        &cancel,
        || {
            start_checks.set(start_checks.get() + 1);
            if hovered.get() {
                Err(HelperError::new("blocked", "title bar after hover"))
            } else {
                Ok(())
            }
        },
        |_pt| Ok(()),
    )
    .unwrap_err();
    assert_eq!(err.code, "blocked");
    assert_eq!(start_checks.get(), 1);
    assert_eq!(ops_chrome.presses, 0);
    assert_eq!(ops_chrome.releases, 0);

    // Non-interference: start check runs exactly once (only for start, never for end or intermediate steps).
    hovered.set(false);
    start_checks.set(0);
    let mut ops_ok = StartRecheckOps {
        hovered: Rc::clone(&hovered),
        presses: 0,
        releases: 0,
    };
    run_verified_drag(
        &mut ops_ok,
        (200, 150),
        (280, 150),
        &cancel,
        || {
            start_checks.set(start_checks.get() + 1);
            Ok(())
        },
        |_pt| Ok(()),
    )
    .unwrap();
    assert_eq!(start_checks.get(), 1);
    assert_eq!(ops_ok.presses, 1);
    assert_eq!(ops_ok.releases, 1);

    // 7. Window shifts right 50 px DURING verify_start() (returning HTCLIENT): re-check before press
    //    returns stale_ref with 0 presses and 0 releases.
    let live_during_start = Rc::new(RefCell::new(frame_window.clone()));
    let mut ops_shift_during_start = StartRecheckOps {
        hovered: Rc::clone(&hovered),
        presses: 0,
        releases: 0,
    };
    let err = run_verified_drag(
        &mut ops_shift_during_start,
        (200, 150),
        (280, 150),
        &cancel,
        || {
            *live_during_start.borrow_mut() = make_window(150, 96);
            super::windows_util::evaluate_chrome_drag_hit(Some(
                windows::Win32::UI::WindowsAndMessaging::HTCLIENT as isize,
            ))
        },
        |_pt| {
            super::target::verify(
                Some(&frame_window),
                "w:100:2a:17",
                &live_during_start.borrow(),
            )
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "stale_ref");
    assert_eq!(ops_shift_during_start.presses, 0);
    assert_eq!(ops_shift_during_start.releases, 0);

    // 8. Non-client caption buttons & HTNOWHERE all abort before press with 0 presses;
    //    HTCLIENT / HTHSCROLL / HTVSCROLL still drag cleanly.
    use windows::Win32::UI::WindowsAndMessaging::{
        HTCLIENT, HTCLOSE, HTHSCROLL, HTMAXBUTTON, HTMINBUTTON, HTNOWHERE, HTVSCROLL,
    };
    for hit in [HTCLOSE, HTMAXBUTTON, HTMINBUTTON, HTNOWHERE] {
        let mut ops_btn = StartRecheckOps {
            hovered: Rc::clone(&hovered),
            presses: 0,
            releases: 0,
        };
        let err = run_verified_drag(
            &mut ops_btn,
            (200, 150),
            (280, 150),
            &cancel,
            || super::windows_util::evaluate_chrome_drag_hit(Some(hit as isize)),
            |_pt| Ok(()),
        )
        .unwrap_err();
        assert_eq!(err.code, "blocked");
        assert_eq!(ops_btn.presses, 0);
        assert_eq!(ops_btn.releases, 0);
    }
    for hit in [HTCLIENT, HTHSCROLL, HTVSCROLL] {
        let mut ops_allowed = StartRecheckOps {
            hovered: Rc::clone(&hovered),
            presses: 0,
            releases: 0,
        };
        run_verified_drag(
            &mut ops_allowed,
            (200, 150),
            (280, 150),
            &cancel,
            || super::windows_util::evaluate_chrome_drag_hit(Some(hit as isize)),
            |_pt| Ok(()),
        )
        .unwrap();
        assert_eq!(ops_allowed.presses, 1);
        assert_eq!(ops_allowed.releases, 1);
    }
}
