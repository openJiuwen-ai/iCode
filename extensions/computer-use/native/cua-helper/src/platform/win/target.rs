// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

// Binding is stricter than app policy. Even a second allowed window in the same
// process is not the window whose pixels the caller saw.
use crate::protocol::{HelperError, StepInput, WindowInfo};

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
    if requested.is_empty() || requested != window.window_id || actual.window_id != window.window_id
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
