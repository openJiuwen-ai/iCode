// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};

use windows::Win32::Foundation::{HWND, S_FALSE, S_OK};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationInvokePattern, IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern, UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_HasKeyboardFocusPropertyId,
    UIA_HyperlinkControlTypeId, UIA_InvokePatternId, UIA_IsEnabledPropertyId,
    UIA_IsInvokePatternAvailablePropertyId, UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId,
    UIA_IsSelectionItemPatternAvailablePropertyId, UIA_IsTogglePatternAvailablePropertyId,
    UIA_IsValuePatternAvailablePropertyId, UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId,
    UIA_NamePropertyId, UIA_PROPERTY_ID, UIA_RadioButtonControlTypeId, UIA_SelectionItemPatternId,
    UIA_SliderControlTypeId, UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_TogglePatternId,
    UIA_TreeItemControlTypeId, UIA_ValuePatternId, UIA_ValueValuePropertyId,
    UIA_WindowControlTypeId,
};
use windows::core::BSTR;

use crate::protocol::{Bounds, HelperError, UiElement, WindowInfo};

struct ComGuard {
    initialized: bool,
}

impl ComGuard {
    fn init_mta() -> Result<Self, HelperError> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self { initialized: true })
        } else if hr.0 == 0x8001_0106_u32 as i32 {
            // RPC_E_CHANGED_MODE: thread already initialized with another apartment model; do not uninitialize.
            Ok(Self { initialized: false })
        } else {
            Err(HelperError::new(
                "unavailable",
                format!("CoInitializeEx failed: {hr:?}"),
            ))
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.initialized {
            unsafe { CoUninitialize() };
        }
    }
}

#[derive(Clone)]
pub struct StoredRef {
    pub hwnd: HWND,
    pub pid: u32,
    pub process_create_time: u64,
    pub element: IUIAutomationElement,
}

pub type UiTreeSnapshot = (Vec<UiElement>, HashMap<String, StoredRef>, usize);

pub struct UiaContext {
    // Field order matters: COM interfaces MUST drop BEFORE ``_com`` calls CoUninitialize!
    automation: IUIAutomation,
    cache_req: IUIAutomationCacheRequest,
    next_ref_num: usize,
    prev_fingerprints: HashSet<String>,
    _com: ComGuard,
}

impl UiaContext {
    pub fn new() -> Result<Self, HelperError> {
        let com = ComGuard::init_mta()?;
        unsafe {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(|e| {
                    HelperError::new(
                        "unavailable",
                        format!("Failed to initialize UIAutomation: {e}"),
                    )
                })?;
            let cache_req = automation.CreateCacheRequest().map_err(|e| {
                HelperError::new("unavailable", format!("UIA CreateCacheRequest failed: {e}"))
            })?;
            // Security-critical properties MUST register in cache_req (fail-closed on IsPassword).
            cache_req
                .AddProperty(UIA_IsPasswordPropertyId)
                .map_err(|e| {
                    HelperError::new(
                        "unavailable",
                        format!("UIA cache_req failed to register IsPassword property: {e}"),
                    )
                })?;
            for prop in [
                UIA_ControlTypePropertyId,
                UIA_NamePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsOffscreenPropertyId,
                UIA_IsEnabledPropertyId,
                UIA_HasKeyboardFocusPropertyId,
                UIA_ValueValuePropertyId,
                UIA_IsInvokePatternAvailablePropertyId,
                UIA_IsValuePatternAvailablePropertyId,
                UIA_IsTogglePatternAvailablePropertyId,
                UIA_IsSelectionItemPatternAvailablePropertyId,
            ] {
                let _ = cache_req.AddProperty(prop);
            }
            Ok(Self {
                automation,
                cache_req,
                next_ref_num: 1,
                prev_fingerprints: HashSet::new(),
                _com: com,
            })
        }
    }

    pub fn snapshot_window(
        &mut self,
        hwnd: HWND,
        win_info: &WindowInfo,
        max_depth: usize,
        max_elements: usize,
        cancel: &AtomicBool,
    ) -> Result<UiTreeSnapshot, HelperError> {
        const MAX_VISITED_NODES: usize = 3000;
        const MAX_RAW_DEPTH: usize = 36;
        unsafe {
            if cancel.load(Ordering::SeqCst) {
                return Err(HelperError::new(
                    "unavailable",
                    "UIA snapshot cancelled before start.",
                ));
            }
            let root = self
                .automation
                .ElementFromHandleBuildCache(hwnd, &self.cache_req)
                .map_err(|e| {
                    HelperError::new("unavailable", format!("UIA ElementFromHandle failed: {e}"))
                })?;
            let walker = self.automation.ControlViewWalker().map_err(|e| {
                HelperError::new("unavailable", format!("UIA ControlViewWalker failed: {e}"))
            })?;

            // Queue tracks (element, semantic_depth, raw_depth): pure structural container wrappers
            // (Electron/Chromium/WinUI layout panes) are traversed without spending semantic depth.
            let mut queue: VecDeque<(IUIAutomationElement, usize, usize)> = VecDeque::new();
            queue.push_back((root, 0, 0));

            let mut elements = Vec::new();
            let mut refs = HashMap::new();
            let mut new_fingerprints = HashSet::new();
            let mut truncated = 0usize;
            let mut visited = 0usize;

            while let Some((el, sem_depth, raw_depth)) = queue.pop_front() {
                if cancel.load(Ordering::SeqCst) {
                    return Err(HelperError::new(
                        "unavailable",
                        "UIA snapshot cancelled in flight.",
                    ));
                }
                visited += 1;
                if visited > MAX_VISITED_NODES {
                    truncated += queue.len() + 1;
                    break;
                }

                let first_child = if raw_depth < MAX_RAW_DEPTH && visited < MAX_VISITED_NODES {
                    walker
                        .GetFirstChildElementBuildCache(&el, &self.cache_req)
                        .ok()
                } else {
                    None
                };
                let has_children = first_child.is_some();

                let is_wrapper = if raw_depth == 0 {
                    false
                } else {
                    Self::is_structural_wrapper_element(&el, has_children)
                };

                if raw_depth > 0
                    && !is_wrapper
                    && let Some((ui_el, fp, stored)) =
                        self.extract_cached_element(&el, hwnd, win_info)
                {
                    if elements.len() < max_elements {
                        let ref_id = ui_el.ref_id.clone();
                        new_fingerprints.insert(fp);
                        refs.insert(ref_id, stored);
                        elements.push(ui_el);
                    } else {
                        truncated += 1;
                        if truncated >= 500 {
                            break;
                        }
                        continue;
                    }
                }

                let next_sem_depth = if raw_depth == 0 {
                    1
                } else if is_wrapper {
                    sem_depth
                } else {
                    sem_depth + 1
                };

                if next_sem_depth <= max_depth
                    && raw_depth < MAX_RAW_DEPTH
                    && visited < MAX_VISITED_NODES
                    && let Some(mut child) = first_child
                {
                    let mut siblings = 0usize;
                    loop {
                        if cancel.load(Ordering::SeqCst) {
                            return Err(HelperError::new(
                                "unavailable",
                                "UIA snapshot cancelled in flight.",
                            ));
                        }
                        queue.push_back((child.clone(), next_sem_depth, raw_depth + 1));
                        siblings += 1;
                        if siblings >= 256 || visited + queue.len() >= MAX_VISITED_NODES {
                            break;
                        }
                        match walker.GetNextSiblingElementBuildCache(&child, &self.cache_req) {
                            Ok(next) => child = next,
                            Err(_) => break,
                        }
                    }
                }
            }

            self.prev_fingerprints = new_fingerprints;
            Ok((elements, refs, truncated))
        }
    }

    unsafe fn is_structural_wrapper_element(el: &IUIAutomationElement, has_children: bool) -> bool {
        if !has_children {
            return false;
        }
        unsafe {
            let Ok(ctrl_type) = el.CachedControlType() else {
                return false;
            };
            let has_value = Self::cached_bool(el, UIA_IsValuePatternAvailablePropertyId);
            let has_any_pattern = has_value
                || Self::cached_bool(el, UIA_IsInvokePatternAvailablePropertyId)
                || Self::cached_bool(el, UIA_IsTogglePatternAvailablePropertyId)
                || Self::cached_bool(el, UIA_IsSelectionItemPatternAvailablePropertyId);
            let is_password = matches!(el.CachedIsPassword(), Ok(b) if b.as_bool());
            is_structural_wrapper(ctrl_type.0, has_any_pattern, is_password, has_children)
        }
    }

    unsafe fn cached_bool(el: &IUIAutomationElement, prop: UIA_PROPERTY_ID) -> bool {
        unsafe {
            el.GetCachedPropertyValue(prop)
                .ok()
                .and_then(|v| bool::try_from(&v).ok())
                .unwrap_or(false)
        }
    }

    unsafe fn cached_string(el: &IUIAutomationElement, prop: UIA_PROPERTY_ID) -> String {
        unsafe {
            el.GetCachedPropertyValue(prop)
                .ok()
                .and_then(|v| BSTR::try_from(&v).ok())
                .map(|b| b.to_string())
                .unwrap_or_default()
        }
    }

    unsafe fn extract_cached_element(
        &mut self,
        el: &IUIAutomationElement,
        hwnd: HWND,
        win_info: &WindowInfo,
    ) -> Option<(UiElement, String, StoredRef)> {
        unsafe {
            if el
                .CachedIsOffscreen()
                .ok()
                .is_some_and(windows::Win32::Foundation::BOOL::as_bool)
            {
                return None;
            }
            let ctrl_type = el.CachedControlType().ok()?;
            let role = control_type_label(ctrl_type.0);
            let name = el
                .CachedName()
                .ok()
                .map(|b| b.to_string())
                .unwrap_or_default()
                .trim()
                .to_string();

            // Fail-closed password protection: expose ValuePattern ONLY when IsPassword is explicitly false.
            let explicitly_not_password = matches!(el.CachedIsPassword(), Ok(b) if !b.as_bool())
                && matches!(
                    el.GetCachedPropertyValue(UIA_IsPasswordPropertyId)
                        .ok()
                        .and_then(|v| bool::try_from(&v).ok()),
                    Some(false)
                );
            let has_value = Self::cached_bool(el, UIA_IsValuePatternAvailablePropertyId);
            let is_password = matches!(el.CachedIsPassword(), Ok(b) if b.as_bool())
                || (has_value && !explicitly_not_password);
            let value = if !has_value {
                String::new()
            } else if explicitly_not_password {
                Self::cached_string(el, UIA_ValueValuePropertyId)
            } else {
                "[PASSWORD]".to_string()
            };

            let is_interactive = is_interactive_control(ctrl_type.0);
            if !is_interactive && name.is_empty() && value.is_empty() {
                return None;
            }

            let bounds = el.CachedBoundingRectangle().ok().and_then(|r| {
                let w = r.right - r.left;
                let h = r.bottom - r.top;
                if w > 0 && h > 0 {
                    Some(Bounds {
                        x: r.left,
                        y: r.top,
                        width: w,
                        height: h,
                    })
                } else {
                    None
                }
            });
            if bounds.is_none() && !is_interactive {
                return None;
            }

            let mut states = Vec::new();
            if is_password {
                states.push("password".to_string());
            }
            if let Ok(enabled) = el.CachedIsEnabled()
                && !enabled.as_bool()
            {
                states.push("disabled".to_string());
            }
            if let Ok(focused) = el.CachedHasKeyboardFocus()
                && focused.as_bool()
            {
                states.push("focused".to_string());
            }

            let mut patterns = Vec::new();
            if Self::cached_bool(el, UIA_IsInvokePatternAvailablePropertyId) {
                patterns.push("invoke".to_string());
            }
            if has_value {
                patterns.push("value".to_string());
            }
            if Self::cached_bool(el, UIA_IsTogglePatternAvailablePropertyId) {
                patterns.push("toggle".to_string());
            }
            if Self::cached_bool(el, UIA_IsSelectionItemPatternAvailablePropertyId) {
                patterns.push("select".to_string());
            }

            let ref_id = format!("e{}", self.next_ref_num);
            self.next_ref_num += 1;
            let fp = format!("{}:{}:{}:{}", win_info.window_id, role, name, value);
            let changed =
                !self.prev_fingerprints.is_empty() && !self.prev_fingerprints.contains(&fp);

            let stored = StoredRef {
                hwnd,
                pid: win_info.pid,
                process_create_time: win_info.process_create_time,
                element: el.clone(),
            };
            let ui_el = UiElement {
                ref_id,
                role: role.to_string(),
                name,
                value,
                states,
                bounds,
                window_id: win_info.window_id.clone(),
                changed,
                patterns,
            };
            Some((ui_el, fp, stored))
        }
    }
}

/// Re-query live visibility, enabled state, and bounding rectangle right before HID interaction.
/// Fail-closed: unknown/unreadable offscreen or enabled properties reject HID interaction.
pub fn query_live_bounds(stored: &StoredRef) -> Result<Bounds, HelperError> {
    unsafe {
        let is_offscreen = stored.element.CurrentIsOffscreen().map_err(|_| {
            HelperError::new(
                "stale_ref",
                "Cannot verify whether UI element is offscreen (fail-closed).",
            )
        })?;
        if is_offscreen.as_bool() {
            return Err(HelperError::new(
                "stale_ref",
                "UI element is currently offscreen.",
            ));
        }
        let is_enabled = stored.element.CurrentIsEnabled().map_err(|_| {
            HelperError::new(
                "stale_ref",
                "Cannot verify whether UI element is enabled (fail-closed).",
            )
        })?;
        if !is_enabled.as_bool() {
            return Err(HelperError::new(
                "blocked",
                "UI element is currently disabled.",
            ));
        }
        let rect = stored
            .element
            .CurrentBoundingRectangle()
            .map_err(|_| HelperError::new("stale_ref", "UI element is no longer available."))?;
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 {
            return Err(HelperError::new(
                "stale_ref",
                "UI element currently has empty bounds.",
            ));
        }
        Ok(Bounds {
            x: rect.left,
            y: rect.top,
            width: w,
            height: h,
        })
    }
}

/// Strictly verify that *stored* currently holds keyboard focus (fail-closed on query error).
pub fn has_keyboard_focus(stored: &StoredRef) -> bool {
    unsafe { matches!(stored.element.CurrentHasKeyboardFocus(), Ok(b) if b.as_bool()) }
}

pub fn try_uia_invoke(stored: &StoredRef) -> bool {
    unsafe {
        if let Ok(inv) = stored
            .element
            .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            && inv.Invoke().is_ok()
        {
            return true;
        }
        if let Ok(tog) = stored
            .element
            .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            && tog.Toggle().is_ok()
        {
            return true;
        }
        if let Ok(sel) = stored
            .element
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            && sel.Select().is_ok()
        {
            return true;
        }
        false
    }
}

/// Set or append text via UIA ``ValuePattern``.
/// Fail-closed: if ``clear == false`` and existing ``CurrentValue`` cannot be read, returns Err instead of overwriting!
pub fn try_uia_set_value(stored: &StoredRef, text: &str, clear: bool) -> Result<bool, HelperError> {
    unsafe {
        let Ok(vp) = stored
            .element
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
        else {
            return Ok(false);
        };
        let target_text = if clear {
            text.to_string()
        } else {
            let existing = vp
                .CurrentValue()
                .map_err(|_| {
                    HelperError::new(
                        "unavailable",
                        "Cannot read existing control value for append (clear=false); pass clear=true to overwrite explicitly.",
                    )
                })?
                .to_string();
            format!("{existing}{text}")
        };
        let bstr = BSTR::from(target_text.as_str());
        Ok(vp.SetValue(&bstr).is_ok())
    }
}

pub fn try_uia_focus(stored: &StoredRef) -> bool {
    unsafe { stored.element.SetFocus().is_ok() }
}

fn is_interactive_control(id: i32) -> bool {
    matches!(
        id,
        x if x == UIA_ButtonControlTypeId.0
            || x == UIA_EditControlTypeId.0
            || x == UIA_CheckBoxControlTypeId.0
            || x == UIA_ComboBoxControlTypeId.0
            || x == UIA_HyperlinkControlTypeId.0
            || x == UIA_ListItemControlTypeId.0
            || x == UIA_MenuItemControlTypeId.0
            || x == UIA_RadioButtonControlTypeId.0
            || x == UIA_SliderControlTypeId.0
            || x == UIA_TabItemControlTypeId.0
            || x == UIA_TreeItemControlTypeId.0
            || x == UIA_DocumentControlTypeId.0
    )
}

fn is_structural_wrapper(
    ctrl_type: i32,
    has_any_pattern: bool,
    is_password: bool,
    has_children: bool,
) -> bool {
    has_children
        && !has_any_pattern
        && !is_password
        && !is_interactive_control(ctrl_type)
        && ctrl_type != UIA_TextControlTypeId.0
        && ctrl_type != UIA_WindowControlTypeId.0
}

fn control_type_label(id: i32) -> &'static str {
    match id {
        x if x == UIA_ButtonControlTypeId.0 => "button",
        x if x == UIA_EditControlTypeId.0 => "edit",
        x if x == UIA_CheckBoxControlTypeId.0 => "checkbox",
        x if x == UIA_ComboBoxControlTypeId.0 => "combobox",
        x if x == UIA_HyperlinkControlTypeId.0 => "link",
        x if x == UIA_ListItemControlTypeId.0 => "listitem",
        x if x == UIA_MenuItemControlTypeId.0 => "menuitem",
        x if x == UIA_RadioButtonControlTypeId.0 => "radio",
        x if x == UIA_SliderControlTypeId.0 => "slider",
        x if x == UIA_TabItemControlTypeId.0 => "tab",
        x if x == UIA_TreeItemControlTypeId.0 => "treeitem",
        x if x == UIA_DocumentControlTypeId.0 => "document",
        x if x == UIA_TextControlTypeId.0 => "text",
        x if x == UIA_WindowControlTypeId.0 => "window",
        _ => "control",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::Accessibility::{
        UIA_CustomControlTypeId, UIA_GroupControlTypeId, UIA_PaneControlTypeId,
    };

    #[test]
    fn structural_wrapper_elides_layout_containers_but_preserves_semantic_and_leaf_nodes() {
        // Electron/Chromium/WinUI layout containers with children and no UIA patterns are elided.
        assert!(is_structural_wrapper(
            UIA_PaneControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(is_structural_wrapper(
            UIA_CustomControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(is_structural_wrapper(
            UIA_GroupControlTypeId.0,
            false,
            false,
            true
        ));

        // Leaf custom controls (no children) are preserved.
        assert!(!is_structural_wrapper(
            UIA_PaneControlTypeId.0,
            false,
            false,
            false
        ));
        assert!(!is_structural_wrapper(
            UIA_CustomControlTypeId.0,
            false,
            false,
            false
        ));

        // Any container exposing a UIA pattern or password flag is preserved.
        assert!(!is_structural_wrapper(
            UIA_PaneControlTypeId.0,
            true,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            UIA_CustomControlTypeId.0,
            false,
            true,
            true
        ));

        // Semantic controls (Document, Button, Edit, ListItem, Text, Window) are always preserved.
        assert!(!is_structural_wrapper(
            UIA_DocumentControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            UIA_ButtonControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            UIA_EditControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            UIA_ListItemControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            UIA_TextControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            UIA_WindowControlTypeId.0,
            false,
            false,
            true
        ));
    }
}
