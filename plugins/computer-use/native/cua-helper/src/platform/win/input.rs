// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, GetLastError, HWND, POINT};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    self as keys, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT,
    SendInput, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, SetCursorPos};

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

pub struct InputController {
    held_vks: Vec<u16>,
    held_unicode: Vec<u16>,
    held_left_mouse: bool,
    held_right_mouse: bool,
    hid_engaged: bool,
    last_known_cursor: Option<(i32, i32)>,
    last_input_tick: u32,
}

impl InputController {
    pub fn new() -> Self {
        Self {
            held_vks: Vec::new(),
            held_unicode: Vec::new(),
            held_left_mouse: false,
            held_right_mouse: false,
            hid_engaged: false,
            last_known_cursor: None,
            last_input_tick: 0,
        }
    }

    pub fn begin_batch(&mut self) {
        self.hid_engaged = false;
        self.last_known_cursor = get_cursor_pos();
        self.last_input_tick = get_last_input_tick();
    }

    pub fn is_hid_engaged(&self) -> bool {
        self.hid_engaged
    }

    /// Detect physical user mouse movement OR keyboard/wheel HID activity once HID is engaged.
    /// No artificial 30ms / 60s blind spots: any tick advance or >12px cursor jump triggers takeover.
    pub fn check_human_takeover(&self) -> bool {
        if !self.hid_engaged {
            return false;
        }
        self.check_user_input_activity()
    }

    /// Detect physical user cursor movement or keyboard/mouse input since batch start / last synthetic event,
    /// regardless of ``hid_engaged`` (used for foreground UIA batches as well as HID batches).
    pub fn check_user_input_activity(&self) -> bool {
        if let (Some((ex, ey)), Some((cx, cy))) = (self.last_known_cursor, get_cursor_pos())
            && ((cx - ex).abs() > TAKEOVER_CURSOR_PX || (cy - ey).abs() > TAKEOVER_CURSOR_PX)
        {
            return true;
        }
        if self.last_input_tick != 0 {
            let now_tick = get_last_input_tick();
            if now_tick != 0 && now_tick != self.last_input_tick {
                return true;
            }
        }
        false
    }

    pub fn ensure_not_taken_over(&self) -> Result<(), HelperError> {
        if self.check_human_takeover() {
            return Err(HelperError::new(
                "human_takeover",
                "User physical pointer/keyboard input detected; yielding desktop control.",
            ));
        }
        Ok(())
    }

    fn record_synthetic_state(&mut self) {
        self.hid_engaged = true;
        self.last_known_cursor = get_cursor_pos();
        self.last_input_tick = get_last_input_tick();
    }

    /// Engage HID takeover tracking right before the first HID event in a batch, checking against
    /// any physical input already observed since ``begin_batch()`` or the previous HID call.
    fn pre_hid_check(&mut self) -> Result<(), HelperError> {
        if self.hid_engaged {
            self.ensure_not_taken_over()?;
        } else {
            // Check if user already moved cursor/typed since begin_batch() before we touch HID.
            let prev_engaged = self.hid_engaged;
            self.hid_engaged = true;
            let taken = self.check_human_takeover();
            self.hid_engaged = prev_engaged;
            if taken {
                return Err(HelperError::new(
                    "human_takeover",
                    "User physical pointer/keyboard input detected before HID step; yielding desktop control.",
                ));
            }
        }
        Ok(())
    }

    fn check_interrupted(&self, cancel: &Arc<AtomicBool>) -> Result<(), HelperError> {
        if cancel.load(Ordering::SeqCst) {
            return Err(HelperError::new(
                "unavailable",
                "Operation cancelled while executing.",
            ));
        }
        if self.check_human_takeover() {
            return Err(HelperError::new(
                "human_takeover",
                "User physical pointer/keyboard input detected mid-step; yielding desktop control.",
            ));
        }
        Ok(())
    }

    pub fn move_cursor(&mut self, x: i32, y: i32) -> Result<(), HelperError> {
        self.pre_hid_check()?;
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
        self.record_synthetic_state();
        Ok(())
    }

    pub fn click(
        &mut self,
        hwnd: HWND,
        x: i32,
        y: i32,
        right: bool,
        double: bool,
    ) -> Result<(), HelperError> {
        self.move_cursor(x, y)?;
        let count = if double { 2 } else { 1 };
        for i in 0..count {
            if i > 0 {
                self.ensure_not_taken_over()?;
            }
            check_destination(hwnd, (x, y))?;
            if right {
                send_mouse(MOUSEEVENTF_RIGHTDOWN, 0)?;
                self.held_right_mouse = true;
                send_mouse(MOUSEEVENTF_RIGHTUP, 0)?;
                self.held_right_mouse = false;
            } else {
                send_mouse(MOUSEEVENTF_LEFTDOWN, 0)?;
                self.held_left_mouse = true;
                send_mouse(MOUSEEVENTF_LEFTUP, 0)?;
                self.held_left_mouse = false;
            }
            self.record_synthetic_state();
            if i + 1 < count {
                thread::sleep(Duration::from_millis(45));
            }
        }
        Ok(())
    }

    pub fn drag(
        &mut self,
        hwnd: HWND,
        x: i32,
        y: i32,
        to_x: i32,
        to_y: i32,
        cancel: &Arc<AtomicBool>,
    ) -> Result<(), HelperError> {
        self.move_cursor(x, y)?;
        check_destination(hwnd, (x, y))?;
        send_mouse(MOUSEEVENTF_LEFTDOWN, 0)?;
        self.held_left_mouse = true;
        self.record_synthetic_state();
        let steps = 8;
        for i in 1..=steps {
            if let Err(err) = self.check_interrupted(cancel) {
                let _ = self.release_held_inputs();
                return Err(err);
            }
            let ix = x + ((to_x - x) * i) / steps;
            let iy = y + ((to_y - y) * i) / steps;
            self.move_cursor(ix, iy)?;
            check_destination(hwnd, (ix, iy))?;
            thread::sleep(Duration::from_millis(12));
        }
        send_mouse(MOUSEEVENTF_LEFTUP, 0)?;
        self.held_left_mouse = false;
        self.record_synthetic_state();
        Ok(())
    }

    pub fn scroll(
        &mut self,
        hwnd: HWND,
        direction: &str,
        amount: i32,
        at: Option<(i32, i32)>,
    ) -> Result<(), HelperError> {
        if let Some((x, y)) = at {
            self.move_cursor(x, y)?;
        } else {
            self.pre_hid_check()?;
        }
        let point = at
            .or_else(get_cursor_pos)
            .ok_or_else(|| HelperError::new("occluded", "Scroll target unavailable."))?;
        check_destination(hwnd, point)?;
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
        for (chunk_idx, chunk) in units.chunks(TYPE_CHUNK_UNITS).enumerate() {
            if chunk_idx == 0 {
                self.pre_hid_check()?;
                if cancel.load(Ordering::SeqCst) {
                    return Err(HelperError::new(
                        "unavailable",
                        "Operation cancelled while executing.",
                    ));
                }
            } else {
                self.check_interrupted(cancel)?;
            }
            target.verify()?;
            let mut batch: Vec<INPUT> = Vec::with_capacity(chunk.len() * 2);
            for &unit in chunk {
                batch.push(unicode_key_input(unit, false));
                batch.push(unicode_key_input(unit, true));
            }
            if let Err((sent, err)) = send_inputs_counted(&batch) {
                if let Some(unpaired) = unpaired_unicode_unit(chunk, sent)
                    && send_inputs(&[unicode_key_input(unpaired, true)]).is_err()
                {
                    self.held_unicode.push(unpaired);
                }
                return Err(err);
            }
            self.record_synthetic_state();
        }
        Ok(())
    }

    pub fn send_key_combo(
        &mut self,
        target: KeyboardTarget,
        combo: &str,
    ) -> Result<(), HelperError> {
        self.pre_hid_check()?;
        let parts: Vec<&str> = combo
            .split('+')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if parts.is_empty() {
            return Err(HelperError::new("bad_request", "Empty key specification."));
        }
        let mut vks = Vec::with_capacity(parts.len());
        for part in parts {
            vks.push(parse_vk(part)?);
        }
        for (idx, &vk) in vks.iter().enumerate() {
            if idx > 0
                && let Err(err) = self.ensure_not_taken_over()
            {
                let _ = self.release_held_inputs();
                return Err(err);
            }
            if let Err(err) = target.verify() {
                let _ = self.release_held_inputs();
                return Err(err);
            }
            send_inputs(&[vk_input(vk, false)])?;
            self.held_vks.push(vk);
            self.record_synthetic_state();
        }
        for &vk in vks.iter().rev() {
            send_inputs(&[vk_input(vk, true)])?;
            if let Some(pos) = self.held_vks.iter().rposition(|&k| k == vk) {
                self.held_vks.remove(pos);
            }
            self.record_synthetic_state();
        }
        Ok(())
    }

    /// Release all held mouse buttons and modifier keys.
    /// Keeps any item whose key-up failed so retries remain honest and never reports false success.
    pub fn release_held_inputs(&mut self) -> Result<(), HelperError> {
        let mut failures = Vec::new();
        if self.held_left_mouse {
            if send_mouse(MOUSEEVENTF_LEFTUP, 0).is_ok() {
                self.held_left_mouse = false;
            } else {
                failures.push("left_mouse".to_string());
            }
        }
        if self.held_right_mouse {
            if send_mouse(MOUSEEVENTF_RIGHTUP, 0).is_ok() {
                self.held_right_mouse = false;
            } else {
                failures.push("right_mouse".to_string());
            }
        }
        let mut remaining = Vec::new();
        while let Some(vk) = self.held_vks.pop() {
            if send_inputs(&[vk_input(vk, true)]).is_err() {
                remaining.push(vk);
                failures.push(format!("vk:{vk:#x}"));
            }
        }
        remaining.reverse();
        self.held_vks = remaining;
        let mut remaining_unicode = Vec::new();
        while let Some(unit) = self.held_unicode.pop() {
            if send_inputs(&[unicode_key_input(unit, true)]).is_err() {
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
    let input = INPUT {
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
    };
    send_inputs(&[input])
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
    fn os_modifier_aliases_all_map_to_vk_lwin() {
        for alias in ["win", "windows", "super", "meta", "cmd", "command"] {
            assert_eq!(parse_vk(alias).unwrap(), keys::VK_LWIN.0, "alias={alias}");
        }
        assert!(parse_vk("not_a_key").is_err());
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
}
