// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Compare inter-step window evidence. Exceptions to the normal stop rule can
//! only narrow the remainder of the batch to semantic operations.

use super::windows_util::{
    foreground_root_matches, foreground_window_info, parse_window_token, verify_window_identity,
};
use crate::protocol::{Bounds, WindowInfo};
use std::collections::HashSet;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GWL_EXSTYLE, GetAncestor, GetWindowLongW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

pub(super) enum Decision {
    Continue,
    SemanticOnly(&'static str),
    Stop(&'static str, String),
}

pub(super) struct Foreground {
    info: Option<WindowInfo>,
    root: Option<HWND>,
}

fn verified_hwnd(window: &WindowInfo) -> Option<HWND> {
    let (hwnd, pid, created) = parse_window_token(&window.window_id)?;
    verify_window_identity(hwnd, pid, created).then_some(hwnd)
}

impl Foreground {
    pub(super) fn capture() -> Self {
        let info = foreground_window_info();
        let root = info
            .as_ref()
            .and_then(verified_hwnd)
            .map(|h| unsafe { GetAncestor(h, GA_ROOT) })
            .filter(|h| !h.0.is_null());
        Self { info, root }
    }
}

fn disjoint(a: &Bounds, b: &Bounds) -> bool {
    a.width > 0
        && a.height > 0
        && b.width > 0
        && b.height > 0
        && (a.x.saturating_add(a.width) <= b.x
            || b.x.saturating_add(b.width) <= a.x
            || a.y.saturating_add(a.height) <= b.y
            || b.y.saturating_add(b.height) <= a.y)
}

fn is_passive_tool(style: u32, window: &WindowInfo, target: &WindowInfo) -> bool {
    let required = (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW).0;
    style & required == required
        && !window.is_active
        && !window.is_elevated
        && window.pid == target.pid
        && window.process_create_time == target.process_create_time
        && window
            .bounds
            .as_ref()
            .zip(target.bounds.as_ref())
            .is_some_and(|(a, b)| disjoint(a, b))
}

pub(super) fn evaluate(
    before: &Foreground,
    after: &Foreground,
    previous: &HashSet<String>,
    current: &[WindowInfo],
    semantic_target: Option<&WindowInfo>,
    focused: Option<HWND>,
    require_foreground: bool,
) -> Decision {
    let trusted_target = semantic_target
        .and_then(|target| current.iter().find(|w| w.window_id == target.window_id))
        .filter(|target| {
            verified_hwnd(target).is_some_and(|hwnd| {
                before.root == Some(hwnd)
                    && after.root == Some(hwnd)
                    && foreground_root_matches(hwnd)
                    && unsafe { IsWindowEnabled(hwnd) }.as_bool()
            })
        });
    let windows = current
        .iter()
        .filter(|w| !w.is_minimized && w.bounds.is_some() && !previous.contains(&w.window_id))
        .map(|window| {
            let style =
                verified_hwnd(window).map(|h| unsafe { GetWindowLongW(h, GWL_EXSTYLE) } as u32);
            if trusted_target.is_some_and(|target| {
                style.is_some_and(|flags| is_passive_tool(flags,window,target))
            }) { return Ok(()); }
            let same_process=semantic_target.is_some_and(|target|
                target.pid==window.pid && target.process_create_time==window.process_create_time);
            let separate=semantic_target.and_then(|target|target.bounds.as_ref())
                .zip(window.bounds.as_ref()).is_some_and(|(a,b)|disjoint(a,b));
            Err(format!(
                "New window. stable_target={} same_process={same_process} disjoint={separate} active={} elevated={} style={style:x?}",
                trusted_target.is_some(),window.is_active,window.is_elevated))
        });
    let changed = match focused {
        Some(expected) => !foreground_root_matches(expected),
        None => foreground_changed(
            require_foreground,
            before.info.as_ref().map(|w| w.window_id.as_str()),
            after.info.as_ref().map(|w| w.window_id.as_str()),
        ),
    };
    decide(
        windows,
        changed,
        trusted_target.is_some() && focused.is_none(),
    )
}

fn decide(
    windows: impl Iterator<Item = Result<(), String>>,
    changed: bool,
    same_target: bool,
) -> Decision {
    let mut result = Decision::Continue;
    for candidate in windows {
        if let Err(evidence) = candidate {
            return Decision::Stop("dialog_opened", evidence);
        }
        result = Decision::SemanticOnly("dialog_opened");
    }
    if changed {
        if !same_target {
            return Decision::Stop(
                "app_changed",
                "Foreground changed or could not be verified.".into(),
            );
        }
        return Decision::SemanticOnly("app_changed");
    }
    result
}

fn foreground_changed(required: bool, before: Option<&str>, after: Option<&str>) -> bool {
    before != after || (required && before.is_none())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_verified_transitions_can_narrow_to_semantics() {
        assert!(matches!(
            decide([Ok(()), Err("modal".into())].into_iter(), false, true),
            Decision::Stop("dialog_opened", _)
        ));
        assert!(matches!(
            decide([Ok(())].into_iter(), true, false),
            Decision::Stop("app_changed", _)
        ));
        assert!(matches!(
            decide([Ok(())].into_iter(), false, true),
            Decision::SemanticOnly(_)
        ));
        assert!(matches!(
            decide(std::iter::empty(), true, true),
            Decision::SemanticOnly(_)
        ));
    }

    #[test]
    fn floaters_need_all_the_evidence() {
        let style = (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW).0;
        let target = WindowInfo {
            pid: 8,
            process_create_time: 123,
            bounds: Some(Bounds {
                x: 0,
                y: 0,
                width: 100,
                height: 100,
            }),
            ..Default::default()
        };
        let mut floater = target.clone();
        floater.bounds.as_mut().unwrap().x = 110;
        assert!(is_passive_tool(style, &floater, &target));
        assert!(!is_passive_tool(WS_EX_TOOLWINDOW.0, &floater, &target));
        floater.is_active = true;
        assert!(!is_passive_tool(style, &floater, &target));
        floater.is_active = false;
        floater.bounds.as_mut().unwrap().x = 99;
        assert!(!is_passive_tool(style, &floater, &target));
        floater.bounds = None;
        assert!(!is_passive_tool(style, &floater, &target));
    }
    #[test]
    fn foreground_gate_only_accepts_stable_evidence() {
        assert!(foreground_changed(true, None, None));
        assert!(!foreground_changed(false, None, None));
        assert!(!foreground_changed(true, Some("a"), Some("a")));
        assert!(foreground_changed(true, Some("a"), Some("b")));
        assert!(foreground_changed(false, Some("a"), None));
        assert!(foreground_changed(false, None, Some("b")));
    }
}
