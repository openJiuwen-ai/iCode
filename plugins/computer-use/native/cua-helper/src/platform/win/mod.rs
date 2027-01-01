// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

mod capture;
mod conditions;
mod events;
mod guards;
mod input;
mod polling;
mod refresh;
use polling::sleep_cancellable;
mod target;
mod transitions;
mod uia;
mod windows_util;

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HWND;

use crate::platform::{
    ActResult, AppActionResult, ClipboardResult, DesktopPlatform, ObserveResult,
};
use crate::protocol::{
    ActParams, AppParams, Bounds, ClipboardParams, DesktopState, HelloParams, HelperError,
    MAX_UIA_DEPTH, ObserveParams, StepInput, StepReport, WaitParams, WindowInfo,
};

use self::capture::capture_png;
use self::input::InputController;
use self::target::KeyboardTarget;
use self::uia::{
    PublishedView, Sample, SampleLimits, StoredRef, UiaContext, has_keyboard_focus,
    query_live_bounds, try_uia_focus, try_uia_invoke, try_uia_set_value,
};
use self::windows_util::{
    detect_host_ancestor_pids, enable_dpi_awareness, enumerate_windows, enumerate_windows_checked,
    focus_hwnd_strict, foreground_hwnd, foreground_root_matches, foreground_window_info,
    get_display_info, is_point_occluded, launch_app, manage_hwnd, parse_window_token,
    read_clipboard_text, reject_window_chrome_drag, resolve_trusted_windows_exe,
    verify_window_identity, window_info_at_point, window_info_for_hwnd, write_clipboard_text,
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
        "enter" | "return" => "enter".to_string(),
        "backspace" | "bs" => "backspace".to_string(),
        "del" | "delete" => "delete".to_string(),
        "esc" | "escape" => "escape".to_string(),
        "pageup" | "pgup" => "pageup".to_string(),
        "pagedown" | "pgdn" => "pagedown".to_string(),
        "left" | "arrowleft" => "left".to_string(),
        "right" | "arrowright" => "right".to_string(),
        "up" | "arrowup" => "up".to_string(),
        "down" | "arrowdown" => "down".to_string(),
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
                format_elevated_window_error(&info.title),
            ));
        }
        Ok(())
    }
}

fn format_elevated_window_error(title: &str) -> String {
    const PREFIX: &str = "Target window is elevated (Windows UIPI blocks automation)";
    if title.is_empty() {
        return format!("{PREFIX}.");
    }
    format!("{PREFIX}: {}.", format_bounded_debug_label(title, 64))
}

fn format_bounded_debug_label(text: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(max_chars.min(text.len()) + 4);
    out.push('"');
    let mut used = 0usize;
    let mut truncated = false;
    for ch in text.chars() {
        let escaped: String = ch.escape_debug().collect();
        let len = escaped.chars().count();
        if used + len > max_chars {
            truncated = true;
            break;
        }
        out.push_str(&escaped);
        used += len;
    }
    if truncated {
        out.push('…');
    }
    out.push('"');
    out
}

// A caption is application-controlled content, never process identity.
fn matches_process(info: &WindowInfo, name: &str) -> bool {
    let token = name.trim().to_lowercase();
    !token.is_empty() && (info.app_id == token || info.process_name.to_lowercase() == token)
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

const UNCERTAIN_HUMAN_TAKEOVER: &str = "uncertain_human_takeover";

fn stop_reason_for_code(code: &str) -> &'static str {
    match code {
        "elevated_target" => "elevated_target",
        "occluded" => "occluded",
        "human_takeover" | UNCERTAIN_HUMAN_TAKEOVER => "human_takeover",
        _ => "step_failed",
    }
}

fn push_warning(warning: &mut String, note: &str) {
    if note.is_empty() || warning.contains(note) {
        return;
    }
    if !warning.is_empty() {
        warning.push(' ');
    }
    warning.push_str(note);
}

fn reconcile_step_outcome(
    idx: usize,
    op: &str,
    ref_id: &str,
    result: StepExecResult,
    post_check: Result<(), HelperError>,
    warning: &mut String,
) -> StepExecResult {
    if let Err(err) = post_check {
        let sent = match &result {
            Ok(_) => true,
            Err(outcome) => outcome.0.status == "uncertain",
        };
        if err.code == "human_takeover" {
            let err = if sent {
                mark_uncertain(HelperError::new(
                    "human_takeover",
                    "User input during desktop operation.",
                ))
            } else {
                HelperError::new("human_takeover", "User input during desktop operation.")
            };
            return Err(Box::new(step_error_report(
                idx,
                op,
                ref_id,
                &err.code,
                &err.message,
            )));
        }
        return match result {
            Ok(_) => {
                let err = mark_uncertain(err);
                Err(Box::new(step_error_report(
                    idx,
                    op,
                    ref_id,
                    &err.code,
                    &err.message,
                )))
            }
            Err(boxed) => {
                push_warning(warning, &err.message);
                Err(boxed)
            }
        };
    }
    result
}

fn step_error_report(
    index: usize,
    op: &str,
    target: &str,
    code: &str,
    detail: &str,
) -> (StepReport, &'static str) {
    let (status, error_code) = match code {
        "uncertain" => ("uncertain", "unavailable"),
        UNCERTAIN_HUMAN_TAKEOVER => ("uncertain", "human_takeover"),
        _ => ("error", code),
    };
    (
        StepReport {
            index,
            op: op.to_string(),
            status: status.to_string(),
            target: target.to_string(),
            detail: detail.to_string(),
            error_code: error_code.to_string(),
        },
        stop_reason_for_code(code),
    )
}

/// Check after blocking target queries. Cleanup/key-up must never use this gate.
fn before_input(cancel: &AtomicBool) -> Result<(), HelperError> {
    if cancel.load(Ordering::SeqCst) {
        return Err(HelperError::new(
            "unavailable",
            "Operation cancelled while executing.",
        ));
    }
    Ok(())
}

/// Convert any post-side-effect failure into ``uncertain`` so callers never treat dispatched input as rejected.
/// Preserves ``human_takeover`` so the batch stop reason and host takeover latch remain intact.
pub(super) fn mark_uncertain(err: HelperError) -> HelperError {
    match err.code.as_str() {
        "uncertain" | UNCERTAIN_HUMAN_TAKEOVER => err,
        "human_takeover" => HelperError::new(UNCERTAIN_HUMAN_TAKEOVER, err.message),
        _ => HelperError::new("uncertain", err.message),
    }
}

// A provider must finish every blocking query before entering this boundary.
// The caller chooses activity scope at admission, never at the provider call site.
#[derive(Clone, Copy)]
struct Dispatch<'a> {
    cancel: &'a AtomicBool,
    activity: &'a dyn Fn() -> Result<(), HelperError>,
}
impl<'a> Dispatch<'a> {
    fn check(self) -> Result<(), HelperError> {
        (self.activity)()?;
        before_input(self.cancel)
    }
    // Sample after each provider read, before interpreting even a failed
    // query or attempting a fallback.
    fn read<T>(self, value: T) -> Result<T, HelperError> {
        self.check()?;
        Ok(value)
    }

    fn name_matches(
        self,
        expected: &str,
        read: impl FnOnce() -> windows::core::Result<windows::core::BSTR>,
    ) -> Result<bool, HelperError> {
        Ok(self
            .read(read())?
            .is_ok_and(|name| uia::control_name(name) == expected))
    }

    fn commit<T>(self, send: impl FnOnce() -> Result<T, HelperError>) -> Result<T, HelperError> {
        self.check()?;
        send()
    }
    #[cfg(test)]
    fn quiet(cancel: &'a AtomicBool) -> Self {
        Self {
            cancel,
            activity: &|| Ok(()),
        }
    }
}

fn verify_deferred_selector_with(
    gate: Dispatch<'_>,
    expected_role: &str,
    expected_name: &str,
    read_role: impl FnOnce() -> Option<&'static str>,
    read_name: impl FnOnce() -> windows::core::Result<windows::core::BSTR>,
) -> Result<(), HelperError> {
    if !expected_role.is_empty() && gate.read(read_role())? != Some(expected_role) {
        return Err(HelperError::new(
            "stale_ref",
            format!("Deferred control role changed before dispatch (expected '{expected_role}')."),
        ));
    }
    if !expected_name.is_empty() && !gate.name_matches(expected_name, read_name)? {
        return Err(HelperError::new(
            "stale_ref",
            format!("Deferred control name changed before dispatch (expected '{expected_name}')."),
        ));
    }
    Ok(())
}

fn clear_field(
    cancel: &AtomicBool,
    mut send: impl FnMut(&str) -> Result<(), HelperError>,
) -> Result<(), HelperError> {
    for (idx, key) in ["ctrl+a", "backspace"].into_iter().enumerate() {
        let step_res = before_input(cancel).and_then(|()| send(key));
        if let Err(err) = step_res {
            return Err(if idx > 0 { mark_uncertain(err) } else { err });
        }
    }
    Ok(())
}

fn focus_element_strict(
    stored: &StoredRef,
    ref_id: &str,
    gate: Dispatch<'_>,
) -> Result<(), HelperError> {
    focus_hwnd_strict(stored.hwnd, stored.pid, stored.process_create_time, gate)?;
    if !gate.commit(|| Ok(try_uia_focus(stored)))? {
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

// A frame can support pointer input even when the window has no keyboard focus.
struct CapturedFrame {
    keyboard: Option<KeyboardTarget>,
    window: WindowInfo,
}

/// Immutable input baseline for one `act` batch so in-batch target updates (e.g. `wait_text`)
/// cannot rewrite the screenshot geometry or keyboard focus verified before the batch began.
struct InputBaseline {
    window: Option<WindowInfo>,
    keyboard: Option<KeyboardTarget>,
}

/// Frozen before any blocking enumeration or UIA query for this step.
struct StepAdmission {
    block_system_input: bool,
    allow_elevated: bool,
}

impl InputBaseline {
    fn capture(frame: Option<CapturedFrame>, last_target: Option<&WindowInfo>) -> Self {
        match frame {
            Some(f) => Self {
                window: Some(f.window),
                keyboard: f.keyboard,
            },
            None => Self {
                window: last_target.cloned(),
                keyboard: None,
            },
        }
    }
}

pub struct PlatformBackend {
    // Field drop order invariant: ``refs`` holds COM ``IUIAutomationElement`` pointers and MUST drop
    // BEFORE ``uia`` drops ``ComGuard`` (CoUninitialize)!
    local_refresh: bool,
    watch: Option<events::Watch>,
    view: PublishedView,
    input: InputController,
    frame_pending: Option<CapturedFrame>,
    last_target_window: Option<WindowInfo>,
    policy: PolicyGuard,
    uia: UiaContext,
}

// Subsequent refresh and follow-up capture must use the actual match, even
// when a different window was observed before the batch.
fn adopt_wait_target(last: &mut Option<WindowInfo>, matched: &WindowInfo) -> bool {
    let switched = last
        .as_ref()
        .is_none_or(|previous| !previous.window_id.eq_ignore_ascii_case(&matched.window_id));
    *last = Some(matched.clone());
    switched
}

// Local refresh skips UIA reads for unchanged static labels, so it must be disabled
// whenever verification (expect/checkpoint/track_refs) requires a fresh complete sample.
fn can_attempt_local_refresh(
    params: &ActParams,
    stop_reason: &str,
    warning: &str,
    baseline_empty: bool,
    hid_engaged: bool,
) -> bool {
    !params.require_full_refresh
        && params.track_refs.is_empty()
        && !params.steps.iter().any(|s| s.checkpoint)
        && stop_reason.is_empty()
        && warning.is_empty()
        && !baseline_empty
        && !hid_engaged
}

fn refresh_wait_target(hwnd: HWND, fallback: WindowInfo) -> WindowInfo {
    window_info_for_hwnd(hwnd, foreground_hwnd().unwrap_or_default(), false)
        .filter(|live| live.window_id.eq_ignore_ascii_case(&fallback.window_id))
        .unwrap_or(fallback)
}

fn wait_for_launch(
    before: &windows_util::WindowEnumResult,
    pid: u32,
    mut sample: impl FnMut() -> Option<windows_util::WindowEnumResult>,
    mut pause: impl FnMut() -> bool,
) -> Option<WindowInfo> {
    if before.incomplete {
        return None;
    }
    loop {
        let current = sample()?;
        if current.incomplete {
            return None;
        }
        let mut candidates = current.windows.into_iter().filter(|w| {
            w.pid == pid
                && !before
                    .windows
                    .iter()
                    .any(|old| old.window_id == w.window_id)
        });
        if let Some(window) = candidates.next() {
            return (window.process_create_time != 0 && candidates.next().is_none())
                .then_some(window);
        }
        if !pause() {
            return None;
        }
    }
}

impl Drop for PlatformBackend {
    fn drop(&mut self) {
        self.view.invalidate();
        let _ = self.input.release_held_inputs();
    }
}

impl PlatformBackend {
    fn observe_inner(
        &mut self,
        params: &ObserveParams,
        cancel: &Arc<AtomicBool>,
    ) -> Result<ObserveResult, HelperError> {
        self.frame_pending = None;
        let need_tree = params.mode != "screenshot";
        let need_shot = params.mode != "ui_tree";
        let explicit = !params.app_id.is_empty() || !params.window_id.is_empty();

        if params.follow_up && (params.mode != "screenshot" || params.window_id.is_empty()) {
            return Err(HelperError::new(
                "bad_request",
                "A follow-up needs a targeted screenshot.",
            ));
        }
        if params.region.is_some() && (!need_shot || params.window_id.is_empty()) {
            return Err(HelperError::new(
                "bad_request",
                "Region capture requires a window_id and image mode.",
            ));
        }
        before_input(cancel)?;
        let (mut state, target_hwnd) = if need_tree {
            self.observe_state(
                &params.app_id,
                &params.window_id,
                Some(SampleLimits {
                    depth: params.max_depth.clamp(1, MAX_UIA_DEPTH),
                    elements: params.max_elements.clamp(10, 300),
                }),
                true,
                cancel,
            )?
        } else {
            self.invalidate_observation();
            self.last_target_window = None;
            let all_windows = enumerate_windows();
            let visible = all_windows
                .iter()
                .filter(|w| !self.policy.is_window_disallowed(w))
                .cloned()
                .collect();
            if explicit {
                let Some((hwnd, info)) =
                    self.resolve_target_window(&params.app_id, &params.window_id, "", &all_windows)
                else {
                    return Err(HelperError::new(
                        "not_found",
                        "Target window was not found for screenshot.",
                    ));
                };
                if params.follow_up {
                    self.input.watch(info.is_active);
                }
                self.policy.check_window_allowed(&info)?;
                let mut state = self.base_state(visible);
                state.target_window_id = info.window_id.clone();
                self.last_target_window = Some(info);
                (state, Some(hwnd))
            } else {
                if let Some(fg) = foreground_window_info() {
                    self.policy.check_window_allowed(&fg)?;
                }
                (self.base_state(visible), None)
            }
        };

        let screenshot = if need_shot {
            let capture_hwnd = if explicit { target_hwnd } else { None };
            let shot_result = (|| -> Result<_, HelperError> {
                before_input(cancel)?;
                let mask_rects = if capture_hwnd.is_none() {
                    self.disallowed_window_rects()?
                } else {
                    Vec::new()
                };
                before_input(cancel)?;
                // Retain the input baseline through the model's image inspection, not just within a batch.
                if !params.follow_up {
                    self.input.begin_batch();
                }
                let keyboard = capture_hwnd.and_then(KeyboardTarget::capture);
                if params.follow_up {
                    self.input.check_exposure(
                        keyboard.is_some() || capture_hwnd.is_some_and(foreground_root_matches),
                    )?;
                }
                let (shot, masked_count) = capture_png(
                    capture_hwnd,
                    &state.display,
                    &mask_rects,
                    params.region.as_ref(),
                )?;
                if params.follow_up {
                    self.input
                        .check_exposure(capture_hwnd.is_some_and(foreground_root_matches))?;
                }
                before_input(cancel)?;
                if let Some(hwnd) = capture_hwnd {
                    let live =
                        window_info_for_hwnd(hwnd, foreground_hwnd().unwrap_or_default(), false)
                            .ok_or_else(|| {
                                HelperError::new("stale_ref", "Window closed during capture.")
                            })?;
                    if params.follow_up {
                        self.input.watch(live.is_active);
                    }
                    target::verify(
                        self.last_target_window.as_ref(),
                        &state.target_window_id,
                        &live,
                    )?;
                    let frame = CapturedFrame {
                        keyboard: keyboard.filter(|k| Some(*k) == KeyboardTarget::capture(hwnd)),
                        window: live,
                    };
                    self.frame_pending = Some(frame);
                }
                Ok((shot, masked_count))
            })();
            match shot_result {
                Ok((shot, masked_count)) => {
                    if masked_count > 0 {
                        state.observation_notes.push(format!(
                            "Masked {masked_count} disallowed/unidentified window(s) in desktop screenshot"
                        ));
                    }
                    Some(shot)
                }
                Err(err) => {
                    self.invalidate_observation();
                    self.last_target_window = None;
                    return Err(err);
                }
            }
        } else {
            None
        };

        Ok(ObserveResult { state, screenshot })
    }

    fn write_clipboard_guarded(
        &mut self,
        cancel: &AtomicBool,
        write: impl FnOnce(Dispatch<'_>) -> Result<(), HelperError>,
    ) -> Result<(), HelperError> {
        if self.frame_pending.is_none() {
            self.input.begin_batch();
        }
        self.input.guarded(cancel, || {
            write(Dispatch {
                cancel,
                activity: &|| self.input.ensure_not_taken_over(),
            })
        })
    }

    fn app_command(
        &mut self,
        params: &AppParams,
        cancel: &AtomicBool,
    ) -> Result<AppActionResult, HelperError> {
        let allow_elevated = params.allow_elevated || self.policy.allow_elevated;
        let gate = Dispatch {
            cancel,
            activity: &|| self.input.ensure_not_taken_over(),
        };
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
            let before = enumerate_windows_checked(true);
            self.input.ensure_not_taken_over()?;
            let mut child = launch_app(&resolved_exe, gate)?;
            self.view.invalidate();
            self.last_target_window = None;
            self.watch = None;
            let deadline = Instant::now() + Duration::from_secs(2);
            // A process handle keeps the launched PID reserved. Never infer a
            // hand-off by name, foreground order, or a newly visible title.
            let candidate = wait_for_launch(
                &before,
                child.id(),
                || {
                    if cancel.load(Ordering::SeqCst) {
                        return None;
                    }
                    let current = enumerate_windows_checked(true);
                    matches!(child.try_wait(), Ok(None)).then_some(current)
                },
                || {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return false;
                    }
                    !sleep_cancellable(left.as_millis().clamp(1, 50) as u64, cancel)
                },
            );
            before_input(cancel)?;
            if let Some(target) = candidate {
                match self.observe_state("", &target.window_id, None, true, cancel) {
                    Ok((state, _))
                        if state
                            .target_window_id
                            .eq_ignore_ascii_case(&target.window_id) =>
                    {
                        return Ok(AppActionResult {
                            state,
                            warning: String::new(),
                        });
                    }
                    Err(err) if cancel.load(Ordering::SeqCst) => return Err(err),
                    _ => {}
                }
            }
            return Ok(AppActionResult {
                state: self.base_state(self.visible_windows()),
                warning: "Application launch requested but target window unconfirmed. List windows and observe an explicit window_id before acting. Do not repeat the launch.".to_string(),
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
        if params.action == "focus" {
            self.input.guarded(cancel, || {
                focus_hwnd_strict(hwnd, info.pid, info.process_create_time, gate)
            })?;
        } else {
            self.input.ensure_not_taken_over()?;
            manage_hwnd(
                hwnd,
                info.pid,
                info.process_create_time,
                &params.action,
                gate,
            )?;
            if params.action == "close" {
                // Fire-and-observe boundary: WM_CLOSE is asynchronous (tray/save-dialog/slow exit);
                // wait briefly then return the live window list rather than guessing app exit semantics.
                sleep_cancellable(80, cancel);
            }
        }
        before_input(cancel)?;
        let (state, _) =
            match self.observe_state(&info.app_id, &info.window_id, None, false, cancel) {
                Ok(res) => res,
                Err(err) if cancel.load(Ordering::SeqCst) => return Err(err),
                Err(_) => (self.base_state(self.visible_windows()), None),
            };
        if params.action == "focus"
            && (!state.target_window_id.eq_ignore_ascii_case(&info.window_id)
                || state
                    .active_window
                    .as_ref()
                    .is_none_or(|w| !w.window_id.eq_ignore_ascii_case(&info.window_id))
                || foreground_hwnd() != Some(hwnd))
        {
            return Err(HelperError::new("occluded", windows_util::FOCUS_REQUIRED));
        }
        Ok(AppActionResult {
            state,
            warning: String::new(),
        })
    }

    pub fn new() -> Result<Self, HelperError> {
        enable_dpi_awareness();
        let uia = UiaContext::new()?;
        Ok(Self {
            local_refresh: false,
            watch: None,
            view: PublishedView::default(),
            input: InputController::new(),
            frame_pending: None,
            last_target_window: None,
            policy: PolicyGuard::with_host_ancestors(detect_host_ancestor_pids()),
            uia,
        })
    }

    fn invalidate_observation(&mut self) {
        self.view.invalidate();
        self.watch = None;
        self.frame_pending = None;
    }

    fn resolve_wait_text_target(&self, app_id: &str, window_id: &str) -> (String, String) {
        if !app_id.is_empty() || !window_id.is_empty() {
            (app_id.to_owned(), window_id.to_owned())
        } else {
            self.last_target_window
                .as_ref()
                .map(|w| (w.app_id.clone(), w.window_id.clone()))
                .unwrap_or_default()
        }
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
            refresh: String::new(),
            local_refresh: false,
            target_window_id: String::new(),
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
        self.resolve_target_window_with_fg(app_id, window_id, app_name, windows, foreground_hwnd())
    }

    fn resolve_target_window_with_fg(
        &self,
        app_id: &str,
        window_id: &str,
        app_name: &str,
        windows: &[WindowInfo],
        fg: Option<HWND>,
    ) -> Option<(HWND, WindowInfo)> {
        let name = if app_id.is_empty() { app_name } else { app_id };
        if !window_id.is_empty() {
            let (hwnd, expected_pid, expected_ctime) = parse_window_token(window_id)?;
            if !verify_window_identity(hwnd, expected_pid, expected_ctime) {
                return None;
            }
            let info = windows
                .iter()
                .find(|w| w.window_id.eq_ignore_ascii_case(window_id))
                .cloned()
                .or_else(|| window_info_for_hwnd(hwnd, fg.unwrap_or_default(), false))?;
            return (name.is_empty() || matches_process(&info, name)).then_some((hwnd, info));
        }
        if let Some(info) = windows.iter().find(|w| matches_process(w, name))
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
        requested: Option<SampleLimits>,
        strict_target: bool,
        cancel: &AtomicBool,
    ) -> Result<(DesktopState, Option<HWND>), HelperError> {
        let all_windows = enumerate_windows();
        let visible = all_windows
            .iter()
            .filter(|w| !self.policy.is_window_disallowed(w))
            .cloned()
            .collect();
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

        self.last_target_window = None;
        self.frame_pending = None;
        let Some((hwnd, win_info)) = resolved else {
            self.invalidate_observation();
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
            self.invalidate_observation();
            if strict_target {
                return Err(err);
            }
            state.observation_notes.push(err.message);
            return Ok((state, None));
        }

        let limits = requested.unwrap_or_else(|| self.view.limits_for(&win_info.window_id));
        state.target_window_id = win_info.window_id.clone();
        self.last_target_window = Some(win_info.clone());
        self.watch = None;
        if self.local_refresh {
            self.watch = events::Watch::start(win_info.pid, &win_info.window_id);
        }
        match self.uia.sample_window(hwnd, &win_info, limits, cancel) {
            Ok(sample) => {
                state.truncated_elements = sample.truncated;
                state.elements = self.view.publish(sample, &state.target_window_id);
            }
            Err(err) => {
                self.invalidate_observation();
                if cancel.load(Ordering::SeqCst) {
                    self.last_target_window = None;
                    return Err(err);
                }
                state
                    .observation_notes
                    .push(format!("UIA tree unavailable: {}", err.message));
            }
        }
        Ok((state, Some(hwnd)))
    }

    /// Poll without publishing. Resolve the target once so a different window cannot
    /// satisfy the condition while the caller waits.
    fn wait_for_text(
        &self,
        app: &str,
        window: &str,
        condition: conditions::Condition<'_>,
        timeout: Duration,
        cancel: &AtomicBool,
    ) -> Result<(WindowInfo, Sample, usize), HelperError> {
        let deadline = Instant::now() + timeout;
        let target = if app.is_empty() && window.is_empty() {
            foreground_window_info()
        } else {
            self.resolve_target_window(app, window, "", &enumerate_windows())
                .map(|(_, w)| w)
        }
        .ok_or_else(|| HelperError::new("not_found", "Text wait target is unavailable."))?;
        self.policy.check_window_allowed(&target)?;
        let (hwnd, pid, created) = parse_window_token(&target.window_id)
            .ok_or_else(|| HelperError::new("not_found", "Invalid text wait target."))?;
        if condition.text.trim().is_empty() {
            return Err(HelperError::new(
                "bad_request",
                "Text wait requires nonempty text.",
            ));
        }
        let limits = self.view.limits_for(&target.window_id);
        let existing = self
            .watch
            .as_ref()
            .filter(|w| w.window_id.eq_ignore_ascii_case(&target.window_id));
        let temporary = if self.watch.is_none() {
            events::Watch::start(pid, &target.window_id)
        } else {
            None
        };
        let watch = existing.or(temporary.as_ref());
        let mut wakes = 0;
        loop {
            let version = watch.map(events::Watch::version);
            if !verify_window_identity(hwnd, pid, created) {
                return Err(HelperError::new("not_found", "Text wait target changed."));
            }
            let sample = self.uia.sample_window(hwnd, &target, limits, cancel)?;
            if condition.ready(&sample)? {
                return Ok((refresh_wait_target(hwnd, target), sample, wakes));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(HelperError::new(
                    "timeout",
                    format!(
                        "Text wait timed out after {}ms ({} truncated).",
                        timeout.as_millis(),
                        sample.truncated
                    ),
                ));
            }
            if let (Some(w), Some(v)) = (watch, version) {
                wakes += usize::from(w.wait_change(v, remaining, cancel));
            } else {
                sleep_cancellable(remaining.as_millis().clamp(1, 120) as u64, cancel);
            }
            if cancel.load(Ordering::SeqCst) {
                return Err(HelperError::new("unavailable", "Text wait cancelled."));
            }
        }
    }

    fn execute_one_step(
        &mut self,
        idx: usize,
        remaining: &[StepInput],
        baseline: &InputBaseline,
        admission: StepAdmission,
        cancel: &Arc<AtomicBool>,
    ) -> StepExecResult {
        let StepAdmission {
            block_system_input,
            allow_elevated,
        } = admission;
        let step = &remaining[0];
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
            Box::new(step_error_report(
                idx,
                &step.op,
                &target_label,
                code,
                detail,
            ))
        };
        let map_err = |e: HelperError| make_err(&e.code, &e.message);

        // Defensively reject ref on global HID operations so ref can never bypass foreground policy checks.
        if matches!(
            step.op.as_str(),
            "key" | "press" | "hotkey" | "scroll" | "drag"
        ) && !step.ref_id.is_empty()
        {
            return Err(make_err(
                "bad_request",
                &format!(
                    "step[{idx}] ({}) does not accept ref; focus the target window first.",
                    step.op
                ),
            ));
        }

        let verify_input_target = |live: &WindowInfo| -> Result<(), HelperError> {
            self.policy.enforce_window(live, allow_elevated)?;
            if !step.app_id.is_empty() && !matches_process(live, &step.app_id) {
                return Err(HelperError::new(
                    "blocked",
                    "Input target does not match the requested application.",
                ));
            }
            target::verify(baseline.window.as_ref(), &step.window_id, live)
        };
        if target::uses_system_input(step) {
            let Some(fg) = foreground_window_info() else {
                return Err(make_err(
                    "blocked",
                    "Cannot identify active foreground window for global HID input (fail-closed).",
                ));
            };
            verify_input_target(&fg).map_err(map_err)?;
        }

        let raw_hwnd = || {
            parse_window_token(&step.window_id)
                .map(|(hwnd, _, _)| hwnd)
                .ok_or_else(|| make_err("blocked", "No valid input window."))
        };
        let verify_point_target = |x: i32, y: i32| -> Result<(), HelperError> {
            let Some(info) = window_info_at_point(x, y) else {
                return Err(HelperError::new(
                    "blocked",
                    format!("Cannot identify target window at ({x},{y}) (fail-closed)."),
                ));
            };
            verify_input_target(&info)
        };
        let check_point_policy = |x: i32, y: i32| verify_point_target(x, y).map_err(map_err);

        // Background-only UIA does not own the physical desktop. If the window
        // becomes foreground during a query, require the same batch baseline.
        let gate = Dispatch {
            cancel,
            activity: &|| {
                self.input.check_exposure(
                    self.view
                        .refs
                        .get(&step.ref_id)
                        .is_some_and(|r| foreground_root_matches(r.hwnd)),
                )
            },
        };
        let check_ref_target = |stored: &StoredRef| -> Result<(), Box<(StepReport, &'static str)>> {
            if !verify_window_identity(stored.hwnd, stored.pid, stored.process_create_time) {
                return Err(make_err(
                    "stale_ref",
                    "Target window exited or its HWND/PID was reused.",
                ));
            }
            let Some(info) =
                window_info_for_hwnd(stored.hwnd, foreground_hwnd().unwrap_or_default(), false)
            else {
                return Err(make_err("stale_ref", "Target window is no longer visible."));
            };
            if (!step.window_id.is_empty() && !step.window_id.eq_ignore_ascii_case(&info.window_id))
                || (!step.app_id.is_empty() && !matches_process(&info, &step.app_id))
            {
                return Err(make_err(
                    "stale_ref",
                    "The reference belongs to a different target. Use the current VIEW target.",
                ));
            }
            self.policy
                .enforce_window(&info, allow_elevated)
                .map_err(map_err)?;
            if !unsafe { windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled(stored.hwnd) }
                .as_bool()
            {
                return Err(make_err(
                    "blocked",
                    "Target window is disabled. Check for a modal dialog.",
                ));
            }
            uia::verify_for_dispatch(stored, gate).map_err(map_err)
        };

        let desktop = Dispatch {
            cancel,
            activity: &|| self.input.ensure_not_taken_over(),
        };
        let resolve_ref = || {
            let stored = self.view.refs.get(&step.ref_id).ok_or_else(|| {
                make_err(
                    "stale_ref",
                    "UI ref not in the current view. Observe the target again.",
                )
            })?;
            self.input
                .check_exposure(foreground_root_matches(stored.hwnd))
                .map_err(map_err)?;
            let checked = check_ref_target(stored).and_then(|()| {
                verify_deferred_selector_with(
                    gate,
                    &step.new_role,
                    &step.new_name,
                    || {
                        unsafe { stored.element.CurrentControlType() }
                            .ok()
                            .map(|ct| uia::control_type_label(ct.0))
                    },
                    || unsafe { stored.element.CurrentName() },
                )
                .map_err(map_err)
            });
            self.input
                .check_exposure(foreground_root_matches(stored.hwnd))
                .map_err(map_err)?;
            checked?;
            Ok::<_, Box<(StepReport, &'static str)>>(stored)
        };
        let success = |route: &str| {
            (
                StepReport {
                    index: idx,
                    op: step.op.clone(),
                    status: "ok".into(),
                    target: target_label.clone(),
                    detail: route.into(),
                    error_code: String::new(),
                },
                None,
            )
        };
        let mut focused_target_hwnd: Option<HWND> = None;
        match step.op.as_str() {
            "wait" => {
                if sleep_cancellable(step.timeout_ms.clamp(50, 15000), cancel) {
                    return Err(make_err("unavailable", "Wait cancelled in flight."));
                }
            }
            "wait_text" => {
                let (target_app, target_win) =
                    self.resolve_wait_text_target(&step.app_id, &step.window_id);
                let timeout_ms = step.timeout_ms.clamp(50, 15000);
                let (target, sample, wakes) = self
                    .wait_for_text(
                        &target_app,
                        &target_win,
                        conditions::Condition {
                            text: &step.text,
                            role: &step.match_role,
                            continuation: step.checkpoint.then_some(&remaining[1..]),
                        },
                        Duration::from_millis(timeout_ms),
                        cancel,
                    )
                    .map_err(map_err)?;
                if adopt_wait_target(&mut self.last_target_window, &target) {
                    self.watch = None;
                    self.frame_pending = None;
                }
                let resolved = if step.checkpoint {
                    conditions::resolve(&remaining[1..], &sample, &self.view, &self.uia, &target)
                        .map_err(map_err)?
                } else {
                    Vec::new()
                };
                // Keep the original objects only if the same controls still exist.
                // Never transfer an existing ref to a replacement matching by label or position.
                self.view.refs.retain(|id, stored| {
                    remaining[1..].iter().any(|s| s.ref_id == *id)
                        && self.uia.contains(&sample, stored, &target)
                });
                if step.checkpoint {
                    let count = resolved.len();
                    self.view.refs.extend(resolved);
                    if remaining[1..]
                        .iter()
                        .any(|s| !self.view.refs.contains_key(&s.ref_id))
                    {
                        return Err(make_err(
                            "stale_ref",
                            "A continuation control was replaced. No following input sent.",
                        ));
                    }
                    return Ok(success(&format!(
                        "checkpoint_verified;new={count};wakes={wakes}"
                    )));
                }
                return Ok(success("matched_text"));
            }
            "focus" => {
                if !step.ref_id.is_empty() {
                    let stored = resolve_ref()?;
                    self.input
                        .guarded(cancel, || {
                            focus_element_strict(
                                stored,
                                &step.ref_id,
                                Dispatch {
                                    cancel,
                                    activity: &|| self.input.ensure_not_taken_over(),
                                },
                            )
                        })
                        .map_err(map_err)?;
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
                    self.input
                        .guarded(cancel, || {
                            focus_hwnd_strict(hwnd, info.pid, info.process_create_time, desktop)
                        })
                        .map_err(map_err)?;
                    if !self.view.window_id().is_empty()
                        && !self.view.window_id().eq_ignore_ascii_case(&info.window_id)
                    {
                        self.invalidate_observation();
                    }
                    self.last_target_window = Some(info);
                    focused_target_hwnd = Some(hwnd);
                }
            }
            "set_checked" => {
                let desired = step
                    .checked
                    .ok_or_else(|| make_err("bad_request", "set_checked requires checked."))?;
                return Ok(success(
                    uia::set_checked(resolve_ref()?, desired, gate).map_err(map_err)?,
                ));
            }
            "click" | "double_click" | "right_click" => {
                let right = step.op == "right_click";
                let double = step.op == "double_click";
                if !step.ref_id.is_empty() {
                    let stored = resolve_ref()?;
                    if !step.expected_name.is_empty()
                        && !gate
                            .name_matches(&step.expected_name, || unsafe {
                                stored.element.CurrentName()
                            })
                            .map_err(map_err)?
                    {
                        return Err(make_err("blocked", "Action name changed before dispatch."));
                    }
                    if !step.guards.is_empty() {
                        guards::invoke(&self.view, stored, step, gate).map_err(map_err)?;
                        return Ok(success("guarded_invoke"));
                    }
                    if step.op == "click"
                        && remaining.get(1).is_some_and(|next| next.checkpoint)
                        && uia::activate_button(stored, Some(&step.expected_name), gate)
                            .map_err(map_err)?
                    {
                        return Ok(success("native_button"));
                    }
                    if !right
                        && !double
                        && let Some(route) = try_uia_invoke(stored, gate).map_err(map_err)?
                    {
                        return Ok(success(route));
                    }
                    if block_system_input {
                        return Err(make_err(
                            "blocked",
                            "Element does not expose UIA InvokePattern and system HID input is disabled.",
                        ));
                    }
                    // Focus first, then relocate live bounds + confirm UIA hit-test before HID fallback
                    // and re-verify live target identity/bounds/hit after move_cursor and before every press.
                    let hwnd = stored.hwnd;
                    let hid_target = HidTargetCheck {
                        uia: &self.uia,
                        policy: &self.policy,
                        stored,
                        ref_id: &step.ref_id,
                        expected_name: &step.expected_name,
                        step_app_id: &step.app_id,
                        allow_elevated,
                    };
                    let point = self
                        .input
                        .guarded(cancel, || hid_target.resolve_after_focus(desktop))
                        .map_err(map_err)?;
                    focused_target_hwnd = Some(hwnd);
                    self.input
                        .click_verified(hwnd, point, right, double, cancel, || {
                            hid_target.verify_at(point)
                        })
                        .map_err(map_err)?;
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
                    self.input
                        .click_verified(raw_hwnd()?, (x, y), right, double, cancel, || {
                            verify_point_target(x, y)
                        })
                        .map_err(map_err)?;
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
                    let stored = resolve_ref()?;
                    let hid_target = HidTargetCheck {
                        uia: &self.uia,
                        policy: &self.policy,
                        stored,
                        ref_id: &step.ref_id,
                        expected_name: &step.expected_name,
                        step_app_id: &step.app_id,
                        allow_elevated,
                    };
                    let pt = self
                        .input
                        .guarded(cancel, || hid_target.resolve_after_focus(desktop))
                        .map_err(map_err)?;
                    focused_target_hwnd = Some(stored.hwnd);
                    pt
                } else {
                    let (x, y) = (
                        step.x.unwrap_or(0.0).round() as i32,
                        step.y.unwrap_or(0.0).round() as i32,
                    );
                    check_point_policy(x, y)?;
                    (x, y)
                };
                self.input.move_cursor(x, y, cancel).map_err(map_err)?;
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
                let hwnd = raw_hwnd()?;
                self.input
                    .guarded(cancel, || reject_window_chrome_drag(hwnd, x, y))
                    .map_err(map_err)?;
                self.input
                    .drag(
                        hwnd,
                        (x, y),
                        (tx, ty),
                        cancel,
                        || reject_window_chrome_drag(hwnd, x, y),
                        |pt| verify_point_target(pt.0, pt.1),
                    )
                    .map_err(map_err)?;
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
                let (x, y) = at
                    .or_else(input::get_cursor_pos)
                    .ok_or_else(|| make_err("blocked", "Cannot verify the scroll point."))?;
                check_point_policy(x, y)?;
                self.input
                    .scroll(
                        raw_hwnd()?,
                        &step.direction,
                        step.amount,
                        at,
                        cancel,
                        || verify_point_target(x, y),
                    )
                    .map_err(map_err)?;
            }
            "type" => {
                if step.text.contains('\0') {
                    return Err(make_err("bad_request", "Type text cannot contain NUL."));
                }
                let mut dispatched = false;
                let keyboard = if !step.ref_id.is_empty() {
                    let stored = resolve_ref()?;
                    if try_uia_set_value(stored, &step.text, step.clear, gate).map_err(map_err)? {
                        return Ok(success("uia_value"));
                    }
                    if block_system_input {
                        return Err(make_err(
                            "blocked",
                            "Control does not expose UIA ValuePattern and system HID input is disabled.",
                        ));
                    }
                    uia::verify_text_input_target(stored, gate).map_err(map_err)?;
                    target::validate_hid_text(&step.text).map_err(map_err)?;
                    // Focus first, then relocate live bounds + confirm UIA hit-test before HID typing
                    // and re-verify live target identity/bounds/hit after move_cursor and before press.
                    let hwnd = stored.hwnd;
                    let hid_target = HidTargetCheck {
                        uia: &self.uia,
                        policy: &self.policy,
                        stored,
                        ref_id: &step.ref_id,
                        expected_name: &step.expected_name,
                        step_app_id: &step.app_id,
                        allow_elevated,
                    };
                    let point = self
                        .input
                        .guarded(cancel, || hid_target.resolve_after_focus(desktop))
                        .map_err(map_err)?;
                    focused_target_hwnd = Some(hwnd);
                    self.input
                        .click_verified(hwnd, point, false, false, cancel, || {
                            hid_target.verify_at(point)
                        })
                        .map_err(map_err)?;
                    dispatched = true;
                    self.input
                        .guarded(cancel, || {
                            focus_element_strict(
                                stored,
                                &step.ref_id,
                                Dispatch {
                                    cancel,
                                    activity: &|| self.input.ensure_not_taken_over(),
                                },
                            )
                        })
                        .map_err(|e| map_err(mark_uncertain(e)))?;
                    self.input
                        .guarded(cancel, || KeyboardTarget::current(stored.hwnd))
                        .map_err(|e| map_err(mark_uncertain(e)))?
                } else {
                    let keyboard = KeyboardTarget::from_frame(raw_hwnd()?, baseline.keyboard)
                        .map_err(map_err)?;
                    if block_system_input {
                        return Err(make_err(
                            "blocked",
                            "Typing without UI ref disabled by block_system_input.",
                        ));
                    }
                    keyboard
                };
                if step.clear {
                    clear_field(cancel, |key| {
                        self.input.send_key_combo(keyboard, key, cancel)
                    })
                    .map_err(|e| map_err(if dispatched { mark_uncertain(e) } else { e }))?;
                    dispatched = true;
                }
                self.input
                    .type_unicode(keyboard, &step.text, cancel)
                    .map_err(|e| map_err(if dispatched { mark_uncertain(e) } else { e }))?;
            }
            "key" | "press" | "hotkey" => {
                if block_system_input {
                    return Err(make_err(
                        "blocked",
                        "Keyboard HID disabled by block_system_input.",
                    ));
                }
                self.policy.check_hotkey(&step.key).map_err(map_err)?;
                let keyboard =
                    KeyboardTarget::from_frame(raw_hwnd()?, baseline.keyboard).map_err(map_err)?;
                self.input
                    .send_key_combo(keyboard, &step.key, cancel)
                    .map_err(map_err)?;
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
        self.local_refresh = params.local_refresh;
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
        // The previous action owns the entire capture RPC, including lookup,
        // validation failures and the gap between the two requests. A standalone
        // observation may establish its own baseline even after a takeover.
        let exposed = || {
            parse_window_token(&params.window_id)
                .is_some_and(|(hwnd, _, _)| foreground_root_matches(hwnd))
        };
        if params.follow_up {
            self.input.watch(exposed());
        }
        let result = self.observe_inner(params, cancel);
        if params.follow_up
            && let Err(conflict) = self
                .input
                .finish_follow_up(exposed, self.frame_pending.is_some())
        {
            self.invalidate_observation();
            self.last_target_window = None;
            return Err(conflict);
        }
        result
    }

    fn act(
        &mut self,
        params: &ActParams,
        cancel: &Arc<AtomicBool>,
    ) -> Result<ActResult, HelperError> {
        if params.steps.iter().any(|s| !s.guards.is_empty())
            && (params.steps.len() != 1
                || params.steps[0].op != "click"
                || params.steps[0].ref_id.is_empty())
        {
            return Err(HelperError::new(
                "bad_request",
                "Guarded actions must be one ref click.",
            ));
        }
        let mut tracked = self.view.track(&params.track_refs)?;
        let baseline = self.view.baseline(&params.delta_base);
        let total_steps = params.steps.len();
        let allow_elevated = params.allow_elevated || self.policy.allow_elevated;
        let mut reports = Vec::with_capacity(total_steps);
        let mut stop_reason = String::new();
        let mut warning = String::new();

        let frame = self.frame_pending.take();
        target::validate_keyboard_steps(&params.steps)?;
        let from_frame = frame.is_some() && params.steps.iter().any(target::uses_system_input);
        if !from_frame {
            self.input.begin_batch();
        }
        let input_baseline = InputBaseline::capture(frame, self.last_target_window.as_ref());
        self.input.watch(from_frame);
        let mut acknowledged_hid = None;
        // Monitor human input across the entire checked continuation, including
        // a background preparation control that can activate its own root.
        let checked_batch = params.steps.iter().any(|s| s.checkpoint);
        self.input.watch(checked_batch);
        let mut restricted = false;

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
            let takeover_active = self.input.watch(false);
            if (from_frame || (i > 0 && takeover_active))
                && let Err(err) = self.input.ensure_not_taken_over()
            {
                let is_takeover = err.code == "human_takeover";
                reports.push(StepReport {
                    index: idx,
                    op: step.op.clone(),
                    status: "stopped".to_string(),
                    target: String::new(),
                    detail: err.message,
                    error_code: err.code.clone(),
                });
                stop_reason = stop_reason_for_code(&err.code).to_string();
                warning = if is_takeover {
                    "Aborted remaining steps because physical human input was detected."
                } else {
                    "Aborted remaining steps because user input activity could not be verified."
                }
                .to_string();
                break;
            }

            if restricted
                && !matches!(
                    step.op.as_str(),
                    "wait" | "wait_text" | "click" | "set_checked" | "type"
                )
            {
                stop_reason = "step_failed".into();
                warning =
                    "After a window transition only verified UIA actions and waits can continue."
                        .into();
                break;
            }
            let has_more = i + 1 < total_steps;
            let before = transitions::Foreground::capture();
            let step_targets_foreground = if !step.ref_id.is_empty() {
                self.view
                    .refs
                    .get(&step.ref_id)
                    .is_some_and(|s| foreground_root_matches(s.hwnd))
            } else {
                !matches!(step.op.as_str(), "wait" | "wait_text")
            };
            // Include slow preflight and native UIA calls even when no HID send was necessary.
            // Passive, unrelated background UIA work does not claim the physical desktop.
            let interactive = !matches!(step.op.as_str(), "wait" | "wait_text")
                && (from_frame || takeover_active || step_targets_foreground || step.op == "focus");
            self.input.watch(interactive);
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

            if self.input.watch(false)
                && let Err(err) = self.input.ensure_not_taken_over()
            {
                let detail = if err.code == "human_takeover" {
                    "User input before dispatch."
                } else {
                    err.message.as_str()
                };
                let (rep, stop) = step_error_report(idx, &step.op, &step.ref_id, &err.code, detail);
                reports.push(rep);
                stop_reason = stop.to_string();
                break;
            }
            let prior_sends = self.input.send_count();
            let result = self.execute_one_step(
                idx,
                &params.steps[i..],
                &input_baseline,
                StepAdmission {
                    block_system_input: params.block_system_input || restricted,
                    allow_elevated,
                },
                cancel,
            );
            let post_check = if self.input.watch(
                self.view
                    .refs
                    .get(&step.ref_id)
                    .is_some_and(|r| foreground_root_matches(r.hwnd)),
            ) {
                self.input.ensure_not_taken_over()
            } else {
                Ok(())
            };
            let focused_hwnd = match reconcile_step_outcome(
                idx,
                &step.op,
                &step.ref_id,
                result,
                post_check,
                &mut warning,
            ) {
                Ok((rep, focused)) => {
                    reports.push(rep);
                    focused
                }
                Err(boxed) => {
                    let (rep, stop) = *boxed;
                    reports.push(rep);
                    stop_reason = stop.to_string();
                    break;
                }
            };

            // Only the final, successfully verified HID step closes the dispatch
            // interval. Failures, follow-up steps and UIA retain strict monitoring.
            if !has_more && self.input.send_count() > prior_sends && !self.input.has_held_inputs() {
                acknowledged_hid = foreground_hwnd().and_then(KeyboardTarget::capture);
            }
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
                let next = &params.steps[i + 1];
                let target = self.last_target_window.as_ref();
                let semantic_target = target.filter(|w| {
                    if self.input.is_hid_engaged() {
                        return false;
                    }
                    if next.op == "wait_text" {
                        return next.app_id.is_empty()
                            && (next.window_id.is_empty()
                                || next.window_id.eq_ignore_ascii_case(&w.window_id));
                    }
                    !next.ref_id.is_empty()
                        && matches!(next.op.as_str(), "click" | "set_checked" | "type")
                        && self.view.refs.get(&next.ref_id).is_some_and(|r| {
                            windows_util::format_window_token(r.hwnd, r.pid, r.process_create_time)
                                == w.window_id
                        })
                });
                let after = transitions::Foreground::capture();
                let require_foreground = self.input.is_hid_engaged()
                    || (next.ref_id.is_empty() && semantic_target.is_none());
                // Some providers focus the exact edit during SetValue. Only a verified
                // child of the pinned target can count as that expected focus change.
                let field_focus = if checked_batch
                    && params.semantic_continuation
                    && params.block_system_input
                    && self.input.ensure_not_taken_over().is_ok()
                    && step.op == "type"
                    && reports.last().is_some_and(|r| r.detail == "uia_value")
                {
                    semantic_target.and_then(|target| {
                        self.view
                            .refs
                            .get(&step.ref_id)
                            .and_then(|field| uia::focused_child(field, target))
                    })
                } else {
                    None
                };
                let decision = transitions::evaluate(
                    &before,
                    &after,
                    &pre_win_ids,
                    &post_enum.windows,
                    semantic_target,
                    focused_hwnd.or(field_focus),
                    require_foreground,
                );
                match decision {
                    transitions::Decision::Continue => {}
                    transitions::Decision::SemanticOnly(reason) => {
                        if !params.semantic_continuation {
                            stop_reason = reason.into();
                            warning = format!(
                                "After step {idx}: verified same-root or passive transition. Semantic continuation disabled."
                            );
                            break;
                        }
                        restricted = true;
                    }
                    transitions::Decision::Stop(reason, detail) => {
                        stop_reason = reason.into();
                        warning = format!("After step {idx}: {detail}");
                        break;
                    }
                }
            }
        }

        // Retain the physical-input baseline through window transitions and the
        // final UIA refresh. Emergency key/button releases change LastInputInfo
        // themselves, so sample before cleanup when anything is still held.
        let touched_foreground = |this: &Self| {
            params.steps.iter().take(reports.len()).any(|step| {
                this.view
                    .refs
                    .get(&step.ref_id)
                    .is_some_and(|r| foreground_root_matches(r.hwnd))
            })
        };
        let before_refresh = if self.input.watch(touched_foreground(self)) {
            self.input
                .conflict_during_refresh(acknowledged_hid, input::Readback::BeforeRefresh)
        } else {
            Ok(())
        };
        if let Err(rel_err) = self.input.release_held_inputs() {
            push_warning(&mut warning, &rel_err.message);
        }

        for step in params.steps.iter().filter(|s| !s.new_role.is_empty()) {
            if let Some(field) = self.view.refs.get(&step.ref_id) {
                tracked.push((step.ref_id.clone(), field.clone()));
            }
        }
        let local = if can_attempt_local_refresh(
            params,
            &stop_reason,
            &warning,
            baseline.is_empty(),
            self.input.is_hid_engaged(),
        ) && let Some(watch) = self.watch.as_mut()
            && let Some(target) = self.last_target_window.as_ref()
            && let Some((hwnd, pid, created)) = parse_window_token(&target.window_id)
            && verify_window_identity(hwnd, pid, created)
            && let Some(current) =
                window_info_for_hwnd(hwnd, foreground_hwnd().unwrap_or_default(), false)
            && current.bounds == target.bounds
            && self.policy.check_window_allowed(&current).is_ok()
        {
            refresh::local(watch, &self.view, &self.uia, &current, &baseline, cancel)
        } else {
            None
        };
        // Skip expensive post-act UIA walk when cancelled so shutdown settles promptly!
        let mut state = if cancel.load(Ordering::SeqCst) {
            self.invalidate_observation();
            self.base_state(Vec::new())
        } else if let Some((sample, reads, hits)) = local {
            let mut state = self.base_state(self.visible_windows());
            state.target_window_id = baseline[0].window_id.clone();
            state.elements = self.view.publish(sample, &state.target_window_id);
            state.refresh = format!("local:{reads}/{} events={hits}", baseline.len());
            state.local_refresh = true;
            state
        } else {
            let (target_app, target_win) = self
                .last_target_window
                .as_ref()
                .map(|w| (w.app_id.clone(), w.window_id.clone()))
                .unwrap_or_default();
            self.observe_state(&target_app, &target_win, None, false, cancel)
                .map(|(s, _)| s)
                .unwrap_or_else(|_| self.base_state(self.visible_windows()))
        };

        self.uia
            .link_sources(&tracked, &self.view, &mut state.elements);
        if state.refresh.is_empty() {
            state.refresh = format!("full:{}", state.elements.len());
        }
        // Completed effects remain completed. A later takeover only stops the
        // continuation, including a second tool call in this invocation.
        let now_foreground = self
            .last_target_window
            .as_ref()
            .and_then(|target| parse_window_token(&target.window_id))
            .is_some_and(|(hwnd, _, _)| foreground_root_matches(hwnd));
        let after_refresh = if self.input.watch(now_foreground) {
            self.input
                .conflict_during_refresh(acknowledged_hid, input::Readback::AfterRefresh)
        } else {
            Ok(())
        };
        let refresh_err = match (before_refresh, after_refresh) {
            (Err(e), _) if e.code == "human_takeover" => Some(e),
            (_, Err(e)) if e.code == "human_takeover" => Some(e),
            (Err(e), _) | (_, Err(e)) => Some(e),
            (Ok(()), Ok(())) => None,
        };
        if let Some(err) = refresh_err {
            if err.code == "human_takeover" {
                stop_reason = "human_takeover".to_string();
            } else {
                if stop_reason.is_empty() {
                    stop_reason = "step_failed".to_string();
                }
                push_warning(&mut warning, &err.message);
            }
        }
        if stop_reason.is_empty()
            && warning.is_empty()
            && state.truncated_elements == 0
            && state.elements.len() == baseline.len()
        {
            for (now, old) in state.elements.iter_mut().zip(baseline) {
                if now.same_content(&old) {
                    now.previous_ref = old.ref_id;
                }
            }
        }
        Ok(ActResult {
            state,
            steps: reports,
            stop_reason,
            warning,
            total_steps,
        })
    }

    fn app(
        &mut self,
        params: &AppParams,
        cancel: &AtomicBool,
    ) -> Result<AppActionResult, HelperError> {
        self.invalidate_observation();
        self.input.begin_batch();
        self.input.watch(true);
        let result = self.app_command(params, cancel);
        if let Err(err) = self.input.ensure_not_taken_over() {
            if err.code == "human_takeover" {
                return Err(HelperError::new(
                    "human_takeover",
                    "User input during application control. The action may have taken effect. Do not repeat it.",
                ));
            }
            if result.is_ok() {
                return Err(err);
            }
        }
        result
    }

    fn clipboard(
        &mut self,
        params: &ClipboardParams,
        cancel: &AtomicBool,
    ) -> Result<ClipboardResult, HelperError> {
        match params.action.as_str() {
            "read" => {
                let (text, truncated) = read_clipboard_text()?;
                Ok(ClipboardResult { text, truncated })
            }
            "write" => {
                self.write_clipboard_guarded(cancel, |gate| {
                    write_clipboard_text(&params.text, gate)
                })?;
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
        self.invalidate_observation();
        self.input.begin_batch();
        let timeout_ms = params.timeout_ms.clamp(100, 15000);
        let timeout = Duration::from_millis(timeout_ms);
        let mut matched = true;
        let mut timeout_detail = None;
        match params.until.as_str() {
            "delay" => {
                if sleep_cancellable(timeout_ms, cancel) {
                    return Err(HelperError::new("unavailable", "Wait cancelled in flight."));
                }
            }
            "window" => {
                matched = polling::poll_until_deadline(
                    timeout,
                    Duration::from_millis(80),
                    Instant::now,
                    || cancel.load(Ordering::SeqCst),
                    || {
                        let windows = self.visible_windows();
                        self.resolve_target_window(&params.app_id, &params.window_id, "", &windows)
                            .map(|_| ())
                    },
                    |step| sleep_cancellable(step.as_millis().clamp(1, 80) as u64, cancel),
                )?
                .is_some();
            }
            "text" => {
                let (target_app, target_win) =
                    self.resolve_wait_text_target(&params.app_id, &params.window_id);
                match self.wait_for_text(
                    &target_app,
                    &target_win,
                    conditions::Condition {
                        text: &params.text,
                        role: &params.match_role,
                        continuation: None,
                    },
                    timeout,
                    cancel,
                ) {
                    Ok((target, sample, _)) => {
                        let mut state = self.base_state(self.visible_windows());
                        state.target_window_id = target.window_id.clone();
                        self.last_target_window = Some(target);
                        state.truncated_elements = sample.truncated;
                        self.watch = None;
                        state.elements = self.view.publish(sample, &state.target_window_id);
                        return Ok(AppActionResult {
                            state,
                            warning: String::new(),
                        });
                    }
                    Err(err) if err.code == "timeout" => {
                        matched = false;
                        timeout_detail = Some(err.message);
                    }
                    Err(err) => return Err(err),
                }
            }
            other => {
                return Err(HelperError::new(
                    "bad_request",
                    format!("Invalid wait condition {other:?}."),
                ));
            }
        }
        let warning = if let Some(message) = timeout_detail {
            message
        } else if matched {
            String::new()
        } else {
            format!(
                "Wait condition until={:?} timed out after {timeout_ms}ms without matching.",
                params.until
            )
        };
        before_input(cancel)?;
        let (obs_app, obs_win) = if params.until == "text" {
            self.resolve_wait_text_target(&params.app_id, &params.window_id)
        } else {
            (params.app_id.clone(), params.window_id.clone())
        };
        let (state, _) = match self.observe_state(&obs_app, &obs_win, None, false, cancel) {
            Ok(res) => res,
            Err(err) if cancel.load(Ordering::SeqCst) => return Err(err),
            Err(_) => (self.base_state(self.visible_windows()), None),
        };
        Ok(AppActionResult { state, warning })
    }

    fn release_held_inputs(&mut self) -> Result<(), HelperError> {
        self.input.release_held_inputs()
    }
}

struct HidTargetCheck<'a> {
    uia: &'a UiaContext,
    policy: &'a PolicyGuard,
    stored: &'a StoredRef,
    ref_id: &'a str,
    expected_name: &'a str,
    step_app_id: &'a str,
    allow_elevated: bool,
}

impl HidTargetCheck<'_> {
    fn query_live_bounds(&self) -> Result<Bounds, HelperError> {
        if !verify_window_identity(
            self.stored.hwnd,
            self.stored.pid,
            self.stored.process_create_time,
        ) {
            return Err(HelperError::new(
                "stale_ref",
                "Target window exited or its HWND/PID was reused.",
            ));
        }
        if !unsafe {
            windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled(self.stored.hwnd)
        }
        .as_bool()
        {
            return Err(HelperError::new(
                "blocked",
                "Target window is disabled. Check for a modal dialog.",
            ));
        }
        query_live_bounds(self.stored)
    }

    fn query_live_name(&self) -> Result<String, HelperError> {
        unsafe { self.stored.element.CurrentName() }
            .map(uia::control_name)
            .map_err(|_| {
                HelperError::new(
                    "stale_ref",
                    "Cannot verify UI element name before input (fail-closed).",
                )
            })
    }

    fn verify_point_policy_and_hit(&self, cx: i32, cy: i32) -> Result<(), HelperError> {
        let Some(hit_info) = window_info_at_point(cx, cy) else {
            return Err(HelperError::new(
                "blocked",
                format!("Cannot identify target window at ({cx},{cy}) (fail-closed)."),
            ));
        };
        self.policy.enforce_window(&hit_info, self.allow_elevated)?;
        if !self.step_app_id.is_empty() && !matches_process(&hit_info, self.step_app_id) {
            return Err(HelperError::new(
                "blocked",
                "Input target does not match the requested application.",
            ));
        }
        self.uia.verify_point_hits_control(self.stored, cx, cy)
    }

    fn resolve_after_focus(&self, gate: Dispatch<'_>) -> Result<(i32, i32), HelperError> {
        relocate_and_verify_hid_point(
            self.ref_id,
            self.expected_name,
            || {
                focus_hwnd_strict(
                    self.stored.hwnd,
                    self.stored.pid,
                    self.stored.process_create_time,
                    gate,
                )?;
                if sleep_cancellable(25, gate.cancel) {
                    return Err(HelperError::new(
                        "unavailable",
                        "Input cancelled in flight.",
                    ));
                }
                Ok(())
            },
            || self.query_live_bounds(),
            || self.query_live_name(),
            |cx, cy| is_point_occluded(self.stored.hwnd, cx, cy),
            |cx, cy| self.verify_point_policy_and_hit(cx, cy),
        )
    }

    fn verify_at(&self, point: (i32, i32)) -> Result<(), HelperError> {
        verify_hid_target_at_point(
            self.ref_id,
            self.expected_name,
            point,
            || self.query_live_bounds(),
            || self.query_live_name(),
            |cx, cy| is_point_occluded(self.stored.hwnd, cx, cy),
            |cx, cy| self.verify_point_policy_and_hit(cx, cy),
        )
    }
}

fn bounds_contains(bounds: &Bounds, x: i32, y: i32) -> bool {
    bounds.width > 0
        && bounds.height > 0
        && x >= bounds.x
        && x < bounds.x + bounds.width
        && y >= bounds.y
        && y < bounds.y + bounds.height
}

fn verify_hid_target_at_point(
    ref_id: &str,
    expected_name: &str,
    (cx, cy): (i32, i32),
    query_bounds: impl FnOnce() -> Result<Bounds, HelperError>,
    query_name: impl FnOnce() -> Result<String, HelperError>,
    is_occluded: impl FnOnce(i32, i32) -> bool,
    verify_point: impl FnOnce(i32, i32) -> Result<(), HelperError>,
) -> Result<(), HelperError> {
    let bounds = query_bounds()?;
    if !bounds_contains(&bounds, cx, cy) {
        return Err(HelperError::new(
            "stale_ref",
            format!("Control {ref_id} moved away from ({cx},{cy}). Observe again."),
        ));
    }
    if is_occluded(cx, cy) {
        return Err(HelperError::new(
            "occluded",
            format!("Point ({cx},{cy}) for {ref_id} is occluded by another window."),
        ));
    }
    verify_point(cx, cy)?;
    if !expected_name.is_empty() && query_name()? != expected_name {
        return Err(HelperError::new(
            "stale_ref",
            format!("Control {ref_id} label changed before input. Observe again."),
        ));
    }
    Ok(())
}

fn relocate_and_verify_hid_point(
    ref_id: &str,
    expected_name: &str,
    focus: impl FnOnce() -> Result<(), HelperError>,
    query_bounds: impl FnOnce() -> Result<Bounds, HelperError>,
    query_name: impl FnOnce() -> Result<String, HelperError>,
    is_occluded: impl FnOnce(i32, i32) -> bool,
    verify_point: impl FnOnce(i32, i32) -> Result<(), HelperError>,
) -> Result<(i32, i32), HelperError> {
    focus()?;
    let bounds = query_bounds()?;
    if bounds.width <= 0 || bounds.height <= 0 {
        return Err(HelperError::new(
            "stale_ref",
            "UI element currently has empty bounds.",
        ));
    }
    let point = (bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    verify_hid_target_at_point(
        ref_id,
        expected_name,
        point,
        || Ok(bounds),
        query_name,
        is_occluded,
        verify_point,
    )?;
    Ok(point)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matched_window_replaces_the_previous_capture_target() {
        let window = |id: &str| WindowInfo {
            window_id: id.into(),
            ..Default::default()
        };
        let mut last = Some(window("A"));
        assert!(adopt_wait_target(&mut last, &window("B")));
        assert_eq!(last.as_ref().unwrap().window_id, "B");
        assert!(!adopt_wait_target(&mut last, &window("B")));
    }

    #[test]
    fn initial_button_name_read_cannot_hide_a_temporary_foreground_window() {
        use std::cell::Cell;
        use windows::core::BSTR;
        for exposed in [true, false] {
            for actual in ["Submit", "Changed"] {
                let foreground = Cell::new(false);
                let mut input = InputController::new();
                input.simulate_input(200, 100, 100);
                input.begin_batch();
                let cancel = AtomicBool::new(false);
                let gate = Dispatch {
                    cancel: &cancel,
                    activity: &|| input.check_exposure(foreground.get()),
                };
                let mut calls = 0;
                let result = (|| {
                    gate.check()?;
                    let matches = gate.name_matches("Submit", || {
                        foreground.set(exposed);
                        input.simulate_input(300, 100, 150);
                        Ok(BSTR::from(actual))
                    })?;
                    foreground.set(false);
                    input.simulate_input(300, 100, 200);
                    guards::commit_guarded(gate, matches, || {
                        calls += 1;
                        Ok(())
                    })
                })();
                assert_eq!(calls, usize::from(!exposed && actual == "Submit"));
                if exposed {
                    assert_eq!(result.unwrap_err().code, "human_takeover");
                } else if actual != "Submit" {
                    assert_eq!(result.unwrap_err().code, "blocked");
                } else {
                    result.unwrap();
                }
            }
        }
    }

    #[test]
    fn input_baseline_keeps_captured_frame_geometry_across_wait_target_updates() {
        let make_win = |id: &str, x: i32| WindowInfo {
            window_id: id.into(),
            app_id: "demo".into(),
            pid: 42,
            dpi: 96,
            bounds: Some(Bounds {
                x,
                y: 200,
                width: 800,
                height: 600,
            }),
            ..Default::default()
        };

        // 1. Same window moved after screenshot (x=100 -> x=150):
        // wait_text refreshes last_target_window to x=150, but coordinate verification
        // uses the immutable CapturedFrame geometry (x=100) and rejects with stale_ref.
        let win_a_100 = make_win("w:100:2a:17", 100);
        let win_a_150 = make_win("w:100:2a:17", 150);
        let mut last = Some(win_a_100.clone());
        let baseline = InputBaseline::capture(
            Some(CapturedFrame {
                keyboard: None,
                window: win_a_100.clone(),
            }),
            last.as_ref(),
        );
        assert!(!adopt_wait_target(&mut last, &win_a_150));
        assert_eq!(last.as_ref().unwrap().bounds, win_a_150.bounds);
        let err = target::verify(baseline.window.as_ref(), "w:100:2a:17", &win_a_150)
            .expect_err("moved window must reject stale screenshot coordinates");
        assert_eq!(err.code, "stale_ref");

        // 2. Same window unmoved (x=100 -> x=100): wait_text + coordinate verification passes.
        let mut last_same = Some(win_a_100.clone());
        let baseline_same = InputBaseline::capture(
            Some(CapturedFrame {
                keyboard: None,
                window: win_a_100.clone(),
            }),
            last_same.as_ref(),
        );
        assert!(!adopt_wait_target(&mut last_same, &win_a_100));
        assert!(target::verify(baseline_same.window.as_ref(), "w:100:2a:17", &win_a_100).is_ok());

        // 3. Cross-window wait_text (A -> B): last_target_window switches to B for post-batch
        // refresh & follow-up screenshot, while old input baseline stays bound to A and refuses B.
        let win_b = make_win("w:200:2a:17", 300);
        let mut last_cross = Some(win_a_100.clone());
        let baseline_cross = InputBaseline::capture(
            Some(CapturedFrame {
                keyboard: None,
                window: win_a_100,
            }),
            last_cross.as_ref(),
        );
        assert!(adopt_wait_target(&mut last_cross, &win_b));
        assert_eq!(last_cross.as_ref().unwrap().window_id, "w:200:2a:17");
        let cross_err = target::verify(baseline_cross.window.as_ref(), "w:200:2a:17", &win_b)
            .expect_err("cross-window wait must not rebind old screenshot coordinates");
        assert_eq!(cross_err.code, "occluded");
    }

    #[test]
    fn process_selection_ignores_misleading_titles() {
        let word = WindowInfo {
            app_id: "winword".into(),
            process_name: "WINWORD.EXE".into(),
            title: "Notepad notes".into(),
            ..Default::default()
        };
        let pad = WindowInfo {
            app_id: "notepad".into(),
            process_name: "notepad.exe".into(),
            ..Default::default()
        };
        let windows = [word, pad];
        for name in ["notepad", "NotePad.EXE"] {
            assert_eq!(
                windows.iter().position(|w| matches_process(w, name)),
                Some(1)
            );
        }
        assert!(!matches_process(&windows[0], "notepad"));
        assert!(!matches_process(&windows[1], "note"));
    }

    #[test]
    fn policy_guard_fails_closed_on_empty_token_and_enforces_exact_allowlist() {
        let mut guard = PolicyGuard::default();
        guard.update(&HelloParams {
            local_refresh: false,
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
            local_refresh: false,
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

        // Hotkey alias canonicalization parity across all 8 input.rs::parse_vk alias pairs.
        let mut alias_guard = PolicyGuard::default();
        alias_guard.update(&HelloParams {
            local_refresh: false,
            allow_elevated: false,
            allow_agent_host: false,
            blocked_apps: vec![],
            allowed_apps: vec![],
            blocked_hotkeys: vec![
                "ctrl+enter".into(),
                "ctrl+backspace".into(),
                "ctrl+pageup".into(),
                "ctrl+pagedown".into(),
                "alt+left".into(),
                "alt+right".into(),
                "alt+up".into(),
                "alt+down".into(),
            ],
        });
        for alias_combo in [
            "ctrl+return",
            "ctrl+bs",
            "ctrl+pgup",
            "ctrl+pgdn",
            "alt+arrowleft",
            "alt+arrowright",
            "alt+arrowup",
            "alt+arrowdown",
        ] {
            assert!(
                alias_guard.check_hotkey(alias_combo).is_err(),
                "alias combo {alias_combo:?} must match canonical blocked hotkey"
            );
        }
    }

    #[test]
    fn launch_requires_a_unique_new_window_owned_by_the_live_child() {
        let snapshot = |rows: &[(u32, &str)]| windows_util::WindowEnumResult {
            windows: rows
                .iter()
                .map(|&(pid, id)| WindowInfo {
                    pid,
                    window_id: id.to_string(),
                    process_create_time: 1,
                    process_name: "editor".into(),
                    ..Default::default()
                })
                .collect(),
            incomplete: false,
            unknown_rects: Vec::new(),
        };
        let before = snapshot(&[(1, "old")]);
        let mut samples =
            [snapshot(&[(1, "old")]), snapshot(&[(1, "old"), (2, "new")])].into_iter();
        let selected = wait_for_launch(&before, 2, || samples.next(), || true).unwrap();
        assert_eq!(selected.window_id, "new");
        for windows in [
            None,
            Some(snapshot(&[(1, "old"), (1, "forwarded")])),
            Some(snapshot(&[(2, "a"), (2, "b")])),
        ] {
            let mut next = windows;
            assert!(wait_for_launch(&before, 2, || next.take(), || false).is_none());
        }
    }

    #[test]
    fn cancelled_selection_never_deletes_text() {
        let cancel = AtomicBool::new(false);
        let mut sent = Vec::new();
        let result = clear_field(&cancel, |key| {
            sent.push(key.to_owned());
            cancel.store(true, Ordering::SeqCst);
            Ok(())
        });
        assert_eq!(result.unwrap_err().code, "uncertain");
        assert_eq!(sent, ["ctrl+a"]);

        // Pre-dispatch cancellation before ctrl+a stays unavailable (not uncertain).
        let pre_cancel = AtomicBool::new(true);
        let pre = clear_field(&pre_cancel, |_| panic!("must not dispatch after cancel"));
        assert_eq!(pre.unwrap_err().code, "unavailable");
    }

    #[test]
    fn mark_uncertain_converts_post_side_effect_errors_and_preserves_takeover() {
        for code in ["stale_ref", "occluded", "unavailable"] {
            let converted = mark_uncertain(HelperError::new(code, "detail"));
            assert_eq!(converted.code, "uncertain");
            assert_eq!(converted.message, "detail");
            let (rep, stop) =
                step_error_report(1, "type", "e1", &converted.code, &converted.message);
            assert_eq!(rep.status, "uncertain");
            assert_eq!(rep.error_code, "unavailable");
            assert_eq!(stop, "step_failed");
        }
        // Post-side-effect human_takeover MUST emit status="uncertain" AND stop_reason="human_takeover".
        let takeover = mark_uncertain(HelperError::new("human_takeover", "user moved mouse"));
        let (rep, stop) =
            step_error_report(1, "drag", "(10,20)", &takeover.code, &takeover.message);
        assert_eq!(rep.status, "uncertain");
        assert_eq!(rep.error_code, "human_takeover");
        assert_eq!(stop, "human_takeover");
    }

    static TEST_BACKEND_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn cancelled_observe_returns_err_instead_of_swallowing() {
        let _guard = TEST_BACKEND_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut backend = PlatformBackend::new().expect("init backend");
        let cancel = Arc::new(AtomicBool::new(true));
        let err = backend
            .observe(
                &ObserveParams {
                    follow_up: false,
                    region: None,
                    mode: "both".into(),
                    app_id: String::new(),
                    window_id: String::new(),
                    max_depth: 4,
                    max_elements: 20,
                },
                &cancel,
            )
            .err()
            .expect("cancelled observe must return Err");
        assert_eq!(err.code, "unavailable");
    }

    #[test]
    fn sleep_cancellable_aborts_promptly_when_flag_is_set() {
        let flag = Arc::new(AtomicBool::new(true));
        let start = Instant::now();
        assert!(sleep_cancellable(5000, &flag));
        assert!(start.elapsed() < Duration::from_millis(100));
    }

    #[test]
    fn host_ancestor_self_guard_refuses_even_when_app_is_allowlisted() {
        let mut ancestors = HashSet::new();
        ancestors.insert(7777);
        let mut guard = PolicyGuard::with_host_ancestors(ancestors);
        guard.update(&HelloParams {
            local_refresh: false,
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
            local_refresh: false,
            allow_elevated: false,
            allow_agent_host: true,
            blocked_apps: vec![],
            allowed_apps: vec!["code".into()],
            blocked_hotkeys: vec![],
        });
        assert!(!guard.is_window_disallowed(&host_ide));
        assert!(guard.enforce_window(&host_ide, false).is_ok());
    }

    #[test]
    fn early_error_in_app_and_wait_clears_frame_pending() {
        let _guard = TEST_BACKEND_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut backend = PlatformBackend::new().expect("init backend");
        let cancel = Arc::new(AtomicBool::new(false));

        backend.frame_pending = Some(CapturedFrame {
            keyboard: None,
            window: WindowInfo::default(),
        });
        let app_err = backend
            .app(
                &AppParams {
                    action: "open".into(),
                    app_id: String::new(),
                    window_id: String::new(),
                    app_name: String::new(),
                    allow_elevated: false,
                },
                &cancel,
            )
            .err()
            .expect("empty open target must return Err");
        assert_eq!(app_err.code, "blocked");
        assert!(
            backend.frame_pending.is_none(),
            "app early error must clear frame_pending"
        );

        backend.frame_pending = Some(CapturedFrame {
            keyboard: None,
            window: WindowInfo::default(),
        });
        let wait_err = backend
            .wait(
                &WaitParams {
                    until: "invalid_mode".into(),
                    app_id: String::new(),
                    window_id: String::new(),
                    text: String::new(),
                    timeout_ms: 100,
                    match_role: String::new(),
                },
                &cancel,
            )
            .err()
            .expect("invalid wait mode must return Err");
        assert_eq!(wait_err.code, "bad_request");
        assert!(
            backend.frame_pending.is_none(),
            "wait early error must clear frame_pending"
        );
    }

    #[test]
    fn failed_screenshot_app_and_wait_invalidate_prior_view_refs() {
        let _guard = TEST_BACKEND_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut backend = PlatformBackend::new().expect("init backend");
        let cancel = Arc::new(AtomicBool::new(false));
        let root = backend.uia.root_element();
        let seed_view = |b: &mut PlatformBackend| {
            b.view.refs.insert(
                "e1".into(),
                uia::StoredRef {
                    hwnd: HWND::default(),
                    pid: 42,
                    process_create_time: 17,
                    element: root.clone(),
                },
            );
            b.last_target_window = Some(WindowInfo {
                window_id: "w:100:2a:17".into(),
                pid: 42,
                process_create_time: 17,
                ..Default::default()
            });
        };

        // 1. Failed targeted screenshot must invalidate prior view refs and last_target_window.
        seed_view(&mut backend);
        let shot_err = backend
            .observe(
                &ObserveParams {
                    mode: "screenshot".into(),
                    app_id: String::new(),
                    window_id: "w:deadbeef:1:1".into(),
                    max_depth: 8,
                    max_elements: 50,
                    region: None,
                    follow_up: false,
                },
                &cancel,
            )
            .err()
            .expect("missing screenshot target must fail");
        assert_eq!(shot_err.code, "not_found");
        assert!(
            backend.view.refs.is_empty(),
            "failed screenshot must invalidate prior UI refs"
        );
        assert!(
            backend.last_target_window.is_none(),
            "failed screenshot must clear last_target_window"
        );

        // 2. Early error in app() must invalidate prior view refs.
        seed_view(&mut backend);
        let app_err = backend
            .app(
                &AppParams {
                    action: "focus".into(),
                    app_id: String::new(),
                    window_id: "w:deadbeef:1:1".into(),
                    app_name: String::new(),
                    allow_elevated: false,
                },
                &cancel,
            )
            .err()
            .expect("missing app target must fail");
        assert_eq!(app_err.code, "not_found");
        assert!(
            backend.view.refs.is_empty(),
            "failed app must invalidate prior UI refs"
        );

        // 3. Early error in wait() must invalidate prior view refs.
        seed_view(&mut backend);
        let wait_err = backend
            .wait(
                &WaitParams {
                    until: "invalid_mode".into(),
                    app_id: String::new(),
                    window_id: String::new(),
                    text: String::new(),
                    timeout_ms: 100,
                    match_role: String::new(),
                },
                &cancel,
            )
            .err()
            .expect("invalid wait mode must fail");
        assert_eq!(wait_err.code, "bad_request");
        assert!(
            backend.view.refs.is_empty(),
            "failed wait must invalidate prior UI refs"
        );
    }

    #[test]
    fn same_window_sampling_limits_survive_invalidation_while_refs_clear_and_other_windows_reset() {
        let _guard = TEST_BACKEND_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut backend = PlatformBackend::new().expect("init backend");
        let root = backend.uia.root_element();
        let custom = uia::SampleLimits {
            depth: 20,
            elements: 220,
        };
        let mut entries = Vec::with_capacity(180);
        for i in 1..=180 {
            entries.push((
                crate::protocol::UiElement {
                    ref_id: String::new(),
                    role: "text".into(),
                    name: format!("Item {i}"),
                    window_id: "w:100:2a:17".into(),
                    ..Default::default()
                },
                uia::StoredRef {
                    hwnd: HWND::default(),
                    pid: 42,
                    process_create_time: 17,
                    element: root.clone(),
                },
            ));
        }
        let published = backend.view.publish(
            uia::Sample {
                entries,
                truncated: 0,
                limits: custom,
            },
            "w:100:2a:17",
        );
        assert_eq!(published.len(), 180);
        assert_eq!(backend.view.refs.len(), 180);

        // Invalidation (as performed at wait()/app()/failed screenshot entry) must clear all old refs
        // and the active view window_id, while preserving custom limits for the same window.
        backend.invalidate_observation();
        assert!(backend.view.refs.is_empty());
        assert!(backend.view.window_id().is_empty());

        let same_win = backend.view.limits_for("w:100:2a:17");
        assert_eq!(same_win.depth, 20);
        assert_eq!(same_win.elements, 220);
        assert!(same_win.elements >= 180);
        let same_win_upper = backend.view.limits_for("W:100:2A:17");
        assert_eq!(same_win_upper.depth, 20);
        assert_eq!(same_win_upper.elements, 220);

        // A different window falls back to default sampling limits.
        let other_win = backend.view.limits_for("w:200:99:18");
        let defaults = uia::SampleLimits::default();
        assert_eq!(other_win.depth, defaults.depth);
        assert_eq!(other_win.elements, defaults.elements);
    }

    #[test]
    fn follow_up_sample_failure_blocks_clipboard_write_on_takeover_and_missing_baseline() {
        let _guard = TEST_BACKEND_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut backend = PlatformBackend::new().expect("init backend");
        let cancel = AtomicBool::new(false);
        let frame = || CapturedFrame {
            keyboard: None,
            window: WindowInfo::default(),
        };

        // Both single-read failures at passive frame publication retain the prior valid field,
        // so user input after the screenshot returns still blocks clipboard(write) with 0 writes.
        for (publish_sample, after_user) in [
            ((Some((0, 0)), None), (Some((0, 0)), Some(300))),
            ((None, Some(100)), (Some((220, 0)), Some(100))),
        ] {
            backend.input.simulate_input(0, 0, 100);
            backend.input.begin_batch();
            backend.frame_pending = Some(frame());
            backend
                .input
                .simulate_sample(publish_sample.0, publish_sample.1);
            backend.input.finish_follow_up(|| false, true).unwrap();
            backend.input.simulate_sample(after_user.0, after_user.1);
            let mut writes = 0usize;
            let err = backend
                .write_clipboard_guarded(&cancel, |gate| {
                    gate.commit(|| {
                        writes += 1;
                        Ok(())
                    })
                })
                .unwrap_err();
            assert_eq!(err.code, "human_takeover");
            assert_eq!(writes, 0);
        }

        // Normal sampling: unrelated background activity before publication does not block writes.
        backend.input.simulate_input(0, 0, 100);
        backend.input.begin_batch();
        backend.frame_pending = Some(frame());
        backend.input.simulate_input(220, 0, 300);
        backend.input.finish_follow_up(|| false, true).unwrap();
        let mut writes = 0usize;
        backend
            .write_clipboard_guarded(&cancel, |gate| {
                gate.commit(|| {
                    writes += 1;
                    Ok(())
                })
            })
            .unwrap();
        assert_eq!(writes, 1);

        // User input after publication still blocks the next write.
        backend.input.simulate_input(220, 0, 301);
        let err = backend
            .write_clipboard_guarded(&cancel, |gate| {
                gate.commit(|| {
                    writes += 1;
                    Ok(())
                })
            })
            .unwrap_err();
        assert_eq!(err.code, "human_takeover");
        assert_eq!(writes, 1);

        // Without any trusted prior value, clipboard(write) stays blocked until a valid baseline exists.
        for missing in [(Some((0, 0)), None), (None, Some(100)), (None, None)] {
            backend.input.simulate_sample(missing.0, missing.1);
            backend.input.begin_batch();
            backend.frame_pending = Some(frame());
            backend.input.finish_follow_up(|| false, true).unwrap();
            backend.input.simulate_input(0, 0, 100);
            let mut writes = 0usize;
            let err = backend
                .write_clipboard_guarded(&cancel, |gate| {
                    gate.commit(|| {
                        writes += 1;
                        Ok(())
                    })
                })
                .unwrap_err();
            assert_eq!(err.code, "unavailable");
            assert_eq!(writes, 0);

            // Clearing the unverified frame and starting a fresh batch after recovery allows writes.
            backend.frame_pending = None;
            backend
                .write_clipboard_guarded(&cancel, |gate| {
                    gate.commit(|| {
                        writes += 1;
                        Ok(())
                    })
                })
                .unwrap();
            assert_eq!(writes, 1);
        }
    }

    #[test]
    fn focus_takeover_survives_subsequent_sampling_failure_and_sampling_only_stays_unavailable() {
        use windows::Win32::System::Threading::GetCurrentProcessId;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
            WS_VISIBLE,
        };
        use windows::core::w;

        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!(""),
                WS_POPUP | WS_VISIBLE,
                -30000,
                -30000,
                100,
                50,
                None,
                None,
                None,
                None,
            )
            .expect("create offscreen focus test window")
        };
        let info = window_info_for_hwnd(hwnd, HWND::default(), false)
            .expect("query offscreen focus window info");
        let pid = unsafe { GetCurrentProcessId() };
        assert_eq!(info.pid, pid);

        let run_focus = |ticks: &[Option<u32>]| -> Result<(), HelperError> {
            let mut input = InputController::new();
            input.simulate_sequence(ticks.iter().copied().map(|t| (Some((0, 0)), t)));
            input.begin_batch();
            input.watch(true);
            let cancel = AtomicBool::new(false);
            let gate = Dispatch {
                cancel: &cancel,
                activity: &|| input.ensure_not_taken_over(),
            };
            let result = input.guarded(&cancel, || {
                focus_hwnd_strict(hwnd, info.pid, info.process_create_time, gate)
            });
            if let Err(err) = input.ensure_not_taken_over() {
                if err.code == "human_takeover" {
                    return Err(HelperError::new(
                        "human_takeover",
                        "User input during application control. The action may have taken effect. Do not repeat it.",
                    ));
                }
                if result.is_ok() {
                    return Err(err);
                }
            }
            result
        };

        // Takeover (100 -> 200) followed by sampling failures must still report human_takeover.
        let takeover =
            run_focus(&[Some(100), Some(100), Some(100), Some(200), None, None]).unwrap_err();
        assert_eq!(takeover.code, "human_takeover");

        // Sampling failure with no user input must stay unavailable (not human_takeover).
        let unavail = run_focus(&[Some(100), Some(100), Some(100), None, None, None]).unwrap_err();
        assert_eq!(unavail.code, "unavailable");

        unsafe {
            let _ = DestroyWindow(hwnd);
        }
    }

    #[test]
    fn post_step_sampling_failure_preserves_partial_send_detail_and_attaches_warning() {
        let partial = "SendInput partially delivered only 2/4 events.";
        let sample_msg =
            "Cannot verify desktop user input baseline or live input state (fail-closed).";
        let mut warning = String::new();
        let (rep, stop) = *reconcile_step_outcome(
            1,
            "type",
            "",
            Err(Box::new(step_error_report(
                1,
                "type",
                "",
                "uncertain",
                partial,
            ))),
            Err(HelperError::new("unavailable", sample_msg)),
            &mut warning,
        )
        .unwrap_err();
        assert_eq!(rep.status, "uncertain");
        assert_eq!(rep.error_code, "unavailable");
        assert_eq!(rep.detail, partial);
        assert_eq!(stop, "step_failed");
        assert!(warning.contains(sample_msg));

        // Positive takeover during post-step check still supersedes partial send as human_takeover.
        let mut takeover_warn = String::new();
        let (rep, stop) = *reconcile_step_outcome(
            1,
            "type",
            "",
            Err(Box::new(step_error_report(
                1,
                "type",
                "",
                "uncertain",
                partial,
            ))),
            Err(HelperError::new("human_takeover", "user moved mouse")),
            &mut takeover_warn,
        )
        .unwrap_err();
        assert_eq!(rep.status, "uncertain");
        assert_eq!(rep.error_code, "human_takeover");
        assert_eq!(stop, "human_takeover");
    }

    #[test]
    fn untitled_window_fallback_uses_null_foreground_and_only_monitors_real_foreground() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
            WS_VISIBLE,
        };
        use windows::core::w;

        let _guard = TEST_BACKEND_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut backend = PlatformBackend::new().expect("init backend");
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!(""),
                WS_POPUP | WS_VISIBLE,
                -30000,
                -30000,
                100,
                50,
                None,
                None,
                None,
                None,
            )
            .expect("create offscreen untitled test window")
        };
        let initial = window_info_for_hwnd(hwnd, HWND::default(), false)
            .expect("query offscreen untitled window");

        // 1. Untitled window absent from enumerated list while system has no foreground window (None):
        // fallback must report is_active=false so passive follow-up keeps its screenshot despite unrelated input.
        let (_, passive_info) = backend
            .resolve_target_window_with_fg("", &initial.window_id, "", &[], None)
            .expect("resolve untitled window with no foreground");
        assert!(!passive_info.is_active);
        backend.input.simulate_input(0, 0, 100);
        backend.input.begin_batch();
        backend.input.watch(passive_info.is_active);
        backend.input.simulate_input(220, 0, 300);
        backend.input.finish_follow_up(|| false, true).unwrap();

        // 2. When the window truly IS the foreground window (Some(hwnd)):
        // is_active=true activates foreground monitoring and intercepts unrelated activity as human_takeover.
        let (_, active_info) = backend
            .resolve_target_window_with_fg("", &initial.window_id, "", &[], Some(hwnd))
            .expect("resolve untitled window as foreground");
        assert!(active_info.is_active);
        backend.input.simulate_input(0, 0, 100);
        backend.input.begin_batch();
        backend.input.watch(active_info.is_active);
        backend.input.simulate_input(220, 0, 300);
        let err = backend.input.finish_follow_up(|| false, true).unwrap_err();
        assert_eq!(err.code, "human_takeover");

        unsafe {
            let _ = DestroyWindow(hwnd);
        }
    }

    #[test]
    fn refresh_wait_target_updates_moved_window_bounds_and_falls_back_when_closed() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, SWP_NOACTIVATE, SWP_NOZORDER, SetWindowPos,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP, WS_VISIBLE,
        };
        use windows::core::w;

        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!(""),
                WS_POPUP | WS_VISIBLE,
                -30000,
                -30000,
                100,
                50,
                None,
                None,
                None,
                None,
            )
            .expect("create offscreen test window");
            let initial = window_info_for_hwnd(hwnd, HWND::default(), false)
                .expect("query initial window info");
            assert_eq!(
                initial.bounds,
                Some(Bounds {
                    x: -30000,
                    y: -30000,
                    width: 100,
                    height: 50,
                })
            );
            SetWindowPos(
                hwnd,
                None,
                -29900,
                -29850,
                140,
                70,
                SWP_NOACTIVATE | SWP_NOZORDER,
            )
            .expect("move test window");
            let refreshed = refresh_wait_target(hwnd, initial.clone());
            assert_eq!(refreshed.window_id, initial.window_id);
            assert_eq!(
                refreshed.bounds,
                Some(Bounds {
                    x: -29900,
                    y: -29850,
                    width: 140,
                    height: 70,
                })
            );
            let _ = DestroyWindow(hwnd);
            let fallback = refresh_wait_target(hwnd, initial.clone());
            assert_eq!(fallback.bounds, initial.bounds);
        }
    }

    #[test]
    fn hid_relocate_recomputes_bounds_after_focus_and_rejects_swapped_neighbor() {
        use std::cell::Cell;

        // Before window activation: target is at x=200, neighbor is at x=250.
        // Activation swaps their positions: target moves to x=250, neighbor moves to x=200.
        let activated = Cell::new(false);
        let control_at = |x: i32| {
            if activated.get() {
                if (240..=260).contains(&x) {
                    "target"
                } else {
                    "neighbor"
                }
            } else if (190..=210).contains(&x) {
                "target"
            } else {
                "neighbor"
            }
        };

        // Case 1: Focus happens BEFORE bounds query, so target relocates to x=250 and hit-test confirms "target".
        let pt = relocate_and_verify_hid_point(
            "e1",
            "",
            || {
                activated.set(true);
                Ok(())
            },
            || {
                assert!(
                    activated.get(),
                    "bounds must be queried AFTER focus settles"
                );
                Ok(Bounds {
                    x: 240,
                    y: 100,
                    width: 20,
                    height: 20,
                })
            },
            || panic!("query_name must not run when expected_name is empty"),
            |_, _| false,
            |x, _| {
                if control_at(x) == "target" {
                    Ok(())
                } else {
                    Err(HelperError::new("stale_ref", "neighbor at point"))
                }
            },
        )
        .unwrap();
        assert_eq!(pt, (250, 110));

        // Case 2: Target swaps with neighbor after bounds read -> hit-test sees neighbor and returns stale_ref!
        let mut dispatched = false;
        let res = relocate_and_verify_hid_point(
            "e1",
            "",
            || {
                activated.set(true);
                Ok(())
            },
            || {
                Ok(Bounds {
                    x: 190,
                    y: 100,
                    width: 20,
                    height: 20,
                })
            },
            || panic!("query_name must not run when expected_name is empty"),
            |_, _| false,
            |x, _| {
                if control_at(x) == "target" {
                    Ok(())
                } else {
                    Err(HelperError::new("stale_ref", "neighbor at point"))
                }
            },
        );
        if res.is_ok() {
            dispatched = true;
        }
        assert!(!dispatched, "neighbor control must never be clicked");
        assert_eq!(res.unwrap_err().code, "stale_ref");
    }

    #[test]
    fn hid_relocate_rejects_in_place_label_change_during_focus() {
        use std::cell::RefCell;

        let live_label = RefCell::new("Submit".to_string());
        let mut clicks = 0usize;
        let res = relocate_and_verify_hid_point(
            "e1",
            "Submit",
            || {
                // Focus triggers an in-place label mutation on the exact same control/bounds.
                *live_label.borrow_mut() = "Delete".to_string();
                Ok(())
            },
            || {
                Ok(Bounds {
                    x: 240,
                    y: 100,
                    width: 20,
                    height: 20,
                })
            },
            || Ok(live_label.borrow().clone()),
            |_, _| false,
            |_, _| Ok(()),
        );
        if res.is_ok() {
            clicks += 1;
        }
        assert_eq!(
            clicks, 0,
            "control with changed label must never be clicked"
        );
        assert_eq!(res.unwrap_err().code, "stale_ref");

        // Unchanged label after focus succeeds cleanly.
        let ok_pt = relocate_and_verify_hid_point(
            "e1",
            "Submit",
            || Ok(()),
            || {
                Ok(Bounds {
                    x: 240,
                    y: 100,
                    width: 20,
                    height: 20,
                })
            },
            || Ok("Submit".to_string()),
            |_, _| false,
            |_, _| Ok(()),
        )
        .unwrap();
        assert_eq!(ok_pt, (250, 110));
    }

    #[test]
    fn verify_hid_target_at_point_rejects_shifted_bounds_and_passes_contained_point() {
        // Point (250, 110) inside live bounds [240..260, 100..120) -> Ok.
        assert!(
            verify_hid_target_at_point(
                "e1",
                "Submit",
                (250, 110),
                || {
                    Ok(Bounds {
                        x: 240,
                        y: 100,
                        width: 20,
                        height: 20,
                    })
                },
                || Ok("Submit".to_string()),
                |_, _| false,
                |_, _| Ok(()),
            )
            .is_ok()
        );

        // Hover/click-1 shifts control down to y=140 -> (250, 110) is no longer inside live bounds -> stale_ref.
        let shifted = verify_hid_target_at_point(
            "e1",
            "Submit",
            (250, 110),
            || {
                Ok(Bounds {
                    x: 240,
                    y: 140,
                    width: 20,
                    height: 20,
                })
            },
            || Ok("Submit".to_string()),
            |_, _| false,
            |_, _| Ok(()),
        )
        .unwrap_err();
        assert_eq!(shifted.code, "stale_ref");

        // Control remains at bounds but label mutated before press 2 -> stale_ref.
        let renamed = verify_hid_target_at_point(
            "e1",
            "Submit",
            (250, 110),
            || {
                Ok(Bounds {
                    x: 240,
                    y: 100,
                    width: 20,
                    height: 20,
                })
            },
            || Ok("Delete".to_string()),
            |_, _| false,
            |_, _| Ok(()),
        )
        .unwrap_err();
        assert_eq!(renamed.code, "stale_ref");
    }

    #[test]
    fn deferred_selector_recheck_blocks_renamed_or_morphed_fields_and_preserves_takeover() {
        let cancel = AtomicBool::new(false);
        let gate = Dispatch::quiet(&cancel);

        // Positive: unchanged role + name passes cleanly.
        verify_deferred_selector_with(
            gate,
            "edit",
            "Recipient",
            || Some("edit"),
            || Ok(windows::core::BSTR::from("Recipient")),
        )
        .unwrap();

        // Negative: preceding step (e.g. toggling Use company) renamed Recipient -> Company -> stale_ref.
        let err = verify_deferred_selector_with(
            gate,
            "edit",
            "Recipient",
            || Some("edit"),
            || Ok(windows::core::BSTR::from("Company")),
        )
        .unwrap_err();
        assert_eq!(err.code, "stale_ref");

        // Negative: control role morphed before dispatch -> stale_ref.
        let role_err = verify_deferred_selector_with(
            gate,
            "edit",
            "Recipient",
            || Some("button"),
            || Ok(windows::core::BSTR::from("Recipient")),
        )
        .unwrap_err();
        assert_eq!(role_err.code, "stale_ref");

        // Non-interference: ordinary non-deferred step (empty new_role & new_name) skips selector check.
        verify_deferred_selector_with(
            gate,
            "",
            "",
            || panic!("must not read role for non-deferred step"),
            || panic!("must not read name for non-deferred step"),
        )
        .unwrap();

        // Takeover priority: human_takeover beats stale_ref even if the field was renamed.
        let takeover_gate = Dispatch {
            cancel: &cancel,
            activity: &|| Err(HelperError::new("human_takeover", "User moved mouse.")),
        };
        let tk = verify_deferred_selector_with(
            takeover_gate,
            "edit",
            "Recipient",
            || Some("edit"),
            || Ok(windows::core::BSTR::from("Company")),
        )
        .unwrap_err();
        assert_eq!(tk.code, "human_takeover");
    }

    #[test]
    fn local_refresh_is_skipped_when_require_full_refresh_or_checkpoint_is_set() {
        let make_params = |require_full_refresh: bool, checkpoint: bool| -> ActParams {
            serde_json::from_value(serde_json::json!({
                "steps": [{"op": "click", "ref": "e1", "checkpoint": checkpoint}],
                "require_full_refresh": require_full_refresh
            }))
            .expect("parse ActParams")
        };

        let plain = make_params(false, false);
        assert!(can_attempt_local_refresh(&plain, "", "", false, false));
        assert!(!can_attempt_local_refresh(
            &plain,
            "step_failed",
            "",
            false,
            false
        ));
        assert!(!can_attempt_local_refresh(&plain, "", "warn", false, false));
        assert!(!can_attempt_local_refresh(&plain, "", "", true, false));
        assert!(!can_attempt_local_refresh(&plain, "", "", false, true));

        let full_required = make_params(true, false);
        assert!(!can_attempt_local_refresh(
            &full_required,
            "",
            "",
            false,
            false
        ));

        let checkpointed = make_params(false, true);
        assert!(!can_attempt_local_refresh(
            &checkpointed,
            "",
            "",
            false,
            false
        ));

        let tracked: ActParams = serde_json::from_value(serde_json::json!({
            "steps": [{"op": "click", "ref": "e1"}],
            "track_refs": ["e1"]
        }))
        .expect("parse ActParams");
        assert!(!can_attempt_local_refresh(&tracked, "", "", false, false));
    }

    #[test]
    fn elevated_window_error_clips_long_title_so_reason_stays_intact() {
        let policy = PolicyGuard::default();
        let myanmar = "မြန်မာနိုင်ငံ စီးပွားရေးဖွံ့ဖြိုးတိုးတက်မှုနှင့် နိုင်ငံခြားရင်းနှီးမြှုပ်နှံမှု";
        for title in [
            "Task Manager".to_string(),
            "T".repeat(340),
            myanmar.to_string(),
        ] {
            let info = WindowInfo {
                window_id: "w:100:2a:17".into(),
                pid: 42,
                process_create_time: 17,
                title,
                app_id: "demo".into(),
                process_name: "demo.exe".into(),
                is_elevated: true,
                ..Default::default()
            };
            let err = policy.enforce_window(&info, false).unwrap_err();
            assert_eq!(err.code, "elevated_target");
            let reason = "is elevated (Windows UIPI blocks automation)";
            let reason_idx = err
                .message
                .find(reason)
                .expect("elevation reason must be present");
            if let Some(quote_idx) = err.message.find('"') {
                assert!(
                    reason_idx < quote_idx,
                    "elevation reason must precede title: {}",
                    err.message
                );
            }
            assert!(
                err.message.chars().count() <= 140,
                "formatted elevated error too long ({}): {}",
                err.message.chars().count(),
                err.message
            );
        }
    }
}
