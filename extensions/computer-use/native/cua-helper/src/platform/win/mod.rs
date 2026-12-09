// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

mod capture;
mod input;
mod uia;
mod windows_util;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HWND;

use crate::platform::{
    ActResult, AppActionResult, ClipboardResult, DesktopPlatform, ObserveResult,
};
use crate::protocol::{
    ActParams, AppParams, Bounds, ClipboardParams, DEFAULT_UIA_DEPTH, DesktopState, HelloParams,
    HelperError, MAX_UIA_DEPTH, ObserveParams, StepInput, StepReport, WaitParams, WindowInfo,
};

use self::capture::capture_png;
use self::input::InputController;
use self::uia::{
    StoredRef, UiaContext, has_keyboard_focus, query_live_bounds, try_uia_focus, try_uia_invoke,
    try_uia_set_value,
};
use self::windows_util::{
    detect_host_ancestor_pids, enable_dpi_awareness, enumerate_windows, enumerate_windows_checked,
    focus_hwnd_strict, foreground_hwnd, foreground_root_matches, foreground_window_info,
    get_display_info, is_point_occluded, launch_app, manage_hwnd, parse_window_token,
    read_clipboard_text, resolve_trusted_windows_exe, verify_window_identity, window_info_at_point,
    window_info_for_hwnd, write_clipboard_text,
};

const DEFAULT_BLOCKED_HOTKEYS: &[&str] = &[
    "ctrl+alt+delete",
    "ctrl+shift+escape",
    "meta+l",
    "meta+r",
    "ctrl+meta+q",
    "alt+meta+escape",
    "alt+f4",
];

fn canonical_hotkey_token(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "control" | "ctl" => "ctrl".to_string(),
        "option" | "opt" => "alt".to_string(),
        "command" | "cmd" | "windows" | "win" | "super" | "meta" => "meta".to_string(),
        "del" | "delete" => "delete".to_string(),
        "esc" | "escape" => "escape".to_string(),
        other => other.to_string(),
    }
}

fn parse_hotkey_sets(raw: &str) -> (HashSet<String>, HashSet<String>) {
    let mut mods = HashSet::new();
    let mut keys = HashSet::new();
    for part in raw.split('+') {
        let tok = canonical_hotkey_token(part);
        if tok.is_empty() {
            continue;
        }
        if matches!(tok.as_str(), "ctrl" | "alt" | "shift" | "meta") {
            mods.insert(tok);
        } else {
            keys.insert(tok);
        }
    }
    (mods, keys)
}

/// OS-side mirror of ``policy.py`` app/elevation/hotkey/host-guard rules enforced fail-closed at every resolved HWND & point.
struct PolicyGuard {
    allow_elevated: bool,
    allow_agent_host: bool,
    host_ancestor_pids: HashSet<u32>,
    blocked_apps: HashSet<String>,
    allowed_apps: HashSet<String>,
    blocked_hotkeys: Vec<(HashSet<String>, HashSet<String>)>,
}

impl Default for PolicyGuard {
    fn default() -> Self {
        Self {
            allow_elevated: false,
            allow_agent_host: false,
            host_ancestor_pids: HashSet::new(),
            blocked_apps: HashSet::new(),
            allowed_apps: HashSet::new(),
            blocked_hotkeys: DEFAULT_BLOCKED_HOTKEYS
                .iter()
                .map(|r| parse_hotkey_sets(r))
                .collect(),
        }
    }
}

impl PolicyGuard {
    fn with_host_ancestors(host_ancestor_pids: HashSet<u32>) -> Self {
        Self {
            host_ancestor_pids,
            ..Self::default()
        }
    }

    fn update(&mut self, params: &HelloParams) {
        self.allow_elevated = params.allow_elevated;
        self.allow_agent_host = params.allow_agent_host;
        self.blocked_apps = params
            .blocked_apps
            .iter()
            .map(|s| normalize_app_token(s))
            .filter(|s| !s.is_empty())
            .collect();
        self.allowed_apps = params
            .allowed_apps
            .iter()
            .map(|s| normalize_app_token(s))
            .filter(|s| !s.is_empty())
            .collect();
        let mut hotkeys: Vec<(HashSet<String>, HashSet<String>)> = DEFAULT_BLOCKED_HOTKEYS
            .iter()
            .map(|r| parse_hotkey_sets(r))
            .collect();
        for rule in &params.blocked_hotkeys {
            let parsed = parse_hotkey_sets(rule);
            if !parsed.0.is_empty() || !parsed.1.is_empty() {
                hotkeys.push(parsed);
            }
        }
        self.blocked_hotkeys = hotkeys;
    }

    /// Reject any hotkey that equals OR is a superset of any blocked rule (e.g. ``alt+shift+f4``, ``alt+f4+x``).
    fn check_hotkey(&self, raw: &str) -> Result<(), HelperError> {
        let (mods, keys) = parse_hotkey_sets(raw);
        if mods.is_empty() && keys.is_empty() {
            return Ok(());
        }
        for (b_mods, b_keys) in &self.blocked_hotkeys {
            if (!b_mods.is_empty() || !b_keys.is_empty())
                && b_mods.is_subset(&mods)
                && b_keys.is_subset(&keys)
            {
                return Err(HelperError::new(
                    "blocked",
                    format!(
                        "Hotkey {raw:?} matches or contains a blocked combination (native policy)."
                    ),
                ));
            }
        }
        Ok(())
    }

    /// Single source of truth for whether an application is disallowed (empty, blocklisted, or outside non-empty allowlist).
    fn is_app_disallowed(&self, app_id: &str) -> bool {
        let token = normalize_app_token(app_id);
        if token.is_empty() {
            return true; // Fail-closed when owning process identity cannot be read.
        }
        if self
            .blocked_apps
            .iter()
            .any(|rule| matches_app_rule(&token, rule))
        {
            return true;
        }
        if !self.allowed_apps.is_empty() && !self.allowed_apps.contains(&token) {
            return true;
        }
        false
    }

    fn check_app_token(&self, app_id: &str) -> Result<(), HelperError> {
        let token = normalize_app_token(app_id);
        if token.is_empty() {
            return Err(HelperError::new(
                "blocked",
                "Cannot verify owning application identity (fail-closed).",
            ));
        }
        if self
            .blocked_apps
            .iter()
            .any(|rule| matches_app_rule(&token, rule))
        {
            return Err(HelperError::new(
                "blocked",
                format!("Application {app_id:?} is blocked by desktop safety policy."),
            ));
        }
        if !self.allowed_apps.is_empty() && !self.allowed_apps.contains(&token) {
            return Err(HelperError::new(
                "blocked",
                format!("Application {app_id:?} is not in ICODE_CUA_ALLOWED_APPS."),
            ));
        }
        Ok(())
    }

    /// True if *pid* belongs to the ancestor chain hosting this agent (terminal/IDE) and self-guard is active.
    fn is_host_pid(&self, pid: u32) -> bool {
        !self.allow_agent_host && pid != 0 && self.host_ancestor_pids.contains(&pid)
    }

    /// Single source of truth for whether a window is disallowed (host-ancestor self-guard, empty token,
    /// blocklisted, or outside non-empty allowlist).
    fn is_window_disallowed(&self, info: &WindowInfo) -> bool {
        if self.is_host_pid(info.pid) {
            return true;
        }
        let candidate = if info.app_id.is_empty() {
            info.process_name.as_str()
        } else {
            info.app_id.as_str()
        };
        self.is_app_disallowed(candidate)
    }

    fn check_window_allowed(&self, info: &WindowInfo) -> Result<(), HelperError> {
        if self.is_host_pid(info.pid) {
            return Err(HelperError::new(
                "blocked",
                format!(
                    "Refusing to control host application window hosting this agent (pid={}); prevents self-approval.",
                    info.pid
                ),
            ));
        }
        let candidate = if info.app_id.is_empty() {
            info.process_name.as_str()
        } else {
            info.app_id.as_str()
        };
        self.check_app_token(candidate)
    }

    fn enforce_window(
        &self,
        info: &WindowInfo,
        allow_elevated_override: bool,
    ) -> Result<(), HelperError> {
        if info.pid == 0 || info.process_create_time == 0 {
            return Err(HelperError::new(
                "blocked",
                "Cannot verify target window PID/process creation time (fail-closed).",
            ));
        }
        self.check_window_allowed(info)?;
        if info.is_elevated && !(self.allow_elevated || allow_elevated_override) {
            return Err(HelperError::new(
                "elevated_target",
                format!(
                    "Window {:?} is elevated (Windows UIPI blocks automation).",
                    info.title
                ),
            ));
        }
        Ok(())
    }
}

fn normalize_app_token(raw: &str) -> String {
    let cleaned = raw
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .replace('\\', "/");
    let mut base = cleaned
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    for suffix in [".exe", ".com", ".bat", ".cmd", ".app"] {
        if let Some(stripped) = base.strip_suffix(suffix) {
            base = stripped.to_string();
            break;
        }
    }
    base
}

fn matches_app_rule(token: &str, rule: &str) -> bool {
    token == rule
        || token.starts_with(&format!("{rule}-"))
        || token.starts_with(&format!("{rule}_"))
        || token.starts_with(&format!("{rule} "))
}

type StepExecResult = Result<(StepReport, Option<HWND>), Box<(StepReport, &'static str)>>;

fn stop_reason_for_code(code: &str) -> &'static str {
    match code {
        "elevated_target" => "elevated_target",
        "occluded" => "occluded",
        "human_takeover" => "human_takeover",
        _ => "step_failed",
    }
}

fn focus_element_strict(stored: &StoredRef, ref_id: &str) -> Result<(), HelperError> {
    focus_hwnd_strict(stored.hwnd)?;
    if !try_uia_focus(stored) {
        return Err(HelperError::new(
            "occluded",
            format!("UIA SetFocus failed for control {ref_id}."),
        ));
    }
    thread::sleep(Duration::from_millis(20));
    if !foreground_root_matches(stored.hwnd) || !has_keyboard_focus(stored) {
        return Err(HelperError::new(
            "occluded",
            format!("Control {ref_id} did not acquire foreground + keyboard focus."),
        ));
    }
    Ok(())
}

/// Evaluate the inter-step foreground window stop gate.
///
/// Any foreground window change, loss, or sudden appearance stops the batch with ``app_changed``.
/// When foreground is unreadable both before and after (``(None, None)``), fail-closed whenever
/// HID is already engaged OR the next step is not strictly UIA ref-bound (e.g., untargeted ``type``,
/// ``hotkey``/``key``/``scroll``, raw coordinates, ``wait``/``move``). Only when no HID has been
/// engaged and the next step is strictly ref-bound (carrying its own ``(HWND, PID, create_time)``
/// and ``PolicyGuard`` verification, with ``dialog_opened`` still enforced) may execution continue in
/// non-interactive/background desktop sessions where ``GetForegroundWindow()`` is NULL.
fn evaluate_foreground_gate(
    idx: usize,
    step_op: &str,
    requires_foreground_proof: bool,
    pre_fg_token: Option<&str>,
    after_fg: Option<&WindowInfo>,
) -> Option<String> {
    if step_op == "focus" {
        return None;
    }
    match (pre_fg_token, after_fg) {
        (Some(before_token), Some(after)) if after.window_id != before_token => Some(format!(
            "Stopped batch after step {idx} because foreground window switched to {:?}.",
            after.title
        )),
        (Some(_), None) => Some(format!(
            "Stopped batch after step {idx} because foreground window could not be verified (fail-closed)."
        )),
        (None, Some(after)) => Some(format!(
            "Stopped batch after step {idx} because foreground window appeared ({:?}).",
            after.title
        )),
        (None, None) if requires_foreground_proof => Some(format!(
            "Stopped batch after step {idx} because foreground window could not be verified before or after step (fail-closed)."
        )),
        _ => None,
    }
}

fn sleep_cancellable(ms: u64, cancel: &Arc<AtomicBool>) -> bool {
    let deadline = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < deadline {
        if cancel.load(Ordering::SeqCst) {
            return true;
        }
        let rem = deadline.saturating_duration_since(Instant::now());
        thread::sleep(rem.min(Duration::from_millis(20)));
    }
    cancel.load(Ordering::SeqCst)
}

pub struct PlatformBackend {
    // Field drop order invariant: ``refs`` holds COM ``IUIAutomationElement`` pointers and MUST drop
    // BEFORE ``uia`` drops ``ComGuard`` (CoUninitialize)!
    refs: HashMap<String, StoredRef>,
    input: InputController,
    last_target_window: Option<WindowInfo>,
    policy: PolicyGuard,
    uia: UiaContext,
}

impl Drop for PlatformBackend {
    fn drop(&mut self) {
        self.refs.clear();
        let _ = self.input.release_held_inputs();
    }
}

impl PlatformBackend {
    pub fn new() -> Result<Self, HelperError> {
        enable_dpi_awareness();
        let uia = UiaContext::new()?;
        Ok(Self {
            refs: HashMap::new(),
            input: InputController::new(),
            last_target_window: None,
            policy: PolicyGuard::with_host_ancestors(detect_host_ancestor_pids()),
            uia,
        })
    }

    fn visible_windows(&self) -> Vec<WindowInfo> {
        enumerate_windows()
            .into_iter()
            .filter(|w| !self.policy.is_window_disallowed(w))
            .collect()
    }

    fn disallowed_window_rects(&self) -> Result<Vec<Bounds>, HelperError> {
        let res = enumerate_windows_checked(false);
        if res.incomplete {
            return Err(HelperError::new(
                "unavailable",
                "Window enumeration was incomplete; refusing unverified full-desktop screenshot (fail-closed).",
            ));
        }
        let mut rects: Vec<Bounds> = res
            .windows
            .into_iter()
            .filter(|w| !w.is_minimized && self.policy.is_window_disallowed(w))
            .filter_map(|w| w.bounds)
            .collect();
        rects.extend(res.unknown_rects);
        Ok(rects)
    }

    fn base_state(&self, windows: Vec<WindowInfo>) -> DesktopState {
        let active_window =
            windows.iter().find(|w| w.is_active).cloned().or_else(|| {
                foreground_window_info().filter(|w| !self.policy.is_window_disallowed(w))
            });
        DesktopState {
            platform: "windows".to_string(),
            display: get_display_info(),
            active_window,
            windows,
            elements: Vec::new(),
            truncated_elements: 0,
            observation_notes: Vec::new(),
            permission_ok: true,
            permission_hint: String::new(),
        }
    }

    fn resolve_target_window(
        &self,
        app_id: &str,
        window_id: &str,
        app_name: &str,
        windows: &[WindowInfo],
    ) -> Option<(HWND, WindowInfo)> {
        if !window_id.is_empty() {
            let (hwnd, expected_pid, expected_ctime) = parse_window_token(window_id)?;
            if !verify_window_identity(hwnd, expected_pid, expected_ctime) {
                return None;
            }
            if let Some(info) = windows
                .iter()
                .find(|w| w.window_id.eq_ignore_ascii_case(window_id))
            {
                return Some((hwnd, info.clone()));
            }
            let fg = foreground_hwnd().unwrap_or(hwnd);
            let info = window_info_for_hwnd(hwnd, fg, false)?;
            return Some((hwnd, info));
        }
        let needle = if app_id.is_empty() { app_name } else { app_id }
            .trim()
            .to_lowercase();
        let needle_clean = normalize_app_token(&needle);
        if !needle_clean.is_empty()
            && let Some(info) = windows.iter().find(|w| {
                w.app_id.to_lowercase() == needle_clean
                    || w.process_name.to_lowercase() == needle
                    || w.title.to_lowercase().contains(&needle_clean)
            })
            && let Some((hwnd, pid, ctime)) = parse_window_token(&info.window_id)
            && verify_window_identity(hwnd, pid, ctime)
        {
            return Some((hwnd, info.clone()));
        }
        None
    }

    fn observe_state(
        &mut self,
        app_id: &str,
        window_id: &str,
        max_depth: usize,
        max_elements: usize,
        strict_target: bool,
        cancel: &AtomicBool,
    ) -> Result<(DesktopState, Option<HWND>), HelperError> {
        let all_windows = enumerate_windows();
        let visible = self.visible_windows();
        let mut state = self.base_state(visible);
        let explicit = !app_id.is_empty() || !window_id.is_empty();

        let resolved = if explicit {
            self.resolve_target_window(app_id, window_id, "", &all_windows)
        } else {
            foreground_window_info().and_then(|w| {
                parse_window_token(&w.window_id)
                    .filter(|&(h, p, c)| verify_window_identity(h, p, c))
                    .map(|(h, _, _)| (h, w))
            })
        };

        let Some((hwnd, win_info)) = resolved else {
            self.refs.clear();
            if strict_target && explicit {
                return Err(HelperError::new(
                    "not_found",
                    format!(
                        "Target window was not found or its identity changed (app_id={app_id:?}, window_id={window_id:?})."
                    ),
                ));
            }
            return Ok((state, None));
        };

        if let Err(err) = self.policy.check_window_allowed(&win_info) {
            self.refs.clear();
            if strict_target {
                return Err(err);
            }
            state.observation_notes.push(err.message);
            return Ok((state, None));
        }

        self.last_target_window = Some(win_info.clone());
        match self
            .uia
            .snapshot_window(hwnd, &win_info, max_depth, max_elements, cancel)
        {
            Ok((elements, refs, truncated)) => {
                state.elements = elements;
                state.truncated_elements = truncated;
                self.refs = refs;
            }
            Err(err) => {
                self.refs.clear();
                state
                    .observation_notes
                    .push(format!("UIA tree unavailable: {}", err.message));
            }
        }
        Ok((state, Some(hwnd)))
    }

    fn execute_one_step(
        &mut self,
        idx: usize,
        step: &StepInput,
        block_system_input: bool,
        allow_elevated: bool,
        cancel: &Arc<AtomicBool>,
    ) -> StepExecResult {
        let target_label = if !step.ref_id.is_empty() {
            step.ref_id.clone()
        } else if !step.window_id.is_empty() {
            step.window_id.clone()
        } else if !step.app_id.is_empty() {
            step.app_id.clone()
        } else if let (Some(x), Some(y)) = (step.x, step.y) {
            format!("({},{})", x.round() as i32, y.round() as i32)
        } else if step.op == "wait_text" && !step.text.is_empty() {
            step.text.clone()
        } else {
            step.key.clone()
        };

        let make_err = |code: &str, detail: &str| {
            let status = if code == "uncertain" {
                "uncertain"
            } else {
                "error"
            };
            Box::new((
                StepReport {
                    index: idx,
                    op: step.op.clone(),
                    status: status.to_string(),
                    target: target_label.clone(),
                    detail: detail.to_string(),
                    error_code: if code == "uncertain" {
                        "unavailable".to_string()
                    } else {
                        code.to_string()
                    },
                },
                stop_reason_for_code(code),
            ))
        };
        let map_err = |e: HelperError| make_err(&e.code, &e.message);

        // Defensively reject ref on global HID operations so ref can never bypass foreground policy checks.
        if matches!(step.op.as_str(), "key" | "press" | "hotkey" | "scroll")
            && !step.ref_id.is_empty()
        {
            return Err(make_err(
                "bad_request",
                &format!(
                    "step[{idx}] ({}) does not accept ref; focus the target window first.",
                    step.op
                ),
            ));
        }

        // Fail-closed foreground policy enforcement before untargeted keyboard/scroll HID.
        if matches!(
            step.op.as_str(),
            "type" | "key" | "press" | "hotkey" | "scroll"
        ) && step.ref_id.is_empty()
        {
            let Some(fg) = foreground_window_info() else {
                return Err(make_err(
                    "blocked",
                    "Cannot identify active foreground window for global HID input (fail-closed).",
                ));
            };
            self.policy
                .enforce_window(&fg, allow_elevated)
                .map_err(map_err)?;
        }

        let check_point_policy = |x: i32, y: i32| -> Result<(), Box<(StepReport, &'static str)>> {
            let Some(info) = window_info_at_point(x, y) else {
                return Err(make_err(
                    "blocked",
                    &format!("Cannot identify target window at ({x},{y}) (fail-closed)."),
                ));
            };
            self.policy
                .enforce_window(&info, allow_elevated)
                .map_err(map_err)
        };

        let check_ref_target = |stored: &StoredRef| -> Result<(), Box<(StepReport, &'static str)>> {
            if !verify_window_identity(stored.hwnd, stored.pid, stored.process_create_time) {
                return Err(make_err(
                    "stale_ref",
                    "Target window exited or its HWND/PID was reused.",
                ));
            }
            let Some(info) = window_info_for_hwnd(stored.hwnd, stored.hwnd, false) else {
                return Err(make_err("stale_ref", "Target window is no longer visible."));
            };
            self.policy
                .enforce_window(&info, allow_elevated)
                .map_err(map_err)
        };

        let mut focused_target_hwnd: Option<HWND> = None;
        match step.op.as_str() {
            "wait" => {
                if sleep_cancellable(step.timeout_ms.clamp(50, 15000), cancel) {
                    return Err(make_err("unavailable", "Wait cancelled in flight."));
                }
            }
            "wait_text" => {
                let needle = step.text.trim().to_lowercase();
                if needle.is_empty() {
                    return Err(make_err(
                        "bad_request",
                        "wait_text step requires non-empty text.",
                    ));
                }
                let (target_app, target_win) =
                    if !step.app_id.is_empty() || !step.window_id.is_empty() {
                        (step.app_id.clone(), step.window_id.clone())
                    } else {
                        self.last_target_window
                            .as_ref()
                            .map(|w| (w.app_id.clone(), w.window_id.clone()))
                            .unwrap_or_default()
                    };
                let timeout_ms = step.timeout_ms.clamp(50, 15000);
                let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                let mut matched = false;
                while Instant::now() < deadline {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(make_err("unavailable", "wait_text cancelled in flight."));
                    }
                    if let Ok((state, _)) = self.observe_state(
                        &target_app,
                        &target_win,
                        DEFAULT_UIA_DEPTH,
                        150,
                        false,
                        cancel,
                    ) && state.elements.iter().any(|e| {
                        e.name.to_lowercase().contains(&needle)
                            || e.value.to_lowercase().contains(&needle)
                    }) {
                        matched = true;
                        break;
                    }
                    if sleep_cancellable(120, cancel) {
                        return Err(make_err("unavailable", "wait_text cancelled in flight."));
                    }
                }
                if !matched {
                    return Err(make_err(
                        "timeout",
                        &format!(
                            "wait_text did not find {:?} within {timeout_ms}ms.",
                            step.text
                        ),
                    ));
                }
            }
            "focus" => {
                if !step.ref_id.is_empty() {
                    let stored = self.refs.get(&step.ref_id).cloned().ok_or_else(|| {
                        make_err(
                            "stale_ref",
                            &format!("UI ref {} not found in current observation.", step.ref_id),
                        )
                    })?;
                    check_ref_target(&stored)?;
                    focus_element_strict(&stored, &step.ref_id).map_err(map_err)?;
                    focused_target_hwnd = Some(stored.hwnd);
                } else {
                    let windows = enumerate_windows();
                    let Some((hwnd, info)) =
                        self.resolve_target_window(&step.app_id, &step.window_id, "", &windows)
                    else {
                        return Err(make_err("not_found", "Target window not found for focus."));
                    };
                    self.policy
                        .enforce_window(&info, allow_elevated)
                        .map_err(map_err)?;
                    focus_hwnd_strict(hwnd).map_err(map_err)?;
                    self.last_target_window = Some(info);
                    focused_target_hwnd = Some(hwnd);
                }
            }
            "click" | "double_click" | "right_click" => {
                let right = step.op == "right_click";
                let double = step.op == "double_click";
                if !step.ref_id.is_empty() {
                    let stored = self.refs.get(&step.ref_id).cloned().ok_or_else(|| {
                        make_err(
                            "stale_ref",
                            &format!("UI ref {} not found; re-observe first.", step.ref_id),
                        )
                    })?;
                    check_ref_target(&stored)?;
                    if !right && !double && try_uia_invoke(&stored) {
                        return Ok((
                            StepReport {
                                index: idx,
                                op: step.op.clone(),
                                status: "ok".to_string(),
                                target: target_label,
                                detail: "uia_invoke".to_string(),
                                error_code: String::new(),
                            },
                            None,
                        ));
                    }
                    if block_system_input {
                        return Err(make_err(
                            "blocked",
                            "Element does not expose UIA InvokePattern and system HID input is disabled.",
                        ));
                    }
                    // Live re-query bounds + strict focus + occlusion hit-test before HID fallback.
                    let bounds = query_live_bounds(&stored).map_err(map_err)?;
                    let cx = bounds.x + bounds.width / 2;
                    let cy = bounds.y + bounds.height / 2;
                    focus_hwnd_strict(stored.hwnd).map_err(map_err)?;
                    thread::sleep(Duration::from_millis(25));
                    if is_point_occluded(stored.hwnd, cx, cy) {
                        return Err(make_err(
                            "occluded",
                            &format!(
                                "Point ({cx},{cy}) for {} is occluded by another window.",
                                step.ref_id
                            ),
                        ));
                    }
                    self.input.click(cx, cy, right, double).map_err(map_err)?;
                } else {
                    if block_system_input {
                        return Err(make_err(
                            "blocked",
                            "Coordinate click disabled by block_system_input.",
                        ));
                    }
                    let (x, y) = (
                        step.x.unwrap_or(0.0).round() as i32,
                        step.y.unwrap_or(0.0).round() as i32,
                    );
                    check_point_policy(x, y)?;
                    self.input.click(x, y, right, double).map_err(map_err)?;
                }
            }
            "move" => {
                if block_system_input {
                    return Err(make_err(
                        "blocked",
                        "Pointer move disabled by block_system_input.",
                    ));
                }
                let (x, y) = if !step.ref_id.is_empty() {
                    let stored = self.refs.get(&step.ref_id).cloned().ok_or_else(|| {
                        make_err("stale_ref", &format!("UI ref {} not found.", step.ref_id))
                    })?;
                    check_ref_target(&stored)?;
                    let b = query_live_bounds(&stored).map_err(map_err)?;
                    (b.x + b.width / 2, b.y + b.height / 2)
                } else {
                    let (x, y) = (
                        step.x.unwrap_or(0.0).round() as i32,
                        step.y.unwrap_or(0.0).round() as i32,
                    );
                    check_point_policy(x, y)?;
                    (x, y)
                };
                self.input.move_cursor(x, y).map_err(map_err)?;
            }
            "drag" => {
                if block_system_input {
                    return Err(make_err("blocked", "Drag disabled by block_system_input."));
                }
                let (x, y) = (
                    step.x.unwrap_or(0.0).round() as i32,
                    step.y.unwrap_or(0.0).round() as i32,
                );
                let (tx, ty) = (
                    step.to_x.unwrap_or(0.0).round() as i32,
                    step.to_y.unwrap_or(0.0).round() as i32,
                );
                check_point_policy(x, y)?;
                check_point_policy(tx, ty)?;
                self.input.drag(x, y, tx, ty, cancel).map_err(map_err)?;
            }
            "scroll" => {
                if block_system_input {
                    return Err(make_err(
                        "blocked",
                        "Scroll disabled by block_system_input.",
                    ));
                }
                let at = match (step.x, step.y) {
                    (Some(x), Some(y)) => Some((x.round() as i32, y.round() as i32)),
                    _ => None,
                };
                if let Some((x, y)) = at {
                    check_point_policy(x, y)?;
                }
                self.input
                    .scroll(&step.direction, step.amount, at)
                    .map_err(map_err)?;
            }
            "type" => {
                if !step.ref_id.is_empty() {
                    let stored = self.refs.get(&step.ref_id).cloned().ok_or_else(|| {
                        make_err("stale_ref", &format!("UI ref {} not found.", step.ref_id))
                    })?;
                    check_ref_target(&stored)?;
                    if try_uia_set_value(&stored, &step.text, step.clear).map_err(map_err)? {
                        return Ok((
                            StepReport {
                                index: idx,
                                op: step.op.clone(),
                                status: "ok".to_string(),
                                target: target_label,
                                detail: "uia_value".to_string(),
                                error_code: String::new(),
                            },
                            None,
                        ));
                    }
                    if block_system_input {
                        return Err(make_err(
                            "blocked",
                            "Control does not expose UIA ValuePattern and system HID input is disabled.",
                        ));
                    }
                    // Live re-verification before HID typing/clearing (prevents wiping wrong control).
                    let b = query_live_bounds(&stored).map_err(map_err)?;
                    let cx = b.x + b.width / 2;
                    let cy = b.y + b.height / 2;
                    focus_hwnd_strict(stored.hwnd).map_err(map_err)?;
                    thread::sleep(Duration::from_millis(20));
                    if is_point_occluded(stored.hwnd, cx, cy) {
                        return Err(make_err(
                            "occluded",
                            &format!(
                                "Control {} at ({cx},{cy}) is occluded; refusing HID typing.",
                                step.ref_id
                            ),
                        ));
                    }
                    self.input.click(cx, cy, false, false).map_err(map_err)?;
                    focus_element_strict(&stored, &step.ref_id).map_err(map_err)?;
                } else if block_system_input {
                    return Err(make_err(
                        "blocked",
                        "Typing without UI ref disabled by block_system_input.",
                    ));
                }
                if step.clear {
                    self.input.send_key_combo("ctrl+a").map_err(map_err)?;
                    self.input.send_key_combo("backspace").map_err(map_err)?;
                }
                self.input
                    .type_unicode(&step.text, cancel)
                    .map_err(map_err)?;
            }
            "key" | "press" | "hotkey" => {
                if block_system_input {
                    return Err(make_err(
                        "blocked",
                        "Keyboard HID disabled by block_system_input.",
                    ));
                }
                self.policy.check_hotkey(&step.key).map_err(map_err)?;
                self.input.send_key_combo(&step.key).map_err(map_err)?;
            }
            other => {
                return Err(make_err(
                    "bad_request",
                    &format!("Unsupported op {other:?}."),
                ));
            }
        }

        Ok((
            StepReport {
                index: idx,
                op: step.op.clone(),
                status: "ok".to_string(),
                target: target_label,
                detail: String::new(),
                error_code: String::new(),
            },
            focused_target_hwnd,
        ))
    }
}

impl DesktopPlatform for PlatformBackend {
    fn hello(&mut self, params: &HelloParams) -> Result<DesktopState, HelperError> {
        self.policy.update(params);
        let windows = self.visible_windows();
        Ok(self.base_state(windows))
    }

    fn list_apps(&mut self) -> Result<(DesktopState, Vec<WindowInfo>), HelperError> {
        let windows = self.visible_windows();
        let state = self.base_state(windows.clone());
        Ok((state, windows))
    }

    fn observe(
        &mut self,
        params: &ObserveParams,
        cancel: &Arc<AtomicBool>,
    ) -> Result<ObserveResult, HelperError> {
        let need_tree = params.mode != "screenshot";
        let need_shot = params.mode != "ui_tree";
        let explicit = !params.app_id.is_empty() || !params.window_id.is_empty();

        let (mut state, target_hwnd) = if need_tree {
            self.observe_state(
                &params.app_id,
                &params.window_id,
                params.max_depth.clamp(1, MAX_UIA_DEPTH),
                params.max_elements.clamp(10, 300),
                true,
                cancel,
            )?
        } else {
            let all_windows = enumerate_windows();
            let visible = self.visible_windows();
            if explicit {
                let Some((hwnd, info)) =
                    self.resolve_target_window(&params.app_id, &params.window_id, "", &all_windows)
                else {
                    return Err(HelperError::new(
                        "not_found",
                        "Target window was not found for screenshot.",
                    ));
                };
                self.policy.check_window_allowed(&info)?;
                (self.base_state(visible), Some(hwnd))
            } else {
                if let Some(fg) = foreground_window_info() {
                    self.policy.check_window_allowed(&fg)?;
                }
                (self.base_state(visible), None)
            }
        };

        let screenshot = if need_shot {
            let capture_hwnd = if explicit { target_hwnd } else { None };
            let mask_rects = if capture_hwnd.is_none() {
                self.disallowed_window_rects()?
            } else {
                Vec::new()
            };
            let (shot, masked_count) = capture_png(capture_hwnd, &state.display, &mask_rects)?;
            if masked_count > 0 {
                state.observation_notes.push(format!(
                    "Masked {masked_count} disallowed/unidentified window(s) in desktop screenshot"
                ));
            }
            Some(shot)
        } else {
            None
        };

        Ok(ObserveResult { state, screenshot })
    }

    fn act(
        &mut self,
        params: &ActParams,
        cancel: &Arc<AtomicBool>,
    ) -> Result<ActResult, HelperError> {
        let total_steps = params.steps.len();
        let allow_elevated = params.allow_elevated || self.policy.allow_elevated;
        let mut reports = Vec::with_capacity(total_steps);
        let mut stop_reason = String::new();
        let mut warning = String::new();

        self.input.begin_batch();
        let mut foreground_mutated = false;

        for (i, step) in params.steps.iter().enumerate() {
            let idx = i + 1;
            if cancel.load(Ordering::SeqCst) {
                reports.push(StepReport {
                    index: idx,
                    op: step.op.clone(),
                    status: "stopped".to_string(),
                    target: String::new(),
                    detail: "Batch cancelled cooperatively before step execution.".to_string(),
                    error_code: "unavailable".to_string(),
                });
                stop_reason = "step_failed".to_string();
                break;
            }
            // Check human takeover on HID batches AND on foreground UIA mutations (without false-triggering
            // background non-interactive desktop sessions where foreground is NULL or unrelated).
            let takeover_active = self.input.is_hid_engaged() || foreground_mutated;
            if i > 0 && takeover_active && self.input.check_user_input_activity() {
                reports.push(StepReport {
                    index: idx,
                    op: step.op.clone(),
                    status: "stopped".to_string(),
                    target: String::new(),
                    detail:
                        "User physical pointer/keyboard input detected; yielding desktop control."
                            .to_string(),
                    error_code: "human_takeover".to_string(),
                });
                stop_reason = "human_takeover".to_string();
                warning = "Aborted remaining steps because physical human input was detected."
                    .to_string();
                break;
            }

            let has_more = i + 1 < total_steps;
            let pre_fg_token = foreground_window_info().map(|w| w.window_id);
            let step_targets_foreground = if !step.ref_id.is_empty() {
                self.refs
                    .get(&step.ref_id)
                    .is_some_and(|s| foreground_root_matches(s.hwnd))
            } else {
                !matches!(step.op.as_str(), "wait" | "wait_text")
            };
            let pre_win_ids: HashSet<String> = if has_more {
                let pre_enum = enumerate_windows_checked(false);
                if pre_enum.incomplete {
                    reports.push(StepReport {
                        index: idx,
                        op: step.op.clone(),
                        status: "stopped".to_string(),
                        target: String::new(),
                        detail: "Window enumeration incomplete before step; stopping batch (fail-closed)."
                            .to_string(),
                        error_code: "unavailable".to_string(),
                    });
                    stop_reason = "step_failed".to_string();
                    warning = "Stopped batch because visible window enumeration was incomplete."
                        .to_string();
                    break;
                }
                pre_enum
                    .windows
                    .into_iter()
                    .filter(|w| !w.is_minimized && w.bounds.is_some())
                    .map(|w| w.window_id)
                    .collect()
            } else {
                HashSet::new()
            };

            let focused_hwnd = match self.execute_one_step(
                idx,
                step,
                params.block_system_input,
                allow_elevated,
                cancel,
            ) {
                Ok((rep, focused)) => {
                    reports.push(rep);
                    if step_targets_foreground && !matches!(step.op.as_str(), "wait" | "wait_text")
                    {
                        foreground_mutated = true;
                    }
                    focused
                }
                Err(boxed) => {
                    let (rep, stop) = *boxed;
                    reports.push(rep);
                    stop_reason = stop.to_string();
                    break;
                }
            };

            if sleep_cancellable(20, cancel) {
                stop_reason = "step_failed".to_string();
                warning = "Batch cancelled after step completed.".to_string();
                break;
            }

            // Unified fail-closed stop gates after EVERY step when more steps remain (including wait/move/focus!).
            if has_more {
                let post_enum = enumerate_windows_checked(false);
                if post_enum.incomplete {
                    stop_reason = "step_failed".to_string();
                    warning = format!(
                        "Stopped batch after step {idx} because visible window enumeration was incomplete (fail-closed)."
                    );
                    break;
                }
                let new_windows: Vec<&WindowInfo> = post_enum
                    .windows
                    .iter()
                    .filter(|w| {
                        !w.is_minimized && w.bounds.is_some() && !pre_win_ids.contains(&w.window_id)
                    })
                    .collect();
                if !new_windows.is_empty() {
                    stop_reason = "dialog_opened".to_string();
                    warning = format!(
                        "Stopped batch after step {idx} because a new window/dialog appeared ({:?}).",
                        new_windows[0].title
                    );
                    break;
                }
                if step.op == "focus" {
                    // After ``focus``, verify the intended window STILL holds foreground (catches preemption by window B!).
                    if let Some(expected_hwnd) = focused_hwnd
                        && !foreground_root_matches(expected_hwnd)
                    {
                        stop_reason = "app_changed".to_string();
                        warning = format!(
                            "Stopped batch after step {idx} because another window preempted focus after focus()."
                        );
                        break;
                    }
                } else {
                    let next_step = &params.steps[i + 1];
                    let requires_fg_proof = self.input.is_hid_engaged()
                        || (next_step.ref_id.is_empty()
                            && !matches!(next_step.op.as_str(), "wait" | "wait_text"));
                    let after_fg = foreground_window_info();
                    if let Some(msg) = evaluate_foreground_gate(
                        idx,
                        &step.op,
                        requires_fg_proof,
                        pre_fg_token.as_deref(),
                        after_fg.as_ref(),
                    ) {
                        stop_reason = "app_changed".to_string();
                        warning = msg;
                        break;
                    }
                }
            }
        }

        if let Err(rel_err) = self.input.release_held_inputs() {
            if !warning.is_empty() {
                warning.push(' ');
            }
            warning.push_str(&rel_err.message);
        }

        // Skip expensive post-act UIA walk when cancelled so shutdown settles promptly!
        let state = if cancel.load(Ordering::SeqCst) {
            self.base_state(Vec::new())
        } else {
            let (target_app, target_win) = self
                .last_target_window
                .as_ref()
                .map(|w| (w.app_id.clone(), w.window_id.clone()))
                .unwrap_or_default();
            self.observe_state(
                &target_app,
                &target_win,
                DEFAULT_UIA_DEPTH,
                150,
                false,
                cancel,
            )
            .map(|(s, _)| s)
            .unwrap_or_else(|_| self.base_state(self.visible_windows()))
        };

        Ok(ActResult {
            state,
            steps: reports,
            stop_reason,
            warning,
            total_steps,
        })
    }

    fn app(&mut self, params: &AppParams) -> Result<AppActionResult, HelperError> {
        let allow_elevated = params.allow_elevated || self.policy.allow_elevated;
        if params.action == "open" {
            let target = if params.app_id.is_empty() {
                &params.app_name
            } else {
                &params.app_id
            };
            self.policy.check_app_token(target)?;
            let resolved_exe = resolve_trusted_windows_exe(target)?;
            self.policy
                .check_app_token(&resolved_exe.to_string_lossy())?;
            launch_app(&resolved_exe)?;
            thread::sleep(Duration::from_millis(250));
            let no_cancel = AtomicBool::new(false);
            let (state, _) = self
                .observe_state(
                    &params.app_id,
                    "",
                    DEFAULT_UIA_DEPTH,
                    150,
                    false,
                    &no_cancel,
                )
                .unwrap_or_else(|_| (self.base_state(self.visible_windows()), None));
            return Ok(AppActionResult {
                state,
                warning: String::new(),
            });
        }

        let windows = enumerate_windows();
        let Some((hwnd, info)) = self.resolve_target_window(
            &params.app_id,
            &params.window_id,
            &params.app_name,
            &windows,
        ) else {
            return Err(HelperError::new(
                "not_found",
                "Target application window was not found.",
            ));
        };
        self.policy.enforce_window(&info, allow_elevated)?;
        let warning = manage_hwnd(hwnd, &params.action)?;
        thread::sleep(Duration::from_millis(80));
        let no_cancel = AtomicBool::new(false);
        let (state, _) = self
            .observe_state(
                &info.app_id,
                &info.window_id,
                DEFAULT_UIA_DEPTH,
                150,
                false,
                &no_cancel,
            )
            .unwrap_or_else(|_| (self.base_state(self.visible_windows()), None));
        Ok(AppActionResult { state, warning })
    }

    fn clipboard(&mut self, params: &ClipboardParams) -> Result<ClipboardResult, HelperError> {
        match params.action.as_str() {
            "read" => {
                let (text, truncated) = read_clipboard_text()?;
                Ok(ClipboardResult { text, truncated })
            }
            "write" => {
                write_clipboard_text(&params.text)?;
                Ok(ClipboardResult {
                    text: params.text.clone(),
                    truncated: false,
                })
            }
            other => Err(HelperError::new(
                "bad_request",
                format!("Invalid clipboard action {other:?}."),
            )),
        }
    }

    fn wait(
        &mut self,
        params: &WaitParams,
        cancel: &Arc<AtomicBool>,
    ) -> Result<AppActionResult, HelperError> {
        let timeout_ms = params.timeout_ms.clamp(100, 15000);
        let timeout = Duration::from_millis(timeout_ms);
        let start = Instant::now();
        let mut matched = true;
        match params.until.as_str() {
            "delay" => {
                if sleep_cancellable(timeout_ms, cancel) {
                    return Err(HelperError::new("unavailable", "Wait cancelled in flight."));
                }
            }
            "window" => {
                matched = false;
                while start.elapsed() < timeout {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(HelperError::new("unavailable", "Wait cancelled in flight."));
                    }
                    let windows = self.visible_windows();
                    if self
                        .resolve_target_window(&params.app_id, &params.window_id, "", &windows)
                        .is_some()
                    {
                        matched = true;
                        break;
                    }
                    if sleep_cancellable(80, cancel) {
                        return Err(HelperError::new("unavailable", "Wait cancelled in flight."));
                    }
                }
            }
            "text" => {
                matched = false;
                let needle = params.text.to_lowercase();
                while start.elapsed() < timeout {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(HelperError::new("unavailable", "Wait cancelled in flight."));
                    }
                    if let Ok((state, _)) = self.observe_state(
                        &params.app_id,
                        &params.window_id,
                        DEFAULT_UIA_DEPTH,
                        150,
                        false,
                        cancel,
                    ) {
                        let found = state.elements.iter().any(|e| {
                            e.name.to_lowercase().contains(&needle)
                                || e.value.to_lowercase().contains(&needle)
                        });
                        if found {
                            return Ok(AppActionResult {
                                state,
                                warning: String::new(),
                            });
                        }
                    }
                    if sleep_cancellable(120, cancel) {
                        return Err(HelperError::new("unavailable", "Wait cancelled in flight."));
                    }
                }
            }
            other => {
                return Err(HelperError::new(
                    "bad_request",
                    format!("Invalid wait condition {other:?}."),
                ));
            }
        }
        let warning = if matched {
            String::new()
        } else {
            format!(
                "Wait condition until={:?} timed out after {timeout_ms}ms without matching.",
                params.until
            )
        };
        let (state, _) = self
            .observe_state(
                &params.app_id,
                &params.window_id,
                DEFAULT_UIA_DEPTH,
                150,
                false,
                cancel,
            )
            .unwrap_or_else(|_| (self.base_state(self.visible_windows()), None));
        Ok(AppActionResult { state, warning })
    }

    fn release_held_inputs(&mut self) -> Result<(), HelperError> {
        self.input.release_held_inputs()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_guard_fails_closed_on_empty_token_and_enforces_exact_allowlist() {
        let mut guard = PolicyGuard::default();
        guard.update(&HelloParams {
            allow_elevated: false,
            allow_agent_host: false,
            blocked_apps: vec!["1password".into(), "sh".into(), "cmd".into()],
            allowed_apps: vec!["notepad".into()],
            blocked_hotkeys: vec![],
        });

        assert!(
            guard.check_app_token("").is_err(),
            "empty token must fail closed"
        );
        assert!(
            guard.is_app_disallowed(""),
            "empty app id must be treated as disallowed"
        );
        assert!(guard.check_app_token("1Password.exe").is_err());
        assert!(guard.check_app_token("1password-cli").is_err());
        assert!(
            guard
                .check_app_token(r"C:\Windows\System32\cmd.exe")
                .is_err()
        );
        assert!(guard.check_app_token("evil_notepad.exe").is_err());
        assert!(
            guard
                .check_app_token(r"C:\Windows\System32\notepad.exe")
                .is_ok()
        );
        assert!(
            !guard.is_app_disallowed(r"C:\Windows\System32\notepad.exe"),
            "allowlisted notepad must be permitted in list/masking"
        );
        assert!(
            guard.is_app_disallowed("photoshop.exe"),
            "non-allowlisted app must be disallowed in list AND desktop screenshot masking when allowlist is set"
        );

        let mut block_only = PolicyGuard::default();
        block_only.update(&HelloParams {
            allow_elevated: false,
            allow_agent_host: false,
            blocked_apps: vec!["sh".into()],
            allowed_apps: vec![],
            blocked_hotkeys: vec![],
        });
        assert!(
            !block_only.is_app_disallowed("photoshop.exe"),
            "'sh' must not match photoshop"
        );

        // Zero PID or process_create_time MUST fail closed in enforce_window().
        let zero_ctime_win = WindowInfo {
            window_id: "w:1:100:0".to_string(),
            app_id: "notepad".to_string(),
            pid: 100,
            process_create_time: 0,
            ..Default::default()
        };
        assert!(
            guard.enforce_window(&zero_ctime_win, false).is_err(),
            "zero process_create_time must fail closed"
        );
        let valid_win = WindowInfo {
            window_id: "w:1:100:99999".to_string(),
            app_id: "notepad".to_string(),
            pid: 100,
            process_create_time: 99999,
            ..Default::default()
        };
        assert!(guard.enforce_window(&valid_win, false).is_ok());

        // Hotkey superset blocking in native PolicyGuard!
        for blocked in [
            "alt+f4",
            "alt+shift+f4",
            "alt+f4+x",
            "win+shift+l",
            "cmd+shift+l",
            "ctrl+alt+shift+delete",
        ] {
            assert!(
                guard.check_hotkey(blocked).is_err(),
                "Expected native PolicyGuard to block hotkey superset {blocked:?}"
            );
        }
        assert!(guard.check_hotkey("ctrl+c").is_ok());
        assert!(guard.check_hotkey("ctrl+shift+s").is_ok());
    }

    #[test]
    fn sleep_cancellable_aborts_promptly_when_flag_is_set() {
        let flag = Arc::new(AtomicBool::new(true));
        let start = Instant::now();
        assert!(sleep_cancellable(5000, &flag));
        assert!(start.elapsed() < Duration::from_millis(100));
    }

    #[test]
    fn foreground_gate_fails_closed_when_both_none_for_hid_or_untargeted_steps() {
        // Both None with untargeted/HID step (e.g. wait -> type, move -> click, or HID engaged) MUST stop fail-closed!
        let msg = evaluate_foreground_gate(1, "wait", true, None, None);
        assert!(
            msg.as_deref().unwrap_or("").contains("fail-closed"),
            "expected fail-closed stop on (None, None) when foreground proof required, got {msg:?}"
        );

        // Consecutive pure ref-bound UIA steps with zero HID in non-interactive session may continue.
        assert!(evaluate_foreground_gate(1, "click", false, None, None).is_none());

        // Same foreground token continues; changed/lost foreground stops.
        let win_a = WindowInfo {
            window_id: "w:10:100:999".to_string(),
            title: "WinA".to_string(),
            ..Default::default()
        };
        let win_b = WindowInfo {
            window_id: "w:20:100:999".to_string(),
            title: "WinB".to_string(),
            ..Default::default()
        };
        assert!(
            evaluate_foreground_gate(1, "click", true, Some("w:10:100:999"), Some(&win_a))
                .is_none()
        );
        assert!(
            evaluate_foreground_gate(1, "click", true, Some("w:10:100:999"), Some(&win_b))
                .is_some()
        );
        assert!(evaluate_foreground_gate(1, "click", false, Some("w:10:100:999"), None).is_some());
        assert!(evaluate_foreground_gate(1, "click", false, None, Some(&win_b)).is_some());
        assert!(evaluate_foreground_gate(1, "focus", true, None, None).is_none());
    }

    #[test]
    fn host_ancestor_self_guard_refuses_even_when_app_is_allowlisted() {
        let mut ancestors = HashSet::new();
        ancestors.insert(7777);
        let mut guard = PolicyGuard::with_host_ancestors(ancestors);
        guard.update(&HelloParams {
            allow_elevated: false,
            allow_agent_host: false,
            blocked_apps: vec![],
            allowed_apps: vec!["code".into()],
            blocked_hotkeys: vec![],
        });

        let host_ide = WindowInfo {
            window_id: "w:99:1e61:12345".to_string(),
            app_id: "code".to_string(),
            pid: 7777,
            process_create_time: 12345,
            ..Default::default()
        };
        let sibling_ide = WindowInfo {
            window_id: "w:aa:2222:12345".to_string(),
            app_id: "code".to_string(),
            pid: 8738,
            process_create_time: 12345,
            ..Default::default()
        };

        // Host ancestor PID MUST be blocked, hidden, and masked even when its app name is allowlisted!
        assert!(guard.is_window_disallowed(&host_ide));
        let err = guard
            .enforce_window(&host_ide, false)
            .expect_err("host ancestor window must be refused to prevent self-approval");
        assert_eq!(err.code, "blocked");
        assert!(err.message.contains("self-approval"));

        // Non-ancestor sibling instance of allowlisted IDE remains permitted.
        assert!(!guard.is_window_disallowed(&sibling_ide));
        assert!(guard.enforce_window(&sibling_ide, false).is_ok());

        // Explicit test override allow_agent_host=true unlocks host window.
        guard.update(&HelloParams {
            allow_elevated: false,
            allow_agent_host: true,
            blocked_apps: vec![],
            allowed_apps: vec!["code".into()],
            blocked_hotkeys: vec![],
        });
        assert!(!guard.is_window_disallowed(&host_ide));
        assert!(guard.enforce_window(&host_ide, false).is_ok());
    }
}
