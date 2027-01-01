// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

// Binding is stricter than app policy. Even a second allowed window in the same
// process is not the window whose pixels the caller saw.
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GUITHREADINFO, GetAncestor, GetGUIThreadInfo,
};

use crate::protocol::{HelperError, StepInput, WindowInfo};

// A foreground root can contain multiple keyboard destinations. Keep the child
// handle private to the helper and never accept it from the caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct KeyboardTarget {
    root: HWND,
    focus: HWND,
}

impl KeyboardTarget {
    pub fn capture(root: HWND) -> Option<Self> {
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        unsafe {
            GetGUIThreadInfo(0, &mut info).ok()?;
            let focus = info.hwndFocus;
            (info.hwndActive == root
                && !focus.0.is_null()
                && (focus == root || GetAncestor(focus, GA_ROOT) == root))
                .then_some(Self { root, focus })
        }
    }

    pub fn current(root: HWND) -> Result<Self, HelperError> {
        Self::capture(root).ok_or_else(|| {
            HelperError::new("occluded", "No focused input target. Inspect the window.")
        })
    }

    pub fn from_frame(root: HWND, captured: Option<Self>) -> Result<Self, HelperError> {
        let current = Self::current(root)?;
        if captured != Some(current) {
            return Err(HelperError::new(
                "stale_ref",
                "Keyboard focus changed or was missing. Inspect a fresh window screenshot.",
            ));
        }
        Ok(current)
    }

    pub fn verify(self) -> Result<(), HelperError> {
        if Self::capture(self.root) != Some(self) {
            return Err(HelperError::new(
                "uncertain",
                "Keyboard focus changed during input. Inspect partial effects before continuing.",
            ));
        }
        Ok(())
    }
}

pub(super) fn validate_hid_text(text: &str) -> Result<(), HelperError> {
    if text.contains('\0') {
        return Err(HelperError::new(
            "bad_request",
            "Type text cannot contain NUL.",
        ));
    }
    if text.contains(['\r', '\n']) {
        return Err(HelperError::new(
            "blocked",
            "Multiline text requires a writable UIA value control.",
        ));
    }
    Ok(())
}

pub(super) fn validate_keyboard_steps(steps: &[StepInput]) -> Result<(), HelperError> {
    for step in steps {
        if step.op == "type" && step.text.contains('\0') {
            return Err(HelperError::new(
                "bad_request",
                "Type text cannot contain NUL.",
            ));
        }
        if step.ref_id.is_empty() && matches!(step.op.as_str(), "type" | "key" | "press" | "hotkey")
        {
            if steps.len() != 1 {
                return Err(HelperError::new(
                    "blocked",
                    "Use a single keyboard step per window screenshot.",
                ));
            }
            if step.op == "type" {
                validate_hid_text(&step.text)?;
            }
        }
    }
    Ok(())
}

pub(super) fn uses_system_input(step: &StepInput) -> bool {
    step.ref_id.is_empty()
        && matches!(
            step.op.as_str(),
            "click"
                | "double_click"
                | "right_click"
                | "move"
                | "drag"
                | "scroll"
                | "type"
                | "key"
                | "press"
                | "hotkey"
        )
}

pub(super) fn verify(
    expected: Option<&WindowInfo>,
    requested: &str,
    actual: &WindowInfo,
) -> Result<(), HelperError> {
    let Some(window) = expected else {
        return Err(HelperError::new(
            "blocked",
            "Observe the target window before system input.",
        ));
    };
    if requested.is_empty()
        || !requested.eq_ignore_ascii_case(&window.window_id)
        || !actual.window_id.eq_ignore_ascii_case(&window.window_id)
    {
        return Err(HelperError::new(
            "occluded",
            "Window mismatch. Focus the intended window and observe it again.",
        ));
    }
    if window.bounds.is_none()
        || window.bounds != actual.bounds
        || window.dpi == 0
        || window.dpi != actual.dpi
        || actual.is_minimized
    {
        return Err(HelperError::new(
            "stale_ref",
            "Window geometry changed. Observe the target again.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Bounds;

    #[test]
    fn keyboard_submission_is_a_separate_single_frame_action() {
        let step = |value| serde_json::from_value::<StepInput>(value).unwrap();
        for raw in [
            serde_json::json!({"op":"type", "text":"draft"}),
            serde_json::json!({"op":"key", "key":"Enter"}),
            serde_json::json!({"op":"hotkey", "key":"ctrl + RETURN"}),
            serde_json::json!({"op":"hotkey", "key":"ctrl+v"}),
        ] {
            assert!(validate_keyboard_steps(&[step(raw.clone())]).is_ok());
            let batch = [step(serde_json::json!({"op":"click"})), step(raw)];
            assert_eq!(validate_keyboard_steps(&batch).unwrap_err().code, "blocked");
        }
        let multiline = step(serde_json::json!({"op":"type", "text":"a\nb"}));
        assert!(validate_keyboard_steps(&[multiline]).is_err());
        for nul_step in [
            step(serde_json::json!({"op":"type", "text":"a\0b"})),
            step(serde_json::json!({"op":"type", "ref":"e1", "text":"a\0b"})),
        ] {
            assert_eq!(
                validate_keyboard_steps(&[nul_step]).unwrap_err().code,
                "bad_request"
            );
        }
        let writes = [
            step(serde_json::json!({"op":"type", "ref":"e1", "text":"a\nb"})),
            step(serde_json::json!({"op":"type", "ref":"$new2", "new_role":"edit"})),
        ];
        assert!(validate_keyboard_steps(&writes).is_ok());
    }

    #[test]
    fn raw_input_needs_the_observed_window_and_unchanged_geometry() {
        let window = WindowInfo {
            window_id: "w:123:42:17".into(),
            pid: 0x42,
            dpi: 144,
            bounds: Some(Bounds {
                x: -11,
                y: -11,
                width: 1942,
                height: 1030,
            }),
            ..Default::default()
        };
        let id = &window.window_id;
        assert!(verify(Some(&window), id, &window).is_ok());
        assert!(verify(Some(&window), &id.to_ascii_uppercase(), &window).is_ok());
        assert!(verify(None, id, &window).is_err());
        assert!(verify(Some(&window), "", &window).is_err());
        for other in ["w:456:42:17", "w:123:42:18"] {
            let live = WindowInfo {
                window_id: other.into(),
                ..window.clone()
            };
            assert!(verify(Some(&window), id, &live).is_err());
            assert!(verify(Some(&window), other, &live).is_err());
        }
        for live in [
            WindowInfo {
                dpi: 96,
                ..window.clone()
            },
            WindowInfo {
                is_minimized: true,
                ..window.clone()
            },
            WindowInfo {
                bounds: None,
                ..window.clone()
            },
            WindowInfo {
                bounds: Some(Bounds {
                    x: 0,
                    ..window.bounds.clone().unwrap()
                }),
                ..window.clone()
            },
        ] {
            assert!(verify(Some(&window), id, &live).is_err());
        }
    }
}
