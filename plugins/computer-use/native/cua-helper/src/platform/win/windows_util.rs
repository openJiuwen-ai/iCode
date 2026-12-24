// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(test)]
use std::sync::atomic::AtomicBool;
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    BOOL, CloseHandle, FILETIME, GlobalFree, HGLOBAL, HWND, LPARAM, POINT, RECT, WPARAM,
};
use windows::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FindClose, FindFirstFileW,
    WIN32_FIND_DATAW,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Memory::{
    GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, GetProcessTimes, OpenProcess, OpenProcessToken, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForSystem, GetDpiForWindow,
    SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetLastInputInfo, IsWindowEnabled, LASTINPUTINFO,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GA_ROOT, GetAncestor, GetForegroundWindow, GetSystemMetrics, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, HTCLIENT, HTHSCROLL, HTVSCROLL,
    IsIconic, IsWindow, IsWindowVisible, IsZoomed, PostMessageW, SM_CXSCREEN, SM_CXVIRTUALSCREEN,
    SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SMTO_ABORTIFHUNG,
    SMTO_NORMAL, SW_MAXIMIZE, SW_MINIMIZE, SW_RESTORE, SendMessageTimeoutW, SetForegroundWindow,
    ShowWindowAsync, WM_CLOSE, WM_NCHITTEST, WindowFromPoint,
};
use windows::core::{PCWSTR, PWSTR};

use crate::protocol::{Bounds, DisplayInfo, HelperError, WindowInfo};

const CF_UNICODETEXT: u32 = 13;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

pub fn enable_dpi_awareness() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

pub fn get_display_info() -> DisplayInfo {
    unsafe {
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        let dpi = GetDpiForSystem();
        let scale_factor = if dpi > 0 { f64::from(dpi) / 96.0 } else { 1.0 };
        DisplayInfo {
            width,
            height,
            scale_factor,
            virtual_left: GetSystemMetrics(SM_XVIRTUALSCREEN),
            virtual_top: GetSystemMetrics(SM_YVIRTUALSCREEN),
            virtual_width: GetSystemMetrics(SM_CXVIRTUALSCREEN),
            virtual_height: GetSystemMetrics(SM_CYVIRTUALSCREEN),
        }
    }
}

pub fn get_window_scale_factor(hwnd: HWND, fallback: f64) -> f64 {
    unsafe {
        let dpi = GetDpiForWindow(hwnd);
        if dpi > 0 {
            f64::from(dpi) / 96.0
        } else {
            fallback
        }
    }
}

/// Unforgeable window identity token binding ``(HWND, PID, process_create_time)`` to defeat HWND/PID reuse.
pub fn format_window_token(hwnd: HWND, pid: u32, process_create_time: u64) -> String {
    format!(
        "w:{:x}:{:x}:{:x}",
        hwnd.0 as usize, pid, process_create_time
    )
}

/// Parse an unforgeable window token ``w:<hwnd_hex>:<pid_hex>:<create_time_hex>``.
/// Rejects bare HWND strings or tokens with missing PID/create_time (fail-closed).
pub fn parse_window_token(window_id: &str) -> Option<(HWND, u32, u64)> {
    let mut parts = window_id.trim().split(':');
    if !parts.next()?.eq_ignore_ascii_case("w") {
        return None;
    }
    let hwnd_val = usize::from_str_radix(parts.next()?, 16).ok()?;
    let pid = u32::from_str_radix(parts.next()?, 16).ok()?;
    let ctime = u64::from_str_radix(parts.next()?, 16).ok()?;
    if parts.next().is_some() || hwnd_val == 0 || pid == 0 || ctime == 0 {
        return None;
    }
    Some((HWND(hwnd_val as *mut core::ffi::c_void), pid, ctime))
}

fn filetime_to_u64(ft: FILETIME) -> u64 {
    (u64::from(ft.dwHighDateTime) << 32) | u64::from(ft.dwLowDateTime)
}

pub fn query_process_meta(pid: u32) -> (String, u64, bool) {
    if pid == 0 {
        return (String::new(), 0, true);
    }
    unsafe {
        let Ok(proc_handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            // Fail-closed: unreadable process is treated as elevated/protected.
            return (String::new(), 0, true);
        };
        let mut proc_name = String::new();
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        if QueryFullProcessImageNameW(
            proc_handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok()
            && len > 0
        {
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            if let Some(base) = full.rsplit(['\\', '/']).next() {
                proc_name = base.to_string();
            }
        }

        let mut create_time = FILETIME::default();
        let mut exit_time = FILETIME::default();
        let mut kernel_time = FILETIME::default();
        let mut user_time = FILETIME::default();
        let ctime = if GetProcessTimes(
            proc_handle,
            &mut create_time,
            &mut exit_time,
            &mut kernel_time,
            &mut user_time,
        )
        .is_ok()
        {
            filetime_to_u64(create_time)
        } else {
            0
        };

        let mut token = windows::Win32::Foundation::HANDLE::default();
        let is_elevated = if OpenProcessToken(proc_handle, TOKEN_QUERY, &mut token).is_ok() {
            let mut elevation = TOKEN_ELEVATION::default();
            let mut ret_len = 0u32;
            let elevated = if GetTokenInformation(
                token,
                TokenElevation,
                Some((&raw mut elevation).cast()),
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            )
            .is_ok()
            {
                elevation.TokenIsElevated != 0
            } else {
                true
            };
            let _ = CloseHandle(token);
            elevated
        } else {
            true
        };
        let _ = CloseHandle(proc_handle);
        (proc_name, ctime, is_elevated)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum BoundsQuery {
    Rect(Bounds),
    Empty,
    Failed,
}

fn query_window_bounds(hwnd: HWND) -> BoundsQuery {
    unsafe {
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return BoundsQuery::Failed;
        }
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w > 0 && h > 0 {
            BoundsQuery::Rect(Bounds {
                x: rect.left,
                y: rect.top,
                width: w,
                height: h,
            })
        } else {
            BoundsQuery::Empty
        }
    }
}

/// Pure enumeration classifier: separates genuine Win32 query failures (`incomplete`) from
/// normal Windows 0x0 visible helper/IME/CEF windows (`BoundsQuery::Empty`, 0 pixels on screen).
fn classify_enum_bounds(
    is_minimized: bool,
    pid: u32,
    process_create_time: u64,
    query: &BoundsQuery,
) -> (bool, Option<Bounds>) {
    if is_minimized {
        return (false, None);
    }
    match query {
        BoundsQuery::Failed => (true, None),
        BoundsQuery::Empty => (false, None),
        BoundsQuery::Rect(b) => {
            if pid == 0 || process_create_time == 0 {
                (false, Some(b.clone()))
            } else {
                (false, None)
            }
        }
    }
}

fn window_info_for_hwnd_detailed(
    hwnd: HWND,
    fg: HWND,
    require_title: bool,
) -> Option<(WindowInfo, BoundsQuery)> {
    unsafe {
        if !IsWindow(hwnd).as_bool() || !IsWindowVisible(hwnd).as_bool() {
            return None;
        }
        let title_len = GetWindowTextLengthW(hwnd);
        let title = if title_len > 0 {
            let mut buf = vec![0u16; (title_len + 1) as usize];
            let copied = GetWindowTextW(hwnd, &mut buf);
            if copied > 0 {
                String::from_utf16_lossy(&buf[..copied as usize])
                    .trim()
                    .to_string()
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        if require_title && title.is_empty() {
            return None;
        }
        let query = query_window_bounds(hwnd);
        if require_title && !matches!(query, BoundsQuery::Rect(_)) {
            return None;
        }
        let bounds = match &query {
            BoundsQuery::Rect(b) => Some(b.clone()),
            BoundsQuery::Empty | BoundsQuery::Failed => None,
        };
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return None;
        }
        let (process_name, process_create_time, is_elevated) = query_process_meta(pid);
        let app_id = process_name
            .strip_suffix(".exe")
            .or_else(|| process_name.strip_suffix(".EXE"))
            .unwrap_or(&process_name)
            .to_lowercase();
        let info = WindowInfo {
            dpi: GetDpiForWindow(hwnd),
            window_id: format_window_token(hwnd, pid, process_create_time),
            app_id,
            pid,
            title,
            process_name,
            process_create_time,
            bounds,
            is_active: hwnd == fg,
            is_minimized: IsIconic(hwnd).as_bool(),
            is_elevated,
        };
        Some((info, query))
    }
}

pub fn window_info_for_hwnd(hwnd: HWND, fg: HWND, require_title: bool) -> Option<WindowInfo> {
    window_info_for_hwnd_detailed(hwnd, fg, require_title).map(|(info, _)| info)
}

pub struct WindowEnumResult {
    pub windows: Vec<WindowInfo>,
    pub incomplete: bool,
    pub unknown_rects: Vec<Bounds>,
}

struct EnumCtx {
    fg: HWND,
    require_title: bool,
    windows: Vec<WindowInfo>,
    incomplete: bool,
    unknown_rects: Vec<Bounds>,
}

unsafe extern "system" fn enum_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = unsafe { &mut *(lparam.0 as *mut EnumCtx) };
    if let Some((info, query)) = window_info_for_hwnd_detailed(hwnd, ctx.fg, ctx.require_title) {
        if !ctx.require_title {
            let (incomplete, unknown) = classify_enum_bounds(
                info.is_minimized,
                info.pid,
                info.process_create_time,
                &query,
            );
            if incomplete {
                ctx.incomplete = true;
            }
            if let Some(b) = unknown {
                ctx.unknown_rects.push(b);
            }
        }
        ctx.windows.push(info);
    } else if !ctx.require_title {
        // Track visible non-minimized windows whose PID/metadata couldn't be resolved so masking never misses them.
        unsafe {
            if IsWindow(hwnd).as_bool() && IsWindowVisible(hwnd).as_bool() {
                let is_minimized = IsIconic(hwnd).as_bool();
                let query = query_window_bounds(hwnd);
                let (incomplete, unknown) = classify_enum_bounds(is_minimized, 0, 0, &query);
                if incomplete {
                    ctx.incomplete = true;
                }
                if let Some(b) = unknown {
                    ctx.unknown_rects.push(b);
                }
            }
        }
    }
    BOOL(1)
}

pub fn enumerate_windows() -> Vec<WindowInfo> {
    enumerate_windows_checked(true).windows
}

pub fn enumerate_windows_checked(require_title: bool) -> WindowEnumResult {
    unsafe {
        let fg = GetForegroundWindow();
        let mut ctx = EnumCtx {
            fg,
            require_title,
            windows: Vec::new(),
            incomplete: false,
            unknown_rects: Vec::new(),
        };
        if EnumWindows(Some(enum_windows_cb), LPARAM((&raw mut ctx) as isize)).is_err() {
            ctx.incomplete = true;
        }
        WindowEnumResult {
            windows: ctx.windows,
            incomplete: ctx.incomplete,
            unknown_rects: ctx.unknown_rects,
        }
    }
}

pub fn foreground_hwnd() -> Option<HWND> {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() { None } else { Some(fg) }
    }
}

pub fn foreground_window_info() -> Option<WindowInfo> {
    let fg = foreground_hwnd()?;
    window_info_for_hwnd(fg, fg, false)
}

/// Fail-closed HWND/PID/create-time verification. Never degrades when ``create_time == 0``.
pub fn verify_window_identity(hwnd: HWND, expected_pid: u32, expected_create_time: u64) -> bool {
    if expected_pid == 0 || expected_create_time == 0 {
        return false;
    }
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid != expected_pid {
            return false;
        }
        let (_, ctime, _) = query_process_meta(pid);
        ctime != 0 && ctime == expected_create_time
    }
}

/// Occlusion hit-test: returns true if the top-level window at (x, y) does NOT match *target_hwnd*.
pub fn is_point_occluded(target_hwnd: HWND, x: i32, y: i32) -> bool {
    unsafe {
        let hit = WindowFromPoint(POINT { x, y });
        if hit.0.is_null() {
            return true;
        }
        let root = GetAncestor(hit, GA_ROOT);
        let hit_root = if root.0.is_null() { hit } else { root };
        let target_root = {
            let r = GetAncestor(target_hwnd, GA_ROOT);
            if r.0.is_null() { target_hwnd } else { r }
        };
        hit_root != target_root
    }
}

pub fn window_info_at_point(x: i32, y: i32) -> Option<WindowInfo> {
    unsafe {
        let hit = WindowFromPoint(POINT { x, y });
        if hit.0.is_null() {
            return None;
        }
        let root = GetAncestor(hit, GA_ROOT);
        let effective = if root.0.is_null() { hit } else { root };
        let fg = GetForegroundWindow();
        window_info_for_hwnd(effective, fg, false)
    }
}

/// Only client content and standard in-window scrollbars may start a drag.
fn is_allowed_drag_start_hit(hit: isize) -> bool {
    hit == HTCLIENT as isize || hit == HTHSCROLL as isize || hit == HTVSCROLL as isize
}

const CHROME_HITTEST_TIMEOUT_MS: u32 = 200;

pub(super) fn evaluate_chrome_drag_hit(hit: Option<isize>) -> Result<(), HelperError> {
    match hit {
        None => Err(HelperError::new(
            "blocked",
            "Cannot verify drag start region (window chrome hit-test failed or timed out; fail-closed).",
        )),
        Some(code) if is_allowed_drag_start_hit(code) => Ok(()),
        Some(_) => Err(HelperError::new(
            "blocked",
            "Drag supports in-window content only (client area or scrollbars); window chrome, buttons, and non-client regions are not supported. Use computer_app for window state.",
        )),
    }
}

/// Allow drags only when Win32 `WM_NCHITTEST` explicitly confirms client content (`HTCLIENT`)
/// or standard in-window scrollbars (`HTHSCROLL`/`HTVSCROLL`), failing closed on coordinate
/// overflow, unresponsive hit-test, or any non-client/chrome/button hit.
/// Scope boundary: covers standard Win32 non-client hit-testing on the target top-level window;
/// client-drawn custom title bars and post-press races remain guarded by mid-drag frame geometry checks.
pub fn reject_window_chrome_drag(hwnd: HWND, x: i32, y: i32) -> Result<(), HelperError> {
    let (Ok(xi), Ok(yi)) = (i16::try_from(x), i16::try_from(y)) else {
        return evaluate_chrome_drag_hit(None);
    };
    let lparam = ((yi as u16 as usize) << 16) | (xi as u16 as usize);
    let mut hit: usize = 0;
    let ok = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_NCHITTEST,
            WPARAM(0),
            LPARAM(lparam as isize),
            SMTO_ABORTIFHUNG | SMTO_NORMAL,
            CHROME_HITTEST_TIMEOUT_MS,
            Some(&mut hit),
        )
    };
    evaluate_chrome_drag_hit((ok.0 != 0).then_some(hit as isize))
}

/// Verify that the current foreground window belongs to the same root top-level window as *hwnd*.
pub fn foreground_root_matches(hwnd: HWND) -> bool {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return false;
        }
        if fg == hwnd {
            return true;
        }
        let fg_root = GetAncestor(fg, GA_ROOT);
        let target_root = GetAncestor(hwnd, GA_ROOT);
        let eff_fg = if fg_root.0.is_null() { fg } else { fg_root };
        let eff_target = if target_root.0.is_null() {
            hwnd
        } else {
            target_root
        };
        eff_fg == eff_target
    }
}

pub(super) fn get_last_input_tick() -> Option<u32> {
    unsafe {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        GetLastInputInfo(&mut info).as_bool().then_some(info.dwTime)
    }
}

pub(super) const FOCUS_REQUIRED: &str = "Foreground focus unconfirmed. Stop. Do not retry or use shell input. Ask the user to bring the target forward, then observe it again.";

/// A request can succeed before the owning thread processes it. Poll only the
/// verified state. Never repeat a request if the foreground remains elsewhere.
fn request_once(
    mut confirmed: impl FnMut() -> Result<bool, HelperError>,
    request: impl FnOnce(),
    mut pause: impl FnMut() -> bool,
) -> Result<(), HelperError> {
    if confirmed()? {
        return Ok(());
    }
    request();
    while !confirmed()? {
        if !pause() {
            return Err(HelperError::new("occluded", FOCUS_REQUIRED));
        }
    }
    Ok(())
}

fn focus_sample(confirmed: bool, expired: bool) -> Result<bool, HelperError> {
    if !confirmed && expired {
        return Err(HelperError::new("occluded", FOCUS_REQUIRED));
    }
    Ok(confirmed)
}

fn classify_focus_verify(valid: bool, check: Result<(), HelperError>) -> Result<(), HelperError> {
    match (valid, check) {
        (_, Err(err)) if err.code == "human_takeover" => Err(err),
        (false, Err(err)) => Err(HelperError::new(
            "stale_ref",
            format!(
                "Focus target changed. Observe the window again. {}",
                err.message
            ),
        )),
        (false, Ok(())) => Err(HelperError::new(
            "stale_ref",
            "Focus target changed. Observe the window again.",
        )),
        (true, check) => check,
    }
}

pub fn focus_hwnd_strict(
    hwnd: HWND,
    pid: u32,
    created: u64,
    gate: super::Dispatch<'_>,
) -> Result<(), HelperError> {
    let deadline = Instant::now() + Duration::from_millis(250);
    let initial_foreground = foreground_hwnd();
    let pause = || {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        thread::sleep(remaining.min(Duration::from_millis(15)));
        true
    };
    let verify = || {
        let valid = verify_window_identity(hwnd, pid, created)
            && unsafe { IsWindowVisible(hwnd) }.as_bool();
        let active = foreground_hwnd();
        classify_focus_verify(valid, gate.check())?;
        if !unsafe { IsWindowEnabled(hwnd) }.as_bool()
            || (active.is_some() && active != initial_foreground && active != Some(hwnd))
        {
            return Err(HelperError::new("occluded", FOCUS_REQUIRED));
        }
        Ok(active == Some(hwnd))
    };

    // The restore may already activate the window. Both phases share one budget.
    if unsafe { IsIconic(hwnd) }.as_bool() {
        request_once(
            || {
                verify()?;
                let restored = !unsafe { IsIconic(hwnd) }.as_bool();
                gate.check()?;
                focus_sample(restored, Instant::now() >= deadline)
            },
            || unsafe {
                let _ = ShowWindowAsync(hwnd, SW_RESTORE);
            },
            pause,
        )?;
    }
    request_once(
        || {
            let active = verify()?;
            if unsafe { IsIconic(hwnd) }.as_bool() {
                return Err(HelperError::new("occluded", FOCUS_REQUIRED));
            }
            gate.check()?;
            focus_sample(active, Instant::now() >= deadline)
        },
        || unsafe {
            let _ = SetForegroundWindow(hwnd);
        },
        pause,
    )
}

fn show_window_and_confirm(
    action: &str,
    request: impl FnOnce() -> bool,
    mut check_ready: impl FnMut() -> Result<bool, HelperError>,
    mut sleep_step: impl FnMut(Duration) -> bool,
    mut now: impl FnMut() -> Instant,
    timeout: Duration,
) -> Result<(), HelperError> {
    if !request() {
        return Err(HelperError::new(
            "unavailable",
            format!("Failed to initiate window {action} request."),
        ));
    }
    let deadline = now() + timeout;
    loop {
        if check_ready()? {
            return Ok(());
        }
        let remaining = deadline.saturating_duration_since(now());
        if remaining.is_zero() {
            return Err(HelperError::new(
                "unavailable",
                format!("Window {action} did not take effect within timeout."),
            ));
        }
        if sleep_step(remaining.min(Duration::from_millis(15))) {
            return Err(HelperError::new(
                "unavailable",
                "Window action cancelled in flight.",
            ));
        }
    }
}

fn window_action_settled(action: &str, was_iconic: bool, iconic: bool, zoomed: bool) -> bool {
    match action {
        "minimize" => iconic,
        "maximize" => zoomed,
        "restore" => {
            if was_iconic {
                !iconic
            } else {
                !iconic && !zoomed
            }
        }
        _ => false,
    }
}

pub fn manage_hwnd(
    hwnd: HWND,
    pid: u32,
    created: u64,
    action: &str,
    gate: super::Dispatch<'_>,
) -> Result<(), HelperError> {
    if !verify_window_identity(hwnd, pid, created) {
        return Err(HelperError::new(
            "not_found",
            "Target window no longer exists.",
        ));
    }
    gate.check()?;
    match action {
        "minimize" | "maximize" | "restore" => {
            let was_iconic = unsafe { IsIconic(hwnd).as_bool() };
            let cmd = match action {
                "minimize" => SW_MINIMIZE,
                "maximize" => SW_MAXIMIZE,
                _ => SW_RESTORE,
            };
            gate.check()?;
            show_window_and_confirm(
                action,
                || unsafe { ShowWindowAsync(hwnd, cmd).as_bool() },
                || {
                    gate.check()?;
                    if !verify_window_identity(hwnd, pid, created) {
                        return Err(HelperError::new(
                            "not_found",
                            "Target window no longer exists.",
                        ));
                    }
                    let iconic = unsafe { IsIconic(hwnd).as_bool() };
                    let zoomed = unsafe { IsZoomed(hwnd).as_bool() };
                    Ok(window_action_settled(action, was_iconic, iconic, zoomed))
                },
                |step| {
                    super::polling::sleep_cancellable(
                        step.as_millis().clamp(1, 15) as u64,
                        gate.cancel,
                    )
                },
                Instant::now,
                Duration::from_millis(500),
            )
        }
        "close" => unsafe {
            PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0))
                .map_err(|e| HelperError::new("unavailable", format!("WM_CLOSE failed: {e}")))?;
            Ok(())
        },
        other => Err(HelperError::new(
            "bad_request",
            format!("Unsupported window action {other:?}."),
        )),
    }
}

fn is_local_disk_absolute_path(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    path.is_absolute()
        && matches!(
            path.components().next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        )
}

fn has_exe_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
}

fn validate_canonical_windows_exe(resolved: &Path) -> Result<PathBuf, HelperError> {
    if !is_local_disk_absolute_path(resolved) {
        return Err(HelperError::new(
            "blocked",
            format!("Resolved executable path {resolved:?} is not on a local disk."),
        ));
    }
    if !has_exe_extension(resolved) {
        return Err(HelperError::new(
            "blocked",
            format!("Resolved executable target {resolved:?} must have a .exe extension."),
        ));
    }
    if let Some(stripped) = resolved.to_str().and_then(|s| s.strip_prefix(r"\\?\"))
        && stripped.len() < 260
        && !stripped.contains('/')
        && !stripped.split('\\').any(|seg| seg.ends_with([' ', '.']))
    {
        return Ok(PathBuf::from(stripped));
    }
    Ok(resolved.to_path_buf())
}

const ERROR_CANT_ACCESS_FILE: i32 = 1920;
const IO_REPARSE_TAG_APPEXECLINK: u32 = 0x8000_001B;

fn is_app_exec_link(path: &Path) -> bool {
    let mut wide: Vec<u16> = Vec::new();
    for unit in path.as_os_str().encode_wide() {
        if unit == 0 || unit == u16::from(b'*') || unit == u16::from(b'?') {
            return false;
        }
        wide.push(unit);
    }
    if wide.is_empty() {
        return false;
    }
    wide.push(0);
    unsafe {
        let mut data = WIN32_FIND_DATAW::default();
        let Ok(handle) = FindFirstFileW(PCWSTR(wide.as_ptr()), &mut data) else {
            return false;
        };
        let _ = FindClose(handle);
        (data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
            && (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0) == 0
            && data.dwReserved0 == IO_REPARSE_TAG_APPEXECLINK
    }
}

fn finalize_trusted_exe(candidate: PathBuf) -> Result<PathBuf, HelperError> {
    if !is_local_disk_absolute_path(&candidate) {
        return Err(HelperError::new(
            "blocked",
            format!(
                "Executable path {candidate:?} is disallowed; use a bare trusted name or local disk absolute .exe path."
            ),
        ));
    }
    if !candidate.is_file() {
        return Err(HelperError::new(
            "not_found",
            format!("Executable not found at {candidate:?}."),
        ));
    }
    let resolved = match std::fs::canonicalize(&candidate) {
        Ok(path) => {
            if !path.is_file() {
                return Err(HelperError::new(
                    "blocked",
                    format!("Resolved executable target {path:?} is not a regular file."),
                ));
            }
            path
        }
        Err(e)
            if e.raw_os_error() == Some(ERROR_CANT_ACCESS_FILE) && is_app_exec_link(&candidate) =>
        {
            let Some(parent) = candidate.parent() else {
                return Err(HelperError::new(
                    "blocked",
                    format!("App execution alias {candidate:?} has no parent directory."),
                ));
            };
            let Some(file_name) = candidate.file_name().filter(|n| !n.is_empty()) else {
                return Err(HelperError::new(
                    "blocked",
                    format!("App execution alias {candidate:?} has no file name."),
                ));
            };
            let canonical_parent = std::fs::canonicalize(parent).map_err(|pe| {
                HelperError::new(
                    "blocked",
                    format!("Cannot resolve canonical parent directory for {candidate:?}: {pe}"),
                )
            })?;
            if !is_local_disk_absolute_path(&canonical_parent) {
                return Err(HelperError::new(
                    "blocked",
                    format!(
                        "App execution alias parent {canonical_parent:?} is not on a local disk."
                    ),
                ));
            }
            canonical_parent.join(file_name)
        }
        Err(e) => {
            return Err(HelperError::new(
                if e.kind() == std::io::ErrorKind::NotFound {
                    "not_found"
                } else {
                    "blocked"
                },
                format!("Cannot resolve canonical executable path for {candidate:?}: {e}"),
            ));
        }
    };
    validate_canonical_windows_exe(&resolved)
}

fn resolve_exe_in_dirs(
    exe_name: &str,
    search_dirs: &[PathBuf],
    mut finalize: impl FnMut(PathBuf) -> Result<PathBuf, HelperError>,
) -> Result<PathBuf, HelperError> {
    let mut first_err: Option<HelperError> = None;
    for dir in search_dirs {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            match finalize(candidate) {
                Ok(resolved) => return Ok(resolved),
                Err(err) => {
                    first_err.get_or_insert(err);
                }
            }
        }
    }
    Err(first_err.unwrap_or_else(|| {
        HelperError::new(
            "not_found",
            format!("Trusted executable {exe_name:?} not found on absolute PATH or SystemRoot."),
        )
    }))
}

/// Resolve an application name or path to a trusted absolute ``.exe`` without CWD or script-extension hijacking.
pub fn resolve_trusted_windows_exe(target: &str) -> Result<PathBuf, HelperError> {
    let clean = target.trim().trim_matches('"').trim_matches('\'');
    if clean.is_empty() {
        return Err(HelperError::new(
            "bad_request",
            "app_id or app_name is required to open an application.",
        ));
    }
    let path = Path::new(clean);
    if let Some(ext) = path.extension().and_then(|e| e.to_str())
        && !ext.eq_ignore_ascii_case("exe")
    {
        return Err(HelperError::new(
            "blocked",
            format!("Refusing non-.exe executable target {clean:?} (extension .{ext} disallowed)."),
        ));
    }

    if clean.contains('\\') || clean.contains('/') || clean.contains(':') {
        let candidate = if path.extension().is_some() {
            path.to_path_buf()
        } else {
            PathBuf::from(format!("{clean}.exe"))
        };
        return finalize_trusted_exe(candidate);
    }

    let exe_name = if clean.to_ascii_lowercase().ends_with(".exe") {
        clean.to_string()
    } else {
        format!("{clean}.exe")
    };
    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(path_env) = std::env::var("PATH") {
        for raw_entry in path_env.split(';') {
            let trimmed = raw_entry.trim().trim_matches('"');
            if trimmed.is_empty() {
                continue;
            }
            let p = PathBuf::from(trimmed);
            if is_local_disk_absolute_path(&p) {
                search_dirs.push(p);
            }
        }
    }
    if let Ok(sys_root) = std::env::var("SystemRoot") {
        let root = PathBuf::from(sys_root);
        if is_local_disk_absolute_path(&root) {
            search_dirs.push(root.join("System32"));
            search_dirs.push(root);
        }
    }
    resolve_exe_in_dirs(&exe_name, &search_dirs, finalize_trusted_exe)
}

const SENSITIVE_ENV_FRAGMENTS: &[&str] = &[
    "KEY",
    "PASSWORD",
    "PASSWD",
    "SECRET",
    "TOKEN",
    "CREDENTIAL",
    "AUTH",
    "COOKIE",
    "PRIVATE",
    "BEARER",
];

const HOST_CHAIN_BOUNDARY_EXES: &[&str] = &[
    "explorer.exe",
    "services.exe",
    "svchost.exe",
    "wininit.exe",
    "csrss.exe",
    "smss.exe",
    "winlogon.exe",
    "userinit.exe",
    "system",
];

/// Pure ancestor-PID collector: walks up parent links from *start_pid* (excluding OS shell/service boundaries)
/// so the helper refuses to control the terminal/IDE window hosting the agent itself (anti-self-approval).
pub fn collect_host_ancestor_pids(
    start_pid: u32,
    table: &HashMap<u32, (u32, String)>,
) -> HashSet<u32> {
    let mut ancestors = HashSet::new();
    let mut seen = HashSet::new();
    seen.insert(start_pid);
    let mut cur = start_pid;
    for _ in 0..64 {
        let Some(&(ppid, _)) = table.get(&cur) else {
            break;
        };
        if ppid == 0 || ppid == 4 || !seen.insert(ppid) {
            break;
        }
        let exe_lower = table
            .get(&ppid)
            .map(|(_, name)| name.to_ascii_lowercase())
            .unwrap_or_default();
        if HOST_CHAIN_BOUNDARY_EXES.contains(&exe_lower.as_str()) {
            break;
        }
        ancestors.insert(ppid);
        cur = ppid;
    }
    ancestors
}

/// Snapshot the live Windows process table once at startup and return ancestor PIDs hosting this agent.
pub fn detect_host_ancestor_pids() -> HashSet<u32> {
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return HashSet::new();
        };
        let mut table: HashMap<u32, (u32, String)> = HashMap::new();
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let nul_pos = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let exe = String::from_utf16_lossy(&entry.szExeFile[..nul_pos]);
                table.insert(entry.th32ProcessID, (entry.th32ParentProcessID, exe));
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
        collect_host_ancestor_pids(GetCurrentProcessId(), &table)
    }
}

/// Strip host secrets and internal ``CHRYS_*`` / ``ICODE_CUA_*`` variables before launching external GUI apps.
pub fn scrubbed_child_env_pairs(
    vars: impl Iterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    vars.filter(|(k, _)| {
        let upper = k.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("CHRYS_") || upper.starts_with("ICODE_CUA_") {
            return false;
        }
        !SENSITIVE_ENV_FRAGMENTS
            .iter()
            .any(|frag| upper.contains(frag))
    })
    .collect()
}

/// Spawn a detached GUI app strictly outside the helper's KILL_ON_JOB_CLOSE JobObject with scrubbed env.
/// Never falls back into the kill-on-close Job and never relies on CreateProcess CWD search.
pub fn launch_app(
    resolved_exe: &Path,
    gate: super::Dispatch<'_>,
) -> Result<std::process::Child, HelperError> {
    if !resolved_exe.is_absolute() || !resolved_exe.is_file() {
        return Err(HelperError::new(
            "bad_request",
            format!("launch_app requires an existing absolute .exe path, got {resolved_exe:?}."),
        ));
    }
    let clean_env = scrubbed_child_env_pairs(std::env::vars_os());
    let mut command = Command::new(resolved_exe);
    command
        .env_clear()
        .envs(clean_env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP);
    gate.check()?;
    command.spawn().map_err(|e| {
        HelperError::new(
            "unavailable",
            format!(
                "Failed to launch detached application {resolved_exe:?} outside helper Job: {e}"
            ),
        )
    })
}

// Writes need a non-null owner through CloseClipboard. Reads do not.
struct ClipboardOwner(HWND);

impl ClipboardOwner {
    fn new() -> Result<Self, HelperError> {
        use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, HWND_MESSAGE};
        use windows::core::w;
        let hwnd = unsafe {
            CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                w!(""),
                Default::default(),
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                None,
                None,
            )
        }
        .map_err(|e| {
            HelperError::new("unavailable", format!("Cannot create clipboard owner: {e}"))
        })?;
        Ok(Self(hwnd))
    }
}

impl Drop for ClipboardOwner {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::UI::WindowsAndMessaging::DestroyWindow(self.0);
        }
    }
}

struct ClipboardGuard;
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

struct GlobalAllocGuard(Option<HGLOBAL>);
impl GlobalAllocGuard {
    fn disarm(&mut self) {
        self.0 = None;
    }
}
impl Drop for GlobalAllocGuard {
    fn drop(&mut self) {
        if let Some(hmem) = self.0.take() {
            unsafe {
                let _ = GlobalFree(hmem);
            }
        }
    }
}

pub fn read_clipboard_text() -> Result<(String, bool), HelperError> {
    unsafe {
        OpenClipboard(None).map_err(|e| {
            HelperError::new("unavailable", format!("Failed to open clipboard: {e}"))
        })?;
        let _guard = ClipboardGuard;
        let Ok(handle) = GetClipboardData(CF_UNICODETEXT) else {
            return Ok((String::new(), false));
        };
        read_unicode(HGLOBAL(handle.0))
    }
}

const MAX_CLIPBOARD_UTF16_UNITS: usize = 65536;

fn decode_clipboard_utf16(units: &[u16], max_units: usize) -> (String, bool) {
    let cap = max_units.min(units.len());
    let mut len = 0usize;
    while len < cap && units[len] != 0 {
        len += 1;
    }
    let truncated = len == max_units && units.get(len).is_some_and(|&u| u != 0);
    if truncated
        && len > 0
        && (0xD800..=0xDBFF).contains(&units[len - 1])
        && units
            .get(len)
            .is_some_and(|&u| (0xDC00..=0xDFFF).contains(&u))
    {
        len -= 1;
    }
    (String::from_utf16_lossy(&units[..len]), truncated)
}

fn read_unicode(hglobal: HGLOBAL) -> Result<(String, bool), HelperError> {
    unsafe {
        let max_units = GlobalSize(hglobal) / std::mem::size_of::<u16>();
        if max_units == 0 {
            return Ok((String::new(), false));
        }
        let ptr = GlobalLock(hglobal).cast::<u16>();
        if ptr.is_null() {
            return Err(HelperError::new(
                "unavailable",
                "GlobalLock failed while reading clipboard.",
            ));
        }
        // Peek one code unit past the cap to distinguish an exact-limit NUL-terminated buffer
        // from true truncation and avoid splitting a trailing UTF-16 surrogate pair.
        let view_len = (MAX_CLIPBOARD_UTF16_UNITS + 1).min(max_units);
        let slice = std::slice::from_raw_parts(ptr, view_len);
        let result = decode_clipboard_utf16(slice, MAX_CLIPBOARD_UTF16_UNITS);
        let _ = GlobalUnlock(hglobal);
        Ok(result)
    }
}

// Cancellation is safe until EmptyClipboard. Once emptied, finish the transfer.
fn replace_clipboard(
    gate: super::Dispatch<'_>,
    empty: impl FnOnce() -> Result<(), HelperError>,
    publish: impl FnOnce() -> Result<(), HelperError>,
) -> Result<(), HelperError> {
    gate.commit(|| {
        empty()?;
        publish()
    })
}

#[test]
fn clipboard_commit_is_indivisible_after_empty() {
    let cancel = AtomicBool::new(true);
    assert!(
        replace_clipboard(
            super::Dispatch::quiet(&cancel),
            || panic!("cleared after cancel"),
            || panic!("wrote after cancel")
        )
        .is_err()
    );
    cancel.store(false, std::sync::atomic::Ordering::SeqCst);
    let mut written = false;
    replace_clipboard(
        super::Dispatch::quiet(&cancel),
        || {
            cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        },
        || {
            written = true;
            Ok(())
        },
    )
    .unwrap();
    assert!(written);
}

pub fn write_clipboard_text(text: &str, gate: super::Dispatch<'_>) -> Result<(), HelperError> {
    publish_unicode(text, |owner, hmem| unsafe {
        OpenClipboard(owner).map_err(|e| {
            HelperError::new("unavailable", format!("Failed to open clipboard: {e}"))
        })?;
        let _guard = ClipboardGuard;
        replace_clipboard(
            gate,
            || {
                EmptyClipboard().map_err(|e| {
                    HelperError::new("unavailable", format!("Failed to empty clipboard: {e}"))
                })
            },
            || {
                SetClipboardData(CF_UNICODETEXT, windows::Win32::Foundation::HANDLE(hmem.0))
                    .map(|_| ())
                    .map_err(|e| {
                        HelperError::new("unavailable", format!("SetClipboardData failed: {e}"))
                    })
            },
        )
    })
}

// The receiver takes ownership of the movable block only on success.
// The window must survive through the receiver's CloseClipboard.
fn publish_unicode(
    text: &str,
    publish: impl FnOnce(HWND, HGLOBAL) -> Result<(), HelperError>,
) -> Result<(), HelperError> {
    if text.contains('\0') {
        return Err(HelperError::new(
            "bad_request",
            "Clipboard text cannot contain NUL.",
        ));
    }
    let wide: Vec<u16> = OsStr::new(text)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let byte_len = wide.len() * std::mem::size_of::<u16>();
    unsafe {
        // Allocate and populate memory BEFORE emptying the clipboard so allocation errors never clobber user data.
        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len)
            .map_err(|e| HelperError::new("unavailable", format!("GlobalAlloc failed: {e}")))?;
        let mut mem_guard = GlobalAllocGuard(Some(hmem));
        let dst = GlobalLock(hmem).cast::<u16>();
        if dst.is_null() {
            return Err(HelperError::new(
                "unavailable",
                "GlobalLock failed for clipboard.",
            ));
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        let _ = GlobalUnlock(hmem);

        let owner = ClipboardOwner::new()?;
        publish(owner.0, hmem)?;
        mem_guard.disarm();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_app_operations_stop_before_the_system_call() {
        use windows::Win32::UI::WindowsAndMessaging::{MSG, PM_REMOVE, PeekMessageW};
        let cancel = AtomicBool::new(true);
        let owner = ClipboardOwner::new().unwrap();
        let pid = unsafe { GetCurrentProcessId() };
        let (_, created, _) = query_process_meta(pid);
        assert_eq!(
            manage_hwnd(
                owner.0,
                pid,
                created,
                "close",
                super::super::Dispatch::quiet(&cancel)
            )
            .unwrap_err()
            .code,
            "unavailable"
        );
        assert!(
            !unsafe { PeekMessageW(&mut MSG::default(), owner.0, WM_CLOSE, WM_CLOSE, PM_REMOVE) }
                .as_bool()
        );
        // An existing non-executable keeps this probe safe even if the guard regresses.
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert!(
            launch_app(&path, super::super::Dispatch::quiet(&cancel))
                .unwrap_err()
                .message
                .contains("cancelled")
        );
    }

    #[test]
    fn unicode_replacement_transfers_real_memory_with_a_live_owner() {
        assert_eq!(
            publish_unicode("A\0B", |_, _| panic!("invalid text reached clipboard"))
                .unwrap_err()
                .code,
            "bad_request"
        );
        let mut clipboard = GlobalAllocGuard(None);
        for text in ["existing", "中文 — 🧭"] {
            let mut hwnd = HWND::default();
            publish_unicode(text, |owner, block| {
                let mut pid = 0;
                unsafe {
                    GetWindowThreadProcessId(owner, Some(&mut pid));
                }
                assert_eq!(pid, std::process::id());
                hwnd = owner;
                clipboard = GlobalAllocGuard(Some(block));
                Ok(())
            })
            .unwrap();
            assert!(!unsafe { IsWindow(hwnd) }.as_bool());
            assert_eq!(
                read_unicode(clipboard.0.unwrap()).unwrap(),
                (text.to_owned(), false)
            );
        }
        assert!(
            publish_unicode("rejected", |_, _| Err(HelperError::new(
                "unavailable",
                "busy"
            )))
            .is_err()
        );
        assert_eq!(read_unicode(clipboard.0.unwrap()).unwrap().0, "中文 — 🧭");
    }

    #[test]
    #[ignore = "requires permission to create an isolated Windows window station"]
    fn clipboard_roundtrip_on_private_station() {
        use windows::Win32::System::StationsAndDesktops::{
            CreateDesktopW, CreateWindowStationW, SetProcessWindowStation, SetThreadDesktop,
        };
        use windows::core::{HSTRING, PCWSTR, w};

        // A window station owns its own clipboard. Only the isolated child may write.
        const CHILD: &str = "ICODE_TEST_PRIVATE_STATION";
        if std::env::var_os(CHILD).is_none() {
            let result = Command::new(std::env::current_exe().unwrap())
                .arg("clipboard_roundtrip_on_private_station")
                .arg("--ignored")
                .arg("--nocapture")
                .env(CHILD, "1")
                .stdin(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(result.success());
            return;
        }
        unsafe {
            let name = HSTRING::from(format!("icode-test-{}", std::process::id()));
            const MAXIMUM_ALLOWED: u32 = 0x0200_0000;
            use windows::Win32::UI::WindowsAndMessaging::CWF_CREATE_ONLY;
            let station = CreateWindowStationW(&name, CWF_CREATE_ONLY, MAXIMUM_ALLOWED, None)
                .or_else(|_| {
                    CreateWindowStationW(PCWSTR::null(), CWF_CREATE_ONLY, MAXIMUM_ALLOWED, None)
                })
                .unwrap();
            SetProcessWindowStation(station).unwrap();
            let desktop = CreateDesktopW(
                w!("test"),
                PCWSTR::null(),
                None,
                Default::default(),
                MAXIMUM_ALLOWED,
                None,
            )
            .unwrap();
            SetThreadDesktop(desktop).unwrap();
        }
        for value in ["existing", "中文 — 🧭"] {
            write_clipboard_text(
                value,
                super::super::Dispatch::quiet(&AtomicBool::new(false)),
            )
            .unwrap();
            assert_eq!(read_clipboard_text().unwrap(), (value.to_string(), false));
        }
    }

    #[test]
    fn final_sample_can_confirm_but_never_start_a_late_request() {
        use std::cell::Cell;
        for activation in [245, 251] {
            let now = Cell::new(0);
            let mut requests = 0;
            let result = request_once(
                || focus_sample(now.get() >= activation, now.get() >= 250),
                || requests += 1,
                || {
                    now.set((now.get() + 15).min(250));
                    true
                },
            );
            assert_eq!(requests, 1);
            assert_eq!(now.get(), 250);
            if activation == 245 {
                result.unwrap()
            } else {
                assert_eq!(result.unwrap_err().code, "occluded");
            }
        }
        request_once(
            || focus_sample(false, true),
            || panic!("past deadline"),
            || false,
        )
        .unwrap_err();
    }

    #[test]
    fn focus_only_requests_missing_changes_and_accepts_delayed_confirmation() {
        request_once(
            || Ok(true),
            || panic!("already focused"),
            || panic!("no wait"),
        )
        .unwrap();
        let mut samples = [false, false, true].into_iter();
        let mut requests = 0;
        let mut pauses = 0;
        request_once(
            || Ok(samples.next().unwrap()),
            || requests += 1,
            || {
                pauses += 1;
                true
            },
        )
        .unwrap();
        assert_eq!((requests, pauses), (1, 1));
    }

    #[test]
    fn focus_does_not_retry_on_timeout_or_suppress_takeover_and_stale_target() {
        let mut requests = 0;
        let denied = request_once(|| Ok(false), || requests += 1, || false).unwrap_err();
        assert_eq!(denied.code, "occluded");
        assert_eq!(denied.message, FOCUS_REQUIRED);
        assert_eq!(requests, 1);
        for code in ["human_takeover", "stale_ref"] {
            let before = request_once(
                || Err(HelperError::new(code, "stop")),
                || panic!("do not request focus after a failed check"),
                || panic!("no wait"),
            )
            .unwrap_err();
            assert_eq!(before.code, code);
            let mut samples = [Ok(false), Err(HelperError::new(code, "stop"))].into_iter();
            let err = request_once(
                || samples.next().unwrap(),
                || (),
                || panic!("a failed check must stop immediately"),
            )
            .unwrap_err();
            assert_eq!(err.code, code);
        }
    }

    #[test]
    fn focus_verify_keeps_stale_ref_with_sampling_note_while_takeover_still_wins() {
        let sample_err = HelperError::new(
            "unavailable",
            "Cannot verify desktop user input baseline or live input state (fail-closed).",
        );
        let stale_with_sample = classify_focus_verify(false, Err(sample_err.clone())).unwrap_err();
        assert_eq!(stale_with_sample.code, "stale_ref");
        assert!(stale_with_sample.message.contains("Focus target changed."));
        assert!(stale_with_sample.message.contains(&sample_err.message));

        let takeover = classify_focus_verify(
            false,
            Err(HelperError::new("human_takeover", "User input detected.")),
        )
        .unwrap_err();
        assert_eq!(takeover.code, "human_takeover");

        let valid_unavail = classify_focus_verify(true, Err(sample_err)).unwrap_err();
        assert_eq!(valid_unavail.code, "unavailable");

        let plain_stale = classify_focus_verify(false, Ok(())).unwrap_err();
        assert_eq!(plain_stale.code, "stale_ref");
        assert!(classify_focus_verify(true, Ok(())).is_ok());
    }

    #[test]
    fn window_token_roundtrip_and_rejects_bare_or_zero_identity() {
        let hwnd = HWND(0x140d42usize as *mut core::ffi::c_void);
        let tok = format_window_token(hwnd, 4242, 0x01dc_abcd_1234_5678);
        assert_eq!(tok, "w:140d42:1092:1dcabcd12345678");
        let parsed = parse_window_token(&tok).expect("valid token must parse");
        assert_eq!(parsed.0, hwnd);
        assert_eq!(parsed.1, 4242);
        assert_eq!(parsed.2, 0x01dc_abcd_1234_5678);

        // Uppercase hex and prefix also parse cleanly.
        let upper = parse_window_token(&tok.to_ascii_uppercase()).expect("uppercase token parses");
        assert_eq!(upper, parsed);

        // Bare HWND and zero PID/create_time MUST fail closed.
        assert!(parse_window_token("w:140d42").is_none());
        assert!(parse_window_token("w:140d42:0:1234").is_none());
        assert!(parse_window_token("w:140d42:1234:0").is_none());
        assert!(parse_window_token("w:0:1234:5678").is_none());
    }

    #[test]
    fn resolve_trusted_windows_exe_rejects_scripts_and_relative_paths() {
        assert!(resolve_trusted_windows_exe("").is_err());
        assert!(resolve_trusted_windows_exe("evil.bat").is_err());
        assert!(resolve_trusted_windows_exe("evil.cmd").is_err());
        assert!(resolve_trusted_windows_exe("script.ps1").is_err());
        assert!(resolve_trusted_windows_exe(r".\notepad.exe").is_err());
        assert!(resolve_trusted_windows_exe(r"sub\notepad.exe").is_err());
        for bad_path in [
            r"\\server\share\notepad.exe",
            "//server/share/notepad.exe",
            r"\\?\UNC\server\share\notepad.exe",
            r"\\.\C:\Windows\System32\notepad.exe",
            r"\\.\pipe\notepad.exe",
            r"\\?\Volume{00000000-0000-0000-0000-000000000000}\notepad.exe",
            r"C:notepad.exe",
            r"\Windows\System32\notepad.exe",
        ] {
            let err = resolve_trusted_windows_exe(bad_path)
                .expect_err(&format!("must reject non-local path {bad_path:?}"));
            assert_eq!(err.code, "blocked", "path={bad_path:?}");
        }
        let resolved =
            resolve_trusted_windows_exe("notepad").expect("System32 notepad must resolve");
        assert!(resolved.is_absolute());
        assert!(has_exe_extension(&resolved));
        assert!(
            !resolved.to_string_lossy().starts_with(r"\\?\"),
            "normal-length canonical disk path should strip verbatim prefix"
        );
        // Dot-dot traversal resolves to the canonical local .exe path.
        if let Some(parent) = resolved.parent() {
            let uncanonical = parent.join("..").join("System32").join("notepad.exe");
            if uncanonical.is_file() {
                let canon = resolve_trusted_windows_exe(&uncanonical.to_string_lossy())
                    .expect("dot-dot local path should canonicalize cleanly");
                assert_eq!(canon, resolved);
            }
        }
    }

    #[test]
    fn canonical_exe_validation_rejects_unc_and_non_exe_targets() {
        for blocked in [
            r"\\?\UNC\server\share\notepad.exe",
            r"\\server\share\notepad.exe",
            r"\\.\pipe\notepad.exe",
            r"\\?\Volume{00000000-0000-0000-0000-000000000000}\notepad.exe",
            r"\\?\C:\Windows\System32\payload.bat",
            r"\\?\C:\Windows\System32\payload.cmd",
            r"\\?\C:\Windows\System32\payload",
        ] {
            let err = validate_canonical_windows_exe(Path::new(blocked))
                .expect_err(&format!("must reject canonical target {blocked:?}"));
            assert_eq!(err.code, "blocked", "target={blocked:?}");
        }

        let normal =
            validate_canonical_windows_exe(Path::new(r"\\?\C:\Windows\System32\notepad.exe"))
                .expect("normal verbatim local disk .exe must pass");
        assert_eq!(normal, PathBuf::from(r"C:\Windows\System32\notepad.exe"));

        let long_dir = "a".repeat(265);
        let long_verbatim = format!(r"\\?\C:\{long_dir}\app.exe");
        let kept = validate_canonical_windows_exe(Path::new(&long_verbatim))
            .expect("long verbatim local disk .exe must pass");
        assert_eq!(kept, PathBuf::from(&long_verbatim));

        // When the OS grants symlink creation (Developer Mode / admin), verify end-to-end
        // symlink canonicalization rejects non-.exe targets and exposes real blocked targets.
        let probe_dir =
            std::env::temp_dir().join(format!("icode-cua-symlink-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&probe_dir);
        std::fs::create_dir_all(&probe_dir).expect("create probe dir");
        let bat_target = probe_dir.join("payload.bat");
        std::fs::write(&bat_target, "@echo off\r\n").expect("write probe bat");
        let link_to_bat = probe_dir.join("benign.exe");
        if std::os::windows::fs::symlink_file(&bat_target, &link_to_bat).is_ok() {
            let err = resolve_trusted_windows_exe(&link_to_bat.to_string_lossy())
                .expect_err(".exe symlink to .bat must be blocked");
            assert_eq!(err.code, "blocked");
        }
        let cmd_real = resolve_trusted_windows_exe("cmd").expect("System32 cmd exists");
        let link_to_cmd = probe_dir.join("harmless.exe");
        if std::os::windows::fs::symlink_file(&cmd_real, &link_to_cmd).is_ok() {
            let canonical = resolve_trusted_windows_exe(&link_to_cmd.to_string_lossy())
                .expect(".exe symlink to cmd.exe resolves to canonical cmd.exe");
            assert_eq!(canonical, cmd_real);
        }
        let _ = std::fs::remove_dir_all(&probe_dir);
    }

    #[test]
    fn windows_apps_execution_alias_and_path_fallback_resolve_cleanly() {
        let sys_notepad =
            resolve_trusted_windows_exe("notepad").expect("System32 notepad must resolve");
        assert!(
            !is_app_exec_link(&sys_notepad),
            "regular System32 binary must not be classified as an App Execution Alias"
        );

        // Live Windows 11 App Execution Alias check when %LOCALAPPDATA%\Microsoft\WindowsApps exists.
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let win_apps = PathBuf::from(local_app_data)
                .join("Microsoft")
                .join("WindowsApps");
            let alias = ["notepad.exe", "wt.exe", "mspaint.exe"]
                .into_iter()
                .map(|name| win_apps.join(name))
                .find(|p| p.is_file() && is_app_exec_link(p))
                .or_else(|| {
                    std::fs::read_dir(&win_apps).ok().and_then(|entries| {
                        entries
                            .filter_map(Result::ok)
                            .map(|e| e.path())
                            .find(|p| has_exe_extension(p) && p.is_file() && is_app_exec_link(p))
                    })
                });
            if let Some(alias_path) = alias {
                let resolved = resolve_trusted_windows_exe(&alias_path.to_string_lossy())
                    .expect("WindowsApps App Execution Alias must resolve cleanly");
                assert!(is_local_disk_absolute_path(&resolved));
                assert!(has_exe_extension(&resolved));
                assert!(!resolved.to_string_lossy().starts_with(r"\\?\"));
                assert_eq!(resolved.file_name(), alias_path.file_name());
            }
        }

        // PATH fallback continues past an invalid earlier candidate to a valid later directory,
        // and surfaces the first failure only when no later candidate succeeds.
        let sys_dir = sys_notepad
            .parent()
            .expect("notepad parent dir")
            .to_path_buf();
        let probe_dir =
            std::env::temp_dir().join(format!("icode-cua-fallback-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&probe_dir);
        std::fs::create_dir_all(&probe_dir).expect("create fallback probe dir");
        std::fs::write(probe_dir.join("notepad.exe"), b"").expect("write dummy exe");

        let mut seen = Vec::new();
        let fallback = resolve_exe_in_dirs(
            "notepad.exe",
            &[probe_dir.clone(), sys_dir.clone()],
            |candidate| {
                seen.push(candidate.clone());
                if candidate.parent() == Some(probe_dir.as_path()) {
                    Err(HelperError::new("blocked", "simulated blocked first hit"))
                } else {
                    finalize_trusted_exe(candidate)
                }
            },
        )
        .expect("PATH search must fall back to later valid directory");
        assert_eq!(seen.len(), 2);
        assert_eq!(fallback, sys_notepad);

        let only_bad = resolve_exe_in_dirs("notepad.exe", std::slice::from_ref(&probe_dir), |_| {
            Err(HelperError::new("blocked", "simulated blocked only hit"))
        })
        .expect_err("must return first error when no later candidate succeeds");
        assert_eq!(only_bad.code, "blocked");

        let _ = std::fs::remove_dir_all(&probe_dir);
    }

    #[test]
    fn classify_enum_bounds_allows_zero_area_windows_and_fails_closed_on_api_errors() {
        let rect = Bounds {
            x: 10,
            y: 20,
            width: 300,
            height: 200,
        };
        // Normal visible 0x0 helper/IME/CEF window: NOT incomplete, 0 pixels to mask.
        assert_eq!(
            classify_enum_bounds(false, 1234, 9999, &BoundsQuery::Empty),
            (false, None)
        );
        assert_eq!(
            classify_enum_bounds(false, 0, 0, &BoundsQuery::Empty),
            (false, None)
        );
        // Genuine GetWindowRect API failure on visible non-minimized window: MUST fail closed.
        assert_eq!(
            classify_enum_bounds(false, 1234, 9999, &BoundsQuery::Failed),
            (true, None)
        );
        // Positive-area window with unreadable PID/create-time: NOT incomplete, MUST mask rect.
        assert_eq!(
            classify_enum_bounds(false, 1234, 0, &BoundsQuery::Rect(rect.clone())),
            (false, Some(rect.clone()))
        );
        assert_eq!(
            classify_enum_bounds(false, 0, 0, &BoundsQuery::Rect(rect.clone())),
            (false, Some(rect.clone()))
        );
        // Normal positive-area window with verified identity: clean.
        assert_eq!(
            classify_enum_bounds(false, 1234, 9999, &BoundsQuery::Rect(rect)),
            (false, None)
        );
        // Minimized window: never marks incomplete or unknown rect.
        assert_eq!(
            classify_enum_bounds(true, 0, 0, &BoundsQuery::Failed),
            (false, None)
        );
    }

    #[test]
    fn real_visible_zero_area_window_does_not_mark_enumeration_incomplete() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_POPUP, WS_VISIBLE,
        };
        use windows::core::w;

        unsafe {
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!(""),
                WS_POPUP | WS_VISIBLE,
                0,
                0,
                0,
                0,
                None,
                None,
                None,
                None,
            )
            .expect("create 0x0 visible window");
            let res = enumerate_windows_checked(false);
            let _ = DestroyWindow(hwnd);
            assert!(
                !res.incomplete,
                "a live 0x0 visible Windows helper window must not mark enumeration incomplete"
            );
        }
    }

    #[test]
    fn collect_host_ancestor_pids_stops_at_explorer_and_handles_cycles() {
        let mut table = HashMap::new();
        table.insert(500, (400, "icode-cua-helper.exe".to_string()));
        table.insert(400, (300, "python.exe".to_string()));
        table.insert(300, (200, "pwsh.exe".to_string()));
        table.insert(200, (100, "WindowsTerminal.exe".to_string()));
        table.insert(100, (50, "explorer.exe".to_string()));
        table.insert(50, (4, "winlogon.exe".to_string()));
        // Sibling app launched by explorer must NOT appear.
        table.insert(600, (100, "feishu.exe".to_string()));

        let ancestors = collect_host_ancestor_pids(500, &table);
        assert!(ancestors.contains(&400));
        assert!(ancestors.contains(&300));
        assert!(ancestors.contains(&200));
        assert!(
            !ancestors.contains(&100),
            "explorer.exe shell boundary must not be included"
        );
        assert!(!ancestors.contains(&50));
        assert!(!ancestors.contains(&600));
        assert!(!ancestors.contains(&500));

        // Cycle safety: must terminate cleanly.
        let mut cyclic = HashMap::new();
        cyclic.insert(10, (20, "a.exe".to_string()));
        cyclic.insert(20, (10, "b.exe".to_string()));
        let cyc_anc = collect_host_ancestor_pids(10, &cyclic);
        assert_eq!(cyc_anc, HashSet::from([20]));
    }

    #[test]
    fn scrubbed_child_env_pairs_removes_secrets_and_internal_vars() {
        let raw = vec![
            (
                OsString::from("PATH"),
                OsString::from(r"C:\Windows\System32"),
            ),
            (OsString::from("SystemRoot"), OsString::from(r"C:\Windows")),
            (
                OsString::from("DEEPSEEK_API_KEY"),
                OsString::from("sk-secret"),
            ),
            (OsString::from("GITHUB_TOKEN"), OsString::from("ghp_123456")),
            (OsString::from("MY_DB_PASSWORD"), OsString::from("hunter2")),
            (OsString::from("CHRYS_HOME"), OsString::from(r"C:\chrys")),
            (
                OsString::from("ICODE_CUA_ALLOWED_APPS"),
                OsString::from("feishu"),
            ),
            (
                OsString::from("CUSTOM_AUTH_HEADER"),
                OsString::from("Bearer abc"),
            ),
        ];
        let scrubbed: HashMap<String, String> = scrubbed_child_env_pairs(raw.into_iter())
            .into_iter()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.to_string_lossy().into_owned(),
                )
            })
            .collect();
        assert_eq!(
            scrubbed.get("PATH").map(String::as_str),
            Some(r"C:\Windows\System32")
        );
        assert_eq!(
            scrubbed.get("SystemRoot").map(String::as_str),
            Some(r"C:\Windows")
        );
        for removed in [
            "DEEPSEEK_API_KEY",
            "GITHUB_TOKEN",
            "MY_DB_PASSWORD",
            "CHRYS_HOME",
            "ICODE_CUA_ALLOWED_APPS",
            "CUSTOM_AUTH_HEADER",
        ] {
            assert!(
                !scrubbed.contains_key(removed),
                "sensitive/internal var {removed} must be scrubbed from launched app env"
            );
        }
    }

    #[test]
    fn show_window_and_confirm_rejects_false_api_return_immediately() {
        let mut polls = 0usize;
        let err = show_window_and_confirm(
            "minimize",
            || false,
            || {
                polls += 1;
                Ok(true)
            },
            |_| false,
            Instant::now,
            Duration::from_millis(500),
        )
        .unwrap_err();
        assert_eq!(err.code, "unavailable");
        assert!(err.message.contains("Failed to initiate window minimize"));
        assert_eq!(polls, 0);
    }

    #[test]
    fn show_window_and_confirm_polls_until_state_takes_effect_or_times_out() {
        use std::cell::Cell;

        let origin = Instant::now();
        let clock = Cell::new(origin);
        let mut polls = 0usize;
        show_window_and_confirm(
            "maximize",
            || true,
            || {
                polls += 1;
                Ok(polls >= 3)
            },
            |step| {
                clock.set(clock.get() + step);
                false
            },
            || clock.get(),
            Duration::from_millis(100),
        )
        .unwrap();
        assert_eq!(polls, 3);

        let clock2 = Cell::new(origin);
        let mut timeout_polls = 0usize;
        let err = show_window_and_confirm(
            "restore",
            || true,
            || {
                timeout_polls += 1;
                Ok(false)
            },
            |step| {
                clock2.set(clock2.get() + step);
                false
            },
            || clock2.get(),
            Duration::from_millis(40),
        )
        .unwrap_err();
        assert_eq!(err.code, "unavailable");
        assert!(err.message.contains("did not take effect within timeout"));
        assert_eq!(timeout_polls, 4); // 0ms, 15ms, 30ms, 40ms
    }

    #[test]
    fn restore_confirmation_accepts_minimized_to_maximized_and_unmaximized_to_normal() {
        use std::cell::Cell;

        let origin = Instant::now();

        // Minimized previously-maximized window (WPF_RESTORETOMAXIMIZED):
        // was_iconic=true -> un-minimizes to (iconic=false, zoomed=true) -> Ok.
        let clock = Cell::new(origin);
        let mut states = [(true, false), (false, true)].into_iter();
        let mut iconic_polls = 0usize;
        show_window_and_confirm(
            "restore",
            || true,
            || {
                iconic_polls += 1;
                let (iconic, zoomed) = states.next().unwrap_or((false, true));
                Ok(window_action_settled("restore", true, iconic, zoomed))
            },
            |step| {
                clock.set(clock.get() + step);
                false
            },
            || clock.get(),
            Duration::from_millis(100),
        )
        .unwrap();
        assert_eq!(iconic_polls, 2);

        // Maximized (non-minimized) window restored to normal:
        // was_iconic=false -> waits while zoomed=true, succeeds once (iconic=false, zoomed=false) -> Ok.
        let clock2 = Cell::new(origin);
        let mut states2 = [(false, true), (false, false)].into_iter();
        let mut zoomed_polls = 0usize;
        show_window_and_confirm(
            "restore",
            || true,
            || {
                zoomed_polls += 1;
                let (iconic, zoomed) = states2.next().unwrap_or((false, false));
                Ok(window_action_settled("restore", false, iconic, zoomed))
            },
            |step| {
                clock2.set(clock2.get() + step);
                false
            },
            || clock2.get(),
            Duration::from_millis(100),
        )
        .unwrap();
        assert_eq!(zoomed_polls, 2);

        assert!(!window_action_settled("restore", false, false, true));
        assert!(window_action_settled("restore", true, false, true));
        assert!(window_action_settled("restore", true, false, false));
        assert!(!window_action_settled("restore", true, true, false));
    }

    #[test]
    fn reject_window_chrome_drag_blocks_titlebar_and_borders_and_allows_client() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, HTBOTTOMRIGHT, HTCAPTION, HTCLIENT, HTCLOSE, HTGROWBOX,
            HTHSCROLL, HTMAXBUTTON, HTMINBUTTON, HTNOWHERE, HTRIGHT, HTVSCROLL, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
        };
        use windows::core::w;

        // Explicit allowlist: only client content and standard in-window scrollbars pass.
        assert!(is_allowed_drag_start_hit(HTCLIENT as isize));
        assert!(is_allowed_drag_start_hit(HTHSCROLL as isize));
        assert!(is_allowed_drag_start_hit(HTVSCROLL as isize));

        // Window chrome, caption buttons, outside/nowhere, and error codes are all rejected.
        for rejected in [
            HTCAPTION as isize,
            HTRIGHT as isize,
            HTBOTTOMRIGHT as isize,
            HTGROWBOX as isize,
            HTCLOSE as isize,
            HTMAXBUTTON as isize,
            HTMINBUTTON as isize,
            HTNOWHERE as isize,
            -1,
            -2,
        ] {
            assert!(!is_allowed_drag_start_hit(rejected));
            assert_eq!(
                evaluate_chrome_drag_hit(Some(rejected)).unwrap_err().code,
                "blocked"
            );
        }

        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("EDIT"),
                w!("Chrome Drag Test"),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                -30000,
                -30000,
                600,
                400,
                None,
                None,
                None,
                None,
            )
            .expect("create offscreen overlapped test window");
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).expect("query window rect");

            // Title bar and right resize border are rejected before any mouse press.
            let title_err = reject_window_chrome_drag(hwnd, rect.left + 120, rect.top + 12)
                .expect_err("title bar drag must be blocked");
            assert_eq!(title_err.code, "blocked");
            assert!(title_err.message.contains("in-window content only"));

            let border_err = reject_window_chrome_drag(hwnd, rect.right - 2, rect.top + 200)
                .expect_err("border resize drag must be blocked");
            assert_eq!(border_err.code, "blocked");

            // Client interior remains allowed for in-window content drag.
            reject_window_chrome_drag(hwnd, rect.left + 300, rect.top + 200)
                .expect("client interior drag must be allowed");

            // Coordinates exceeding i16 LPARAM range fail closed.
            let overflow_err =
                reject_window_chrome_drag(hwnd, i32::from(i16::MAX) + 1, rect.top + 200)
                    .expect_err("out-of-range i16 coordinate must fail closed");
            assert_eq!(overflow_err.code, "blocked");

            let _ = DestroyWindow(hwnd);

            // Destroyed/unresponsive HWND fails closed on SendMessageTimeoutW error.
            let dead_err = reject_window_chrome_drag(hwnd, 100, 100)
                .expect_err("destroyed HWND hit-test must fail closed");
            assert_eq!(dead_err.code, "blocked");
        }

        // Pure helper coverage for timeout/failure vs allowed client/scrollbars vs chrome/buttons.
        assert_eq!(evaluate_chrome_drag_hit(None).unwrap_err().code, "blocked");
        evaluate_chrome_drag_hit(Some(HTCLIENT as isize)).unwrap();
        evaluate_chrome_drag_hit(Some(HTHSCROLL as isize)).unwrap();
        evaluate_chrome_drag_hit(Some(HTVSCROLL as isize)).unwrap();
    }

    #[test]
    fn decode_clipboard_utf16_handles_exact_limit_truncation_and_surrogate_boundary() {
        // Exact limit followed by NUL terminator: NOT truncated.
        let mut exact_nul = vec![b'a' as u16; 8];
        exact_nul.push(0);
        assert_eq!(
            decode_clipboard_utf16(&exact_nul, 8),
            ("aaaaaaaa".into(), false)
        );

        // Exact limit with no trailing unit in buffer: NOT truncated.
        let exact_no_nul = vec![b'b' as u16; 8];
        assert_eq!(
            decode_clipboard_utf16(&exact_no_nul, 8),
            ("bbbbbbbb".into(), false)
        );

        // More than limit before NUL: truncated.
        let mut over = vec![b'c' as u16; 9];
        over.push(0);
        assert_eq!(decode_clipboard_utf16(&over, 8), ("cccccccc".into(), true));

        // Surrogate pair straddling the boundary (index 7 = high, index 8 = low): back off 1 unit, no U+FFFD.
        let mut split_surrogate = vec![b'x' as u16; 7];
        split_surrogate.push(0xD83D); // high surrogate for 😀 (U+1F600)
        split_surrogate.push(0xDE00); // low surrogate
        split_surrogate.push(0);
        let (text, truncated) = decode_clipboard_utf16(&split_surrogate, 8);
        assert!(truncated);
        assert_eq!(text, "xxxxxxx");
        assert!(!text.contains('\u{FFFD}'));

        // Complete surrogate pair fitting within the limit followed by NUL: intact, not truncated.
        let mut fit_surrogate = vec![b'x' as u16; 6];
        fit_surrogate.push(0xD83D);
        fit_surrogate.push(0xDE00);
        fit_surrogate.push(0);
        assert_eq!(
            decode_clipboard_utf16(&fit_surrogate, 8),
            ("xxxxxx😀".into(), false)
        );
    }
}
