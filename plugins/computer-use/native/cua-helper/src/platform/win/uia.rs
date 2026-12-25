// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};

use windows::Win32::Foundation::{HWND, S_FALSE, S_OK};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};
use windows::Win32::UI::Accessibility::{
    self as access, CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationInvokePattern, IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern,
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

#[derive(Clone, Copy)]
pub struct SampleLimits {
    pub depth: usize,
    pub elements: usize,
}

impl Default for SampleLimits {
    fn default() -> Self {
        Self {
            depth: crate::protocol::DEFAULT_UIA_DEPTH,
            elements: 150,
        }
    }
}

/// An unpublished sample cannot invalidate a caller's refs or advance its diff baseline.
#[derive(Default)]
pub struct Sample {
    pub entries: Vec<(UiElement, StoredRef)>,
    pub truncated: usize,
    pub limits: SampleLimits,
}

impl Sample {
    fn required<T>(&mut self, value: windows::core::Result<T>) -> Option<T> {
        value.map_err(|_| self.truncated += 1).ok()
    }

    fn optional_bool(
        &mut self,
        value: windows::core::Result<windows::Win32::Foundation::BOOL>,
    ) -> Option<bool> {
        self.required(value)
            .map(windows::Win32::Foundation::BOOL::as_bool)
    }

    fn cached_bool_prop(&mut self, value: windows::core::Result<windows::core::VARIANT>) -> bool {
        match value {
            Ok(v) => bool::try_from(&v).unwrap_or(false),
            Err(_) => {
                self.truncated += 1;
                false
            }
        }
    }

    fn edge(
        &mut self,
        result: windows::core::Result<IUIAutomationElement>,
    ) -> Option<IUIAutomationElement> {
        // windows-rs maps a successful null COM interface (no child/sibling) to Error::empty().
        match result {
            Ok(element) => Some(element),
            Err(e) if e.code() == windows::core::Error::empty().code() => None,
            Err(_) => {
                self.truncated += 1;
                None
            }
        }
    }
}

#[derive(Default)]
pub struct PublishedView {
    pub refs: HashMap<String, StoredRef>,
    next_ref_num: u64,
    previous: Vec<UiElement>,
    window_id: String,
    limits_window_id: String,
    limits: SampleLimits,
    pub incomplete: bool,
}

impl PublishedView {
    pub fn invalidate(&mut self) {
        self.refs.clear();
        self.previous.clear();
        self.window_id.clear();
        self.incomplete = true;
    }

    pub fn window_id(&self) -> &str {
        &self.window_id
    }

    pub fn limits_for(&self, window_id: &str) -> SampleLimits {
        if !self.limits_window_id.is_empty()
            && self.limits_window_id.eq_ignore_ascii_case(window_id)
        {
            self.limits
        } else {
            SampleLimits::default()
        }
    }

    pub fn publish(&mut self, sample: Sample, window_id: &str) -> Vec<UiElement> {
        self.window_id = window_id.to_owned();
        self.limits_window_id = window_id.to_owned();
        self.limits = sample.limits;
        self.incomplete = sample.truncated != 0;
        let mut elements = Vec::with_capacity(sample.entries.len());
        self.refs.clear();
        for (mut el, stored) in sample.entries {
            el.source_ref.clear();
            self.next_ref_num += 1;
            el.ref_id = format!("e{}", self.next_ref_num);
            el.changed = !self.previous.is_empty()
                && !self
                    .previous
                    .get(elements.len())
                    .is_some_and(|old| el.same_content(old));
            self.refs.insert(el.ref_id.clone(), stored);
            elements.push(el);
        }
        self.previous.clone_from(&elements);
        elements
    }

    pub fn track(&self, ids: &[String]) -> Result<Vec<(String, StoredRef)>, HelperError> {
        if ids.len() > 8 {
            return Err(HelperError::new("bad_request", "Too many identity checks."));
        }
        ids.iter()
            .map(|id| {
                self.refs
                    .get(id)
                    .map(|r| (id.clone(), r.clone()))
                    .ok_or_else(|| {
                        HelperError::new("stale_ref", "Check target is no longer current.")
                    })
            })
            .collect()
    }

    pub fn baseline(&self, requested: &str) -> Vec<UiElement> {
        if self.previous.first().is_some_and(|e| e.ref_id == requested) {
            self.previous.clone()
        } else {
            Vec::new()
        }
    }
}

pub struct UiaContext {
    // Field order matters: COM interfaces MUST drop BEFORE ``_com`` calls CoUninitialize!
    automation: IUIAutomation,
    cache_req: IUIAutomationCacheRequest,
    _com: ComGuard,
}

#[cfg(test)]
impl UiaContext {
    pub(super) fn root_element(&self) -> IUIAutomationElement {
        unsafe { self.automation.GetRootElement() }.expect("UIA root element")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ControlIdentity {
    Same,
    Different,
    Unknown,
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
                .AddProperty(access::UIA_IsPasswordPropertyId)
                .map_err(|e| {
                    HelperError::new(
                        "unavailable",
                        format!("UIA cache_req failed to register IsPassword property: {e}"),
                    )
                })?;
            for prop in [
                windows::Win32::UI::Accessibility::UIA_NativeWindowHandlePropertyId,
                access::UIA_ControlTypePropertyId,
                access::UIA_NamePropertyId,
                access::UIA_BoundingRectanglePropertyId,
                access::UIA_IsOffscreenPropertyId,
                access::UIA_IsEnabledPropertyId,
                access::UIA_HasKeyboardFocusPropertyId,
                access::UIA_ValueValuePropertyId,
                access::UIA_ToggleToggleStatePropertyId,
                access::UIA_SelectionItemIsSelectedPropertyId,
                access::UIA_ValueIsReadOnlyPropertyId,
                access::UIA_IsInvokePatternAvailablePropertyId,
                access::UIA_IsValuePatternAvailablePropertyId,
                access::UIA_IsTogglePatternAvailablePropertyId,
                access::UIA_IsSelectionItemPatternAvailablePropertyId,
            ] {
                cache_req.AddProperty(prop).map_err(|e| {
                    HelperError::new(
                        "unavailable",
                        format!("UIA cache_req failed to register property {}: {e}", prop.0),
                    )
                })?;
            }
            Ok(Self {
                automation,
                cache_req,
                _com: com,
            })
        }
    }

    pub(super) fn refresh(
        &self,
        stored: &StoredRef,
        target: &WindowInfo,
    ) -> Option<(UiElement, StoredRef)> {
        unsafe {
            let fresh = stored.element.BuildUpdatedCache(&self.cache_req).ok()?;
            // A missing entry or COM property error invalidates local refresh and forces a full walk.
            let mut sample = Sample::default();
            let entry = self.extract_cached_element(&fresh, stored.hwnd, target, &mut sample)?;
            (sample.truncated == 0).then_some(entry)
        }
    }

    /// One-hop evidence only. Never grant an old reference access to the new view.
    pub fn link_sources(
        &self,
        tracked: &[(String, StoredRef)],
        view: &PublishedView,
        elements: &mut [UiElement],
    ) {
        if tracked.is_empty() {
            return;
        }
        for el in elements {
            if !el.patterns.iter().any(|p| p == "value" || p == "toggle") {
                continue;
            }
            let Some(current) = view.refs.get(&el.ref_id) else {
                continue;
            };
            let mut matched_id: Option<&String> = None;
            let mut ambiguous_or_unknown = false;
            for (id, old) in tracked {
                match self.compare_controls(old, current) {
                    ControlIdentity::Same => {
                        if matched_id.is_some() {
                            ambiguous_or_unknown = true;
                            break;
                        }
                        matched_id = Some(id);
                    }
                    ControlIdentity::Unknown => {
                        ambiguous_or_unknown = true;
                        break;
                    }
                    ControlIdentity::Different => {}
                }
            }
            if !ambiguous_or_unknown && let Some(id) = matched_id {
                el.source_ref.clone_from(id);
            }
        }
    }

    pub(super) fn compare_controls(&self, old: &StoredRef, current: &StoredRef) -> ControlIdentity {
        if old.hwnd != current.hwnd
            || old.pid != current.pid
            || old.process_create_time != current.process_create_time
        {
            return ControlIdentity::Different;
        }
        match unsafe {
            self.automation
                .CompareElements(&old.element, &current.element)
        } {
            Ok(v) if v.as_bool() => ControlIdentity::Same,
            Ok(_) => ControlIdentity::Different,
            Err(_) => ControlIdentity::Unknown,
        }
    }

    /// Confirm via live UIA hit-testing that `(x, y)` resolves to `stored.element`
    /// directly or via purely decorative descendants (never an independent actionable child control).
    /// Fail-closed: any COM error, unresolvable point, actionable child hit, or mismatch returns `stale_ref`.
    pub fn verify_point_hits_control(
        &self,
        stored: &StoredRef,
        x: i32,
        y: i32,
    ) -> Result<(), HelperError> {
        const MAX_ANCESTOR_HOPS: usize = 24;
        unsafe {
            let hit = self
                .automation
                .ElementFromPoint(windows::Win32::Foundation::POINT { x, y })
                .map_err(|_| {
                    HelperError::new(
                        "stale_ref",
                        format!("Cannot confirm UI element at ({x},{y}) (fail-closed)."),
                    )
                })?;
            match self.automation.CompareElements(&stored.element, &hit) {
                Ok(same) if same.as_bool() => return Ok(()),
                Err(_) => {
                    return Err(HelperError::new(
                        "stale_ref",
                        format!("Cannot compare UI element at ({x},{y}) (fail-closed)."),
                    ));
                }
                Ok(_) => {}
            }
            let target_ctrl_type = stored
                .element
                .CurrentControlType()
                .map(|ct| ct.0)
                .map_err(|_| {
                    HelperError::new(
                        "stale_ref",
                        "Cannot verify target control type for hit-test verification (fail-closed).",
                    )
                })?;
            let walker = self.automation.RawViewWalker().map_err(|_| {
                HelperError::new(
                    "stale_ref",
                    "Cannot initialize UIA tree walker for hit-test verification.",
                )
            })?;
            let mut current = Some(hit);
            verify_hit_path(Some(target_ctrl_type), MAX_ANCESTOR_HOPS, x, y, |hop| {
                let candidate = current.take()?;
                if hop > 0 {
                    match self.automation.CompareElements(&stored.element, &candidate) {
                        Ok(same) if same.as_bool() => return Some(HitStep::Target),
                        Err(_) => return Some(HitStep::Unreadable),
                        Ok(_) => {}
                    }
                }
                let Some(meta) = read_hit_node_meta(&candidate) else {
                    return Some(HitStep::Unreadable);
                };
                current = walker.GetParentElement(&candidate).ok();
                if target_ctrl_type == access::UIA_ComboBoxControlTypeId.0
                    && meta.control_type == access::UIA_EditControlTypeId.0
                    && is_native_combo_editor(&stored.element, &candidate)
                {
                    return Some(HitStep::ComboEditor);
                }
                Some(HitStep::Descendant(meta))
            })
        }
    }

    pub fn contains(&self, sample: &Sample, stored: &StoredRef, target: &WindowInfo) -> bool {
        stored.pid == target.pid
            && stored.process_create_time == target.process_create_time
            && sample
                .entries
                .iter()
                .filter(|(_, current)| {
                    self.compare_controls(stored, current) == ControlIdentity::Same
                })
                .take(2)
                .count()
                == 1
    }

    pub fn sample_window(
        &self,
        hwnd: HWND,
        win_info: &WindowInfo,
        limits: SampleLimits,
        cancel: &AtomicBool,
    ) -> Result<Sample, HelperError> {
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

            let mut sample = Sample {
                limits,
                ..Default::default()
            };
            let mut visited = 0usize;

            while let Some((el, sem_depth, raw_depth)) = queue.pop_front() {
                if cancel.load(Ordering::SeqCst) {
                    return Err(HelperError::new(
                        "unavailable",
                        "UIA snapshot cancelled in flight.",
                    ));
                }
                visited += 1;
                // Look one edge ahead: reaching a limit at a leaf is still a complete walk.
                let first_child =
                    sample.edge(walker.GetFirstChildElementBuildCache(&el, &self.cache_req));
                let has_children = first_child.is_some();

                let is_wrapper = if raw_depth == 0 {
                    false
                } else {
                    Self::is_structural_wrapper_element(&el, has_children, &mut sample)
                };

                if raw_depth > 0
                    && !is_wrapper
                    && let Some(entry) =
                        self.extract_cached_element(&el, hwnd, win_info, &mut sample)
                {
                    if sample.entries.len() < limits.elements {
                        sample.entries.push(entry);
                    } else {
                        sample.truncated += 1;
                        if sample.truncated >= 500 {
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

                let mut next = first_child;
                let mut siblings = 0;
                while let Some(child) = next {
                    if next_sem_depth > limits.depth
                        || raw_depth >= MAX_RAW_DEPTH
                        || siblings >= 256
                        || visited + queue.len() >= MAX_VISITED_NODES
                    {
                        sample.truncated += 1;
                        break;
                    }
                    if cancel.load(Ordering::SeqCst) {
                        return Err(HelperError::new(
                            "unavailable",
                            "UIA snapshot cancelled in flight.",
                        ));
                    }
                    next = sample
                        .edge(walker.GetNextSiblingElementBuildCache(&child, &self.cache_req));
                    queue.push_back((child, next_sem_depth, raw_depth + 1));
                    siblings += 1;
                }
            }

            Ok(sample)
        }
    }

    unsafe fn is_structural_wrapper_element(
        el: &IUIAutomationElement,
        has_children: bool,
        sample: &mut Sample,
    ) -> bool {
        if !has_children {
            return false;
        }
        unsafe {
            let Some(ctrl_type) = sample.required(el.CachedControlType()) else {
                return false;
            };
            let has_value =
                Self::cached_bool(el, access::UIA_IsValuePatternAvailablePropertyId, sample);
            let has_any_pattern = has_value
                || Self::cached_bool(el, access::UIA_IsInvokePatternAvailablePropertyId, sample)
                || Self::cached_bool(el, access::UIA_IsTogglePatternAvailablePropertyId, sample)
                || Self::cached_bool(
                    el,
                    access::UIA_IsSelectionItemPatternAvailablePropertyId,
                    sample,
                );
            let is_password = sample.optional_bool(el.CachedIsPassword()).unwrap_or(true);
            is_structural_wrapper(ctrl_type.0, has_any_pattern, is_password, has_children)
        }
    }

    unsafe fn cached_bool(
        el: &IUIAutomationElement,
        prop: access::UIA_PROPERTY_ID,
        sample: &mut Sample,
    ) -> bool {
        unsafe { sample.cached_bool_prop(el.GetCachedPropertyValue(prop)) }
    }

    unsafe fn cached_value(el: &IUIAutomationElement, sample: &mut Sample) -> Option<String> {
        unsafe {
            let value =
                sample.required(el.GetCachedPropertyValue(access::UIA_ValueValuePropertyId))?;
            // Variant conversion can coerce missing data to an empty string.
            if value.as_raw().Anonymous.Anonymous.vt != windows::Win32::System::Variant::VT_BSTR.0 {
                return None;
            }
            BSTR::try_from(&value).ok().map(|b| b.to_string())
        }
    }

    unsafe fn extract_cached_element(
        &self,
        el: &IUIAutomationElement,
        hwnd: HWND,
        win_info: &WindowInfo,
        sample: &mut Sample,
    ) -> Option<(UiElement, StoredRef)> {
        unsafe {
            if sample.required(el.CachedIsOffscreen())?.as_bool() {
                return None;
            }
            let ctrl_type = sample.required(el.CachedControlType())?;
            let role = control_type_label(ctrl_type.0);
            let name = control_name(sample.required(el.CachedName())?);

            // Fail-closed password protection: expose ValuePattern ONLY when IsPassword is explicitly false.
            let is_password_flag = sample.optional_bool(el.CachedIsPassword());
            let is_password_prop = match el.GetCachedPropertyValue(access::UIA_IsPasswordPropertyId)
            {
                Ok(v) => bool::try_from(&v).ok(),
                Err(_) => {
                    sample.truncated += 1;
                    None
                }
            };
            let explicitly_not_password =
                is_password_flag == Some(false) && is_password_prop == Some(false);
            let has_value =
                Self::cached_bool(el, access::UIA_IsValuePatternAvailablePropertyId, sample);
            let is_password =
                is_password_flag == Some(true) || (has_value && !explicitly_not_password);
            let mut states = Vec::new();
            let value = if !has_value {
                String::new()
            } else if explicitly_not_password {
                let read = Self::cached_value(el, sample);
                if read.as_deref() == Some("") {
                    states.push("value_empty".into());
                }
                read.unwrap_or_default()
            } else {
                "[PASSWORD]".to_string()
            };

            let has_toggle =
                Self::cached_bool(el, access::UIA_IsTogglePatternAvailablePropertyId, sample);
            let has_control_pattern = has_value || has_toggle;
            if !is_interactive_control(ctrl_type.0)
                && !has_control_pattern
                && name.is_empty()
                && value.is_empty()
            {
                return None;
            }

            let rect = sample.required(el.CachedBoundingRectangle())?;
            let bounds = parse_element_bounds(rect);
            if !should_keep_element(
                ctrl_type.0,
                &name,
                &value,
                bounds.as_ref(),
                has_control_pattern,
            ) {
                return None;
            }

            if is_password {
                states.push("password".to_string());
            }
            if sample.optional_bool(el.CachedIsEnabled()) == Some(false) {
                states.push("disabled".to_string());
            }
            if sample.optional_bool(el.CachedHasKeyboardFocus()) == Some(true) {
                states.push("focused".to_string());
            }

            let mut patterns = Vec::new();
            if Self::cached_bool(el, access::UIA_IsInvokePatternAvailablePropertyId, sample) {
                patterns.push("invoke".to_string());
            }
            if has_value {
                patterns.push("value".to_string());
                if Self::cached_bool(el, access::UIA_ValueIsReadOnlyPropertyId, sample) {
                    states.push("readonly".into());
                }
            }
            if has_toggle {
                patterns.push("toggle".to_string());
                let toggle = sample
                    .required(el.GetCachedPropertyValue(access::UIA_ToggleToggleStatePropertyId))
                    .and_then(|v| i32::try_from(&v).ok());
                states.push(
                    match toggle {
                        Some(0) => "checked=false",
                        Some(1) => "checked=true",
                        Some(2) => "checked=mixed",
                        _ => "checked=unknown",
                    }
                    .into(),
                );
            }
            if Self::cached_bool(
                el,
                access::UIA_IsSelectionItemPatternAvailablePropertyId,
                sample,
            ) {
                patterns.push("select".to_string());
                if let Some(selected) = sample
                    .required(
                        el.GetCachedPropertyValue(access::UIA_SelectionItemIsSelectedPropertyId),
                    )
                    .and_then(|v| bool::try_from(&v).ok())
                {
                    states.push(format!("selected={selected}"));
                }
            }

            let stored = StoredRef {
                hwnd,
                pid: win_info.pid,
                process_create_time: win_info.process_create_time,
                element: el.clone(),
            };
            let ui_el = UiElement {
                previous_ref: String::new(),
                source_ref: String::new(),
                ref_id: String::new(),
                role: role.to_string(),
                name,
                value,
                states,
                bounds,
                window_id: win_info.window_id.clone(),
                changed: false,
                patterns,
            };
            Some((ui_el, stored))
        }
    }
}

pub(super) fn control_name(name: BSTR) -> String {
    name.to_string().trim().to_owned()
}

#[test]
fn failed_identity_reads_are_not_empty_labels() {
    let mut sample = Sample::default();
    assert_eq!(control_name(BSTR::from(" Prepare ")), "Prepare");
    assert_eq!(
        control_name(sample.required(Ok(BSTR::default())).unwrap()),
        ""
    );
    assert_eq!(sample.truncated, 0);
    assert!(
        sample
            .required::<BSTR>(Err(windows::core::Error::empty()))
            .is_none()
    );
    assert_eq!(sample.truncated, 1);
}

fn verify_control(stored: &StoredRef) -> Result<(), HelperError> {
    verify_properties(stored, || Ok(()))
}

pub(super) fn verify_for_dispatch(
    stored: &StoredRef,
    gate: super::Dispatch<'_>,
) -> Result<(), HelperError> {
    verify_properties(stored, || gate.check())
}

// A background control can become foreground between the two COM calls.
fn verify_properties(
    stored: &StoredRef,
    after_read: impl Fn() -> Result<(), HelperError>,
) -> Result<(), HelperError> {
    unsafe {
        let is_offscreen = stored.element.CurrentIsOffscreen();
        after_read()?;
        let is_offscreen = is_offscreen.map_err(|_| {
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
        let is_enabled = stored.element.CurrentIsEnabled();
        after_read()?;
        let is_enabled = is_enabled.map_err(|_| {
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
        Ok(())
    }
}

pub fn query_live_bounds(stored: &StoredRef) -> Result<Bounds, HelperError> {
    verify_control(stored)?;
    unsafe {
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

fn uncertain_action() -> HelperError {
    HelperError::new(
        "uncertain",
        "UIA action was attempted. Verify the result before any further input.",
    )
}

impl StoredRef {
    pub(super) fn invoke_pattern(&self) -> Option<IUIAutomationInvokePattern> {
        unsafe {
            self.element
                .GetCurrentPatternAs(access::UIA_InvokePatternId)
                .ok()
        }
    }

    pub(super) fn toggle_pattern(&self) -> Option<IUIAutomationTogglePattern> {
        unsafe {
            self.element
                .GetCurrentPatternAs(access::UIA_TogglePatternId)
                .ok()
        }
    }

    pub(super) fn value_pattern(&self) -> Option<IUIAutomationValuePattern> {
        unsafe {
            self.element
                .GetCurrentPatternAs(access::UIA_ValuePatternId)
                .ok()
        }
    }
}

pub(super) fn checked(pattern: &IUIAutomationTogglePattern) -> Option<bool> {
    match unsafe { pattern.CurrentToggleState() }.ok()? {
        access::ToggleState_On => Some(true),
        access::ToggleState_Off => Some(false),
        _ => None,
    }
}

/// A missing pattern permits fallback. Once called, a provider may have acted even on error.
pub fn try_uia_invoke(
    stored: &StoredRef,
    gate: super::Dispatch<'_>,
) -> Result<Option<&'static str>, HelperError> {
    if let Some(button) = gate.read(stored.invoke_pattern())? {
        return invoke_provider(gate, "uia_invoke", || unsafe { button.Invoke() });
    }
    if let Some(toggle) = gate.read(stored.toggle_pattern())? {
        return invoke_provider(gate, "uia_toggle", || unsafe { toggle.Toggle() });
    }
    let selection: windows::core::Result<IUIAutomationSelectionItemPattern> = unsafe {
        stored
            .element
            .GetCurrentPatternAs(access::UIA_SelectionItemPatternId)
    };
    let Ok(item) = gate.read(selection)? else {
        return Ok(None);
    };
    invoke_provider(gate, "uia_select", || unsafe { item.Select() })
}

fn invoke_provider(
    gate: super::Dispatch<'_>,
    route: &'static str,
    send: impl FnOnce() -> windows::core::Result<()>,
) -> Result<Option<&'static str>, HelperError> {
    gate.commit(|| send().map(|()| Some(route)).map_err(|_| uncertain_action()))
}

pub fn set_checked(
    stored: &StoredRef,
    desired: bool,
    gate: super::Dispatch<'_>,
) -> Result<&'static str, HelperError> {
    unsafe {
        let toggle = gate.read(stored.toggle_pattern())?.ok_or_else(|| {
            HelperError::new("bad_request", "Control does not support TogglePattern.")
        })?;
        let read = || checked(&toggle);
        let current = gate.read(read())?.ok_or_else(|| {
            HelperError::new(
                "blocked",
                "Cannot safely toggle an unreadable or mixed state.",
            )
        })?;
        if current == desired {
            return Ok("already_checked_state");
        }
        let native = activate_button(stored, None, gate)?;
        if !native {
            gate.commit(|| toggle.Toggle().map_err(|_| uncertain_action()))?;
        }
        if !super::polling::confirm(gate.cancel, std::time::Duration::from_millis(500), || {
            gate.read(read() == Some(desired))
        }) {
            return Err(uncertain_action());
        }
        Ok(if native {
            "native_toggle_verified"
        } else {
            "uia_toggle_verified"
        })
    }
}

fn commit_value(
    gate: super::Dispatch<'_>,
    read_only: Option<bool>,
    set: impl FnOnce() -> windows::core::Result<()>,
) -> Result<(), HelperError> {
    gate.commit(|| match read_only {
        Some(false) => set().map_err(|_| uncertain_action()),
        Some(true) => Err(HelperError::new("blocked", "The target is read-only.")),
        None => Err(HelperError::new(
            "blocked",
            "Cannot verify whether target is read-only (fail-closed).",
        )),
    })
}

#[test]
fn cancellation_during_property_read_prevents_write() {
    let cancel = AtomicBool::new(false);
    let read_property = || {
        cancel.store(true, Ordering::SeqCst);
        Some(false)
    };
    assert!(
        commit_value(super::Dispatch::quiet(&cancel), read_property(), || panic!(
            "unexpected write"
        ))
        .is_err()
    );
}

#[test]
fn hid_text_input_allowlist_blocks_buttons_checkboxes_and_non_text_controls() {
    // Non-text interactive controls must be blocked before any HID click (even if TextPattern is reported).
    for non_text in [
        access::UIA_ButtonControlTypeId.0,
        access::UIA_CheckBoxControlTypeId.0,
        access::UIA_RadioButtonControlTypeId.0,
        access::UIA_HyperlinkControlTypeId.0,
        access::UIA_MenuItemControlTypeId.0,
        access::UIA_TabItemControlTypeId.0,
        access::UIA_SliderControlTypeId.0,
        access::UIA_TextControlTypeId.0,
    ] {
        let err = allow_hid_text_input(Some(non_text), false, None)
            .expect_err("non-text control must be rejected before HID click");
        assert_eq!(err.code, "blocked");
        let err_tp = allow_hid_text_input(Some(non_text), true, None)
            .expect_err("explicit non-text role must stay rejected even with TextPattern");
        assert_eq!(err_tp.code, "blocked");
        let err_vp = allow_hid_text_input(Some(non_text), false, Some(Some(false))).expect_err(
            "explicit non-text role must stay rejected even with writable ValuePattern",
        );
        assert_eq!(err_vp.code, "blocked");
    }

    // Unreadable control type or generic control without TextPattern/ValuePattern fails closed.
    assert_eq!(
        allow_hid_text_input(None, false, None).unwrap_err().code,
        "blocked"
    );
    assert_eq!(
        allow_hid_text_input(Some(access::UIA_PaneControlTypeId.0), false, None)
            .unwrap_err()
            .code,
        "blocked"
    );

    // Select-only ComboBox (no writable ValuePattern) must be blocked before any HID click/focus.
    assert_eq!(
        allow_hid_text_input(Some(access::UIA_ComboBoxControlTypeId.0), false, None)
            .unwrap_err()
            .code,
        "blocked"
    );
    assert_eq!(
        allow_hid_text_input(Some(access::UIA_ComboBoxControlTypeId.0), true, None)
            .unwrap_err()
            .code,
        "blocked"
    );
    assert_eq!(
        allow_hid_text_input(
            Some(access::UIA_ComboBoxControlTypeId.0),
            false,
            Some(Some(true))
        )
        .unwrap_err()
        .code,
        "blocked"
    );

    // Editable text roles, writable ComboBox, and custom editors with TextPattern/writable ValuePattern remain allowed.
    allow_hid_text_input(Some(access::UIA_EditControlTypeId.0), false, None).unwrap();
    allow_hid_text_input(Some(access::UIA_DocumentControlTypeId.0), false, None).unwrap();
    allow_hid_text_input(
        Some(access::UIA_ComboBoxControlTypeId.0),
        false,
        Some(Some(false)),
    )
    .unwrap();
    allow_hid_text_input(Some(access::UIA_CustomControlTypeId.0), true, None).unwrap();
    allow_hid_text_input(
        Some(access::UIA_CustomControlTypeId.0),
        false,
        Some(Some(false)),
    )
    .unwrap();

    // Read-only or unreadable ValuePattern fails closed.
    assert_eq!(
        allow_hid_text_input(
            Some(access::UIA_EditControlTypeId.0),
            false,
            Some(Some(true))
        )
        .unwrap_err()
        .code,
        "blocked"
    );
    assert_eq!(
        allow_hid_text_input(Some(access::UIA_EditControlTypeId.0), false, Some(None))
            .unwrap_err()
            .code,
        "blocked"
    );
}

#[test]
fn type_ref_dispatch_sequence_blocks_select_only_combobox_with_zero_clicks_and_typing() {
    fn simulate_type_ref(
        ctrl_type: i32,
        has_text_pattern: bool,
        value_read_only: Option<Option<bool>>,
    ) -> (Result<&'static str, HelperError>, usize, usize) {
        let mut clicks = 0usize;
        let mut keystrokes = 0usize;
        if let Some(ro) = value_read_only {
            let cancel = AtomicBool::new(false);
            let res = commit_value(super::Dispatch::quiet(&cancel), ro, || Ok(()));
            return (res.map(|()| "uia_value"), clicks, keystrokes);
        }
        if let Err(err) = allow_hid_text_input(Some(ctrl_type), has_text_pattern, None) {
            return (Err(err), clicks, keystrokes);
        }
        clicks += 1;
        keystrokes += 1;
        (Ok("hid"), clicks, keystrokes)
    }

    // Select-only ComboBox (no ValuePattern): blocked before any click or typing.
    let (sel_only, clicks, keys) =
        simulate_type_ref(access::UIA_ComboBoxControlTypeId.0, false, None);
    assert_eq!(sel_only.unwrap_err().code, "blocked");
    assert_eq!((clicks, keys), (0, 0));

    // Read-only ComboBox: blocked with zero clicks and zero typing.
    let (ro_combo, clicks, keys) =
        simulate_type_ref(access::UIA_ComboBoxControlTypeId.0, false, Some(Some(true)));
    assert_eq!(ro_combo.unwrap_err().code, "blocked");
    assert_eq!((clicks, keys), (0, 0));

    // Editable ComboBox with writable ValuePattern: succeeds via uia_value with zero clicks.
    let (rw_combo, clicks, keys) = simulate_type_ref(
        access::UIA_ComboBoxControlTypeId.0,
        false,
        Some(Some(false)),
    );
    assert_eq!(rw_combo.unwrap(), "uia_value");
    assert_eq!((clicks, keys), (0, 0));

    // Editable Edit without ValuePattern: still uses HID fallback cleanly.
    let (hid_edit, clicks, keys) = simulate_type_ref(access::UIA_EditControlTypeId.0, false, None);
    assert_eq!(hid_edit.unwrap(), "hid");
    assert_eq!((clicks, keys), (1, 1));
}

/// Set or append text via UIA ``ValuePattern``.
/// Fail-closed: if ``clear == false`` and existing ``CurrentValue`` cannot be read, returns Err instead of overwriting!
pub fn try_uia_set_value(
    stored: &StoredRef,
    text: &str,
    clear: bool,
    gate: super::Dispatch<'_>,
) -> Result<bool, HelperError> {
    unsafe {
        let Some(vp) = gate.read(stored.value_pattern())? else {
            return Ok(false);
        };
        let target_text = if clear {
            text.to_string()
        } else {
            let existing = gate.read(vp.CurrentValue())?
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
        commit_value(
            gate,
            vp.CurrentIsReadOnly().ok().map(|v| v.as_bool()),
            || vp.SetValue(&bstr),
        )?;
        Ok(true)
    }
}

fn is_text_input_control_type(ctrl_type: i32) -> bool {
    ctrl_type == access::UIA_EditControlTypeId.0 || ctrl_type == access::UIA_DocumentControlTypeId.0
}

fn allow_hid_text_input(
    ctrl_type: Option<i32>,
    has_text_pattern: bool,
    value_read_only: Option<Option<bool>>,
) -> Result<(), HelperError> {
    let Some(ct) = ctrl_type else {
        return Err(HelperError::new(
            "blocked",
            "Cannot verify whether target accepts text input (fail-closed).",
        ));
    };
    let writable_value = match value_read_only {
        Some(Some(false)) => true,
        Some(Some(true)) => return Err(HelperError::new("blocked", "The target is read-only.")),
        Some(None) => {
            return Err(HelperError::new(
                "blocked",
                "Cannot verify whether target is read-only (fail-closed).",
            ));
        }
        None => false,
    };
    let role = control_type_label(ct);
    let allowed = if is_text_input_control_type(ct) {
        true
    } else if ct == access::UIA_ComboBoxControlTypeId.0 {
        writable_value
    } else if role == "control" {
        writable_value || has_text_pattern
    } else {
        false
    };
    if allowed {
        return Ok(());
    }
    let detail = if ct == access::UIA_ComboBoxControlTypeId.0 {
        "ComboBox does not expose a writable ValuePattern; refusing HID typing fallback before clicking. Target an editable child 'edit' control or use 'click' to choose an item."
            .to_string()
    } else {
        format!(
            "Control role '{role}' does not accept text input; refusing HID typing fallback before clicking."
        )
    };
    Err(HelperError::new("blocked", detail))
}

/// Verify live UIA control type / editability before issuing any HID positioning click for `type(ref)`.
pub fn verify_text_input_target(
    stored: &StoredRef,
    gate: super::Dispatch<'_>,
) -> Result<(), HelperError> {
    unsafe {
        let ctrl_type = gate
            .read(stored.element.CurrentControlType())?
            .ok()
            .map(|c| c.0);
        let has_text_pattern = matches!(
            gate.read(
                stored
                    .element
                    .GetCurrentPropertyValue(access::UIA_IsTextPatternAvailablePropertyId)
            )?
            .ok()
            .and_then(|v| bool::try_from(&v).ok()),
            Some(true)
        );
        let value_read_only = match gate.read(stored.value_pattern())? {
            Some(vp) => Some(gate.read(vp.CurrentIsReadOnly())?.ok().map(|v| v.as_bool())),
            None => None,
        };
        allow_hid_text_input(ctrl_type, has_text_pattern, value_read_only)
    }
}

pub fn try_uia_focus(stored: &StoredRef) -> bool {
    unsafe { stored.element.SetFocus().is_ok() }
}

fn parse_element_bounds(rect: windows::Win32::Foundation::RECT) -> Option<Bounds> {
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    (w > 0 && h > 0).then_some(Bounds {
        x: rect.left,
        y: rect.top,
        width: w,
        height: h,
    })
}

/// Keep interactive controls, custom value/toggle controls, and readable non-offscreen `text`
/// labels even with 0x0 bounds so pre-existing controls/labels cannot disappear with `truncated == 0`.
fn should_keep_element(
    ctrl_type: i32,
    name: &str,
    value: &str,
    bounds: Option<&Bounds>,
    has_control_pattern: bool,
) -> bool {
    let is_control = is_interactive_control(ctrl_type) || has_control_pattern;
    if !is_control && name.is_empty() && value.is_empty() {
        return false;
    }
    bounds.is_some() || is_control || ctrl_type == access::UIA_TextControlTypeId.0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HitNodeMeta {
    control_type: i32,
    has_action_pattern: bool,
    keyboard_focusable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HitStep {
    Target,
    Descendant(HitNodeMeta),
    ComboEditor,
    Unreadable,
}

/// Only Win32 can attest that this is the component's own editable field.
fn is_native_combo_editor(combo: &IUIAutomationElement, edit: &IUIAutomationElement) -> bool {
    use windows::Win32::UI::Controls::{COMBOBOXINFO, GetComboBoxInfo};
    unsafe {
        let (Ok(parent), Ok(child)) = (
            combo.CurrentNativeWindowHandle(),
            edit.CurrentNativeWindowHandle(),
        ) else {
            return false;
        };
        let mut info = COMBOBOXINFO {
            cbSize: std::mem::size_of::<COMBOBOXINFO>() as u32,
            ..Default::default()
        };
        !parent.0.is_null()
            && !child.0.is_null()
            && GetComboBoxInfo(parent, &mut info).is_ok()
            && info.hwndCombo == parent
            && info.hwndItem == child
            && matches!(action_pattern(edit, false), Some(false))
    }
}

fn is_independent_actionable_child(child: HitNodeMeta) -> bool {
    is_interactive_control(child.control_type)
        || child.control_type == access::UIA_ScrollBarControlTypeId.0
        || child.has_action_pattern
        || child.keyboard_focusable
}

fn verify_hit_path(
    target_control_type: Option<i32>,
    max_hops: usize,
    x: i32,
    y: i32,
    mut next_step: impl FnMut(usize) -> Option<HitStep>,
) -> Result<(), HelperError> {
    for hop in 0..=max_hops {
        let Some(step) = next_step(hop) else {
            break;
        };
        match step {
            HitStep::Target => return Ok(()),
            HitStep::ComboEditor => {
                if target_control_type == Some(access::UIA_ComboBoxControlTypeId.0)
                    && hop < max_hops
                    && matches!(next_step(hop + 1), Some(HitStep::Target))
                {
                    return Ok(());
                }
                break;
            }
            HitStep::Unreadable => {
                return Err(HelperError::new(
                    "stale_ref",
                    format!(
                        "Cannot verify UI element metadata along hit path at ({x},{y}) (fail-closed)."
                    ),
                ));
            }
            HitStep::Descendant(meta) => {
                if is_independent_actionable_child(meta) {
                    return Err(HelperError::new(
                        "stale_ref",
                        format!(
                            "Point ({x},{y}) hits an independent actionable child control rather than the target control. Target the child directly or observe again."
                        ),
                    ));
                }
            }
        }
    }
    Err(HelperError::new(
        "stale_ref",
        format!("Control moved or another control now occupies ({x},{y}). Observe again."),
    ))
}

unsafe fn read_hit_node_meta(el: &IUIAutomationElement) -> Option<HitNodeMeta> {
    unsafe {
        let control_type = el.CurrentControlType().ok()?.0;
        let keyboard_focusable = el.CurrentIsKeyboardFocusable().ok()?.as_bool();
        let has_action_pattern = action_pattern(el, true)?;
        Some(HitNodeMeta {
            control_type,
            has_action_pattern,
            keyboard_focusable,
        })
    }
}

fn action_pattern(el: &IUIAutomationElement, include_value: bool) -> Option<bool> {
    for property in [
        access::UIA_IsInvokePatternAvailablePropertyId,
        access::UIA_IsTogglePatternAvailablePropertyId,
        access::UIA_IsSelectionItemPatternAvailablePropertyId,
        access::UIA_IsRangeValuePatternAvailablePropertyId,
        access::UIA_IsExpandCollapsePatternAvailablePropertyId,
        access::UIA_IsValuePatternAvailablePropertyId,
    ] {
        if !include_value && property == access::UIA_IsValuePatternAvailablePropertyId {
            continue;
        }
        let value = unsafe { el.GetCurrentPropertyValue(property) }.ok()?;
        if bool::try_from(&value).ok()? {
            return Some(true);
        }
    }
    Some(false)
}

fn is_interactive_control(id: i32) -> bool {
    matches!(
        id,
        x if x == access::UIA_ButtonControlTypeId.0
            || x == access::UIA_EditControlTypeId.0
            || x == access::UIA_CheckBoxControlTypeId.0
            || x == access::UIA_ComboBoxControlTypeId.0
            || x == access::UIA_HyperlinkControlTypeId.0
            || x == access::UIA_ListItemControlTypeId.0
            || x == access::UIA_MenuItemControlTypeId.0
            || x == access::UIA_RadioButtonControlTypeId.0
            || x == access::UIA_SliderControlTypeId.0
            || x == access::UIA_TabItemControlTypeId.0
            || x == access::UIA_TreeItemControlTypeId.0
            || x == access::UIA_DocumentControlTypeId.0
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
        && ctrl_type != access::UIA_TextControlTypeId.0
        && ctrl_type != access::UIA_WindowControlTypeId.0
}

pub(super) fn control_type_label(id: i32) -> &'static str {
    match id {
        x if x == access::UIA_ButtonControlTypeId.0 => "button",
        x if x == access::UIA_EditControlTypeId.0 => "edit",
        x if x == access::UIA_CheckBoxControlTypeId.0 => "checkbox",
        x if x == access::UIA_ComboBoxControlTypeId.0 => "combobox",
        x if x == access::UIA_HyperlinkControlTypeId.0 => "link",
        x if x == access::UIA_ListItemControlTypeId.0 => "listitem",
        x if x == access::UIA_MenuItemControlTypeId.0 => "menuitem",
        x if x == access::UIA_RadioButtonControlTypeId.0 => "radio",
        x if x == access::UIA_SliderControlTypeId.0 => "slider",
        x if x == access::UIA_TabItemControlTypeId.0 => "tab",
        x if x == access::UIA_TreeItemControlTypeId.0 => "treeitem",
        x if x == access::UIA_DocumentControlTypeId.0 => "document",
        x if x == access::UIA_TextControlTypeId.0 => "text",
        x if x == access::UIA_WindowControlTypeId.0 => "window",
        _ => "control",
    }
}

pub(super) fn focused_child(field: &StoredRef, target: &WindowInfo) -> Option<HWND> {
    use super::windows_util::{
        foreground_hwnd, foreground_root_matches, parse_window_token, verify_window_identity,
    };
    let (root, pid, created) = parse_window_token(&target.window_id)?;
    let child = unsafe { field.element.CurrentNativeWindowHandle() }.ok()?;
    (field.hwnd == root
        && child != root
        && foreground_hwnd() == Some(child)
        && foreground_root_matches(root)
        && has_keyboard_focus(field)
        && verify_window_identity(root, pid, created)
        && verify_window_identity(child, pid, created)
        && verify_control(field).is_ok())
    .then_some(child)
}

fn commit_button(
    kind: i32,
    push: bool,
    gate: super::Dispatch<'_>,
    verify: impl FnOnce() -> Result<(), HelperError>,
    click: impl FnOnce() -> Result<bool, HelperError>,
) -> Result<bool, HelperError> {
    use windows::Win32::UI::WindowsAndMessaging::{
        BS_AUTOCHECKBOX, BS_DEFPUSHBUTTON, BS_PUSHBUTTON,
    };
    let supported = if push {
        matches!(kind, BS_PUSHBUTTON | BS_DEFPUSHBUTTON)
    } else {
        kind == BS_AUTOCHECKBOX
    };
    if !supported {
        return Ok(false);
    }
    verify()?;
    gate.commit(click)
}

#[test]
fn cancelled_native_control_check_never_clicks() {
    use windows::Win32::UI::WindowsAndMessaging::{BS_AUTOCHECKBOX, BS_PUSHBUTTON};
    for (kind, push) in [(BS_PUSHBUTTON, true), (BS_AUTOCHECKBOX, false)] {
        let cancel = AtomicBool::new(false);
        let mut clicks = 0;
        let result = commit_button(
            kind,
            push,
            super::Dispatch::quiet(&cancel),
            || {
                cancel.store(true, Ordering::SeqCst);
                Ok(())
            },
            || {
                clicks += 1;
                Ok(true)
            },
        );
        assert!(result.is_err());
        assert_eq!(clicks, 0, "kind={kind}");
    }
}

/// Some Win32 UIA proxies synthesize desktop input for Invoke. Use the native
/// button message for standard push buttons or automatic checkboxes only.
pub(super) fn activate_button(
    stored: &StoredRef,
    push_name: Option<&str>,
    gate: super::Dispatch<'_>,
) -> Result<bool, HelperError> {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        BM_CLICK, BS_TYPEMASK, GA_ROOT, GWL_STYLE, GetAncestor, GetClassNameW, GetWindowLongW,
        SMTO_ABORTIFHUNG, SMTO_BLOCK, SendMessageTimeoutW,
    };
    unsafe {
        let el = &stored.element;
        let Ok(hwnd) = gate.read(el.CachedNativeWindowHandle())? else {
            return Ok(false);
        };
        if hwnd.0.is_null() || hwnd == stored.hwnd {
            return Ok(false);
        }
        let mut buf = [0u16; 32];
        let len = GetClassNameW(hwnd, &mut buf);
        let kind = GetWindowLongW(hwnd, GWL_STYLE) & BS_TYPEMASK;
        if len <= 0
            || !String::from_utf16_lossy(&buf[..len as usize]).eq_ignore_ascii_case("button")
        {
            return Ok(false);
        }
        commit_button(
            kind,
            push_name.is_some(),
            gate,
            || {
                let name_matches = match push_name {
                    Some(name) => {
                        !name.is_empty() && gate.name_matches(name, || el.CurrentName())?
                    }
                    None => true,
                };
                if !name_matches
                    || !gate
                        .read(el.CurrentNativeWindowHandle())?
                        .is_ok_and(|id| id == hwnd)
                    || GetAncestor(hwnd, GA_ROOT) != stored.hwnd
                    || !super::windows_util::verify_window_identity(
                        hwnd,
                        stored.pid,
                        stored.process_create_time,
                    )
                {
                    return Err(HelperError::new(
                        "blocked",
                        "Cannot verify the native button before activation.",
                    ));
                }
                verify_for_dispatch(stored, gate)
            },
            || {
                if SendMessageTimeoutW(
                    hwnd,
                    BM_CLICK,
                    WPARAM(0),
                    LPARAM(0),
                    SMTO_ABORTIFHUNG | SMTO_BLOCK,
                    1000,
                    None,
                )
                .0 == 0
                {
                    return Err(uncertain_action());
                }
                Ok(true)
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::Accessibility::{
        UIA_CustomControlTypeId, UIA_GroupControlTypeId, UIA_PaneControlTypeId,
    };

    #[test]
    fn cached_property_com_errors_increment_truncated_while_empty_values_do_not() {
        use windows::Win32::Foundation::{BOOL, RECT};
        use windows::core::VARIANT;

        let mut sample = Sample::default();
        assert_eq!(sample.optional_bool(Ok(BOOL(0))), Some(false));
        assert_eq!(sample.optional_bool(Ok(BOOL(1))), Some(true));
        assert!(!sample.cached_bool_prop(Ok(VARIANT::default())));
        assert!(!sample.cached_bool_prop(Ok(VARIANT::from(false))));
        assert!(sample.cached_bool_prop(Ok(VARIANT::from(true))));
        assert_eq!(sample.required(Ok(RECT::default())), Some(RECT::default()));
        assert_eq!(sample.truncated, 0);

        assert_eq!(
            sample.optional_bool(Err(windows::core::Error::empty())),
            None
        );
        assert_eq!(sample.truncated, 1);
        assert!(!sample.cached_bool_prop(Err(windows::core::Error::empty())));
        assert_eq!(sample.truncated, 2);
        assert!(
            sample
                .required::<RECT>(Err(windows::core::Error::empty()))
                .is_none()
        );
        assert_eq!(sample.truncated, 3);
    }

    #[test]
    fn zero_size_text_labels_are_retained_and_bounds_com_errors_mark_sample_incomplete() {
        use windows::Win32::Foundation::RECT;

        let empty_rect = RECT {
            left: 10,
            top: 20,
            right: 10,
            bottom: 20,
        };
        assert_eq!(parse_element_bounds(empty_rect), None);
        let sized_rect = RECT {
            left: 10,
            top: 20,
            right: 130,
            bottom: 44,
        };
        let sized = parse_element_bounds(sized_rect).expect("positive rect yields bounds");

        // 1. Bounds COM read failure increments sample.truncated so callers fail closed.
        let mut failed_sample = Sample::default();
        assert!(
            failed_sample
                .required::<RECT>(Err(windows::core::Error::empty()))
                .is_none()
        );
        assert_eq!(failed_sample.truncated, 1);

        // 2. Zero-size readable static text label is retained with bounds=None (sample stays complete).
        assert!(should_keep_element(
            access::UIA_TextControlTypeId.0,
            "Submitted 42",
            "",
            None,
            false,
        ));
        // Empty text label is still dropped.
        assert!(!should_keep_element(
            access::UIA_TextControlTypeId.0,
            "",
            "",
            None,
            false,
        ));
        // Zero-size non-interactive generic control without patterns is still dropped, while sized one is kept.
        assert!(!should_keep_element(
            UIA_PaneControlTypeId.0,
            "Hidden Container",
            "",
            None,
            false,
        ));
        assert!(should_keep_element(
            UIA_PaneControlTypeId.0,
            "Visible Container",
            "",
            Some(&sized),
            false,
        ));
        // Zero-size custom controls with ValuePattern or TogglePattern remain retained (named or unnamed).
        assert!(should_keep_element(
            UIA_CustomControlTypeId.0,
            "Custom Switch",
            "",
            None,
            true,
        ));
        assert!(should_keep_element(
            UIA_CustomControlTypeId.0,
            "",
            "",
            None,
            true,
        ));
        // Zero-size interactive controls remain retained.
        assert!(should_keep_element(
            access::UIA_ButtonControlTypeId.0,
            "Submit",
            "",
            None,
            false,
        ));
    }

    #[test]
    fn commit_value_fails_closed_when_readonly_unreadable() {
        let cancel = AtomicBool::new(false);
        let err = commit_value(super::super::Dispatch::quiet(&cancel), None, || {
            panic!("must not write on unreadable readonly")
        })
        .unwrap_err();
        assert_eq!(err.code, "blocked");
        let ro_err = commit_value(super::super::Dispatch::quiet(&cancel), Some(true), || {
            panic!("must not write readonly")
        })
        .unwrap_err();
        assert_eq!(ro_err.code, "blocked");
        let mut wrote = false;
        commit_value(super::super::Dispatch::quiet(&cancel), Some(false), || {
            wrote = true;
            Ok(())
        })
        .unwrap();
        assert!(wrote);
    }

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
            access::UIA_DocumentControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            access::UIA_ButtonControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            access::UIA_EditControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            access::UIA_ListItemControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            access::UIA_TextControlTypeId.0,
            false,
            false,
            true
        ));
        assert!(!is_structural_wrapper(
            access::UIA_WindowControlTypeId.0,
            false,
            false,
            true
        ));
    }

    #[test]
    fn verify_hit_path_accepts_direct_and_decorative_descendants_but_rejects_actionable_children_and_siblings()
     {
        let decorative_text = HitNodeMeta {
            control_type: access::UIA_TextControlTypeId.0,
            has_action_pattern: false,
            keyboard_focusable: false,
        };
        let decorative_group = HitNodeMeta {
            control_type: UIA_GroupControlTypeId.0,
            has_action_pattern: false,
            keyboard_focusable: false,
        };
        let child_button = HitNodeMeta {
            control_type: access::UIA_ButtonControlTypeId.0,
            has_action_pattern: true,
            keyboard_focusable: true,
        };
        let custom_invoke_group = HitNodeMeta {
            control_type: UIA_GroupControlTypeId.0,
            has_action_pattern: true,
            keyboard_focusable: false,
        };
        let custom_focusable_pane = HitNodeMeta {
            control_type: UIA_PaneControlTypeId.0,
            has_action_pattern: false,
            keyboard_focusable: true,
        };
        let combo_edit = HitNodeMeta {
            control_type: access::UIA_EditControlTypeId.0,
            has_action_pattern: true,
            keyboard_focusable: true,
        };

        let run_path = |target_type: Option<i32>, steps: &[HitStep]| {
            verify_hit_path(target_type, 24, 150, 200, |hop| steps.get(hop).copied())
        };

        // 1. Direct hit on target container -> Ok.
        assert!(
            run_path(
                Some(access::UIA_DocumentControlTypeId.0),
                &[HitStep::Target]
            )
            .is_ok()
        );

        // 2. Purely decorative Text/Group child inside Button or Document -> Ok.
        assert!(
            run_path(
                Some(access::UIA_ButtonControlTypeId.0),
                &[
                    HitStep::Descendant(decorative_text),
                    HitStep::Descendant(decorative_group),
                    HitStep::Target,
                ],
            )
            .is_ok()
        );

        // 3. Independent actionable child Button (directly or via its inner Text label) inside Document -> Err(stale_ref).
        for path in [
            vec![HitStep::Descendant(child_button), HitStep::Target],
            vec![
                HitStep::Descendant(HitNodeMeta {
                    control_type: access::UIA_ScrollBarControlTypeId.0,
                    ..decorative_group
                }),
                HitStep::Target,
            ],
            vec![
                HitStep::Descendant(decorative_text),
                HitStep::Descendant(child_button),
                HitStep::Target,
            ],
            vec![HitStep::Descendant(custom_invoke_group), HitStep::Target],
            vec![HitStep::Descendant(custom_focusable_pane), HitStep::Target],
            vec![HitStep::Unreadable, HitStep::Target],
        ] {
            let mut clicks = 0usize;
            let res = run_path(Some(access::UIA_DocumentControlTypeId.0), &path);
            if res.is_ok() {
                clicks += 1;
            }
            assert_eq!(clicks, 0);
            assert_eq!(res.unwrap_err().code, "stale_ref");
        }

        for edit in [HitStep::Descendant(combo_edit), HitStep::ComboEditor] {
            let path = [edit, HitStep::Descendant(decorative_group), HitStep::Target];
            assert!(run_path(Some(access::UIA_ComboBoxControlTypeId.0), &path).is_err());
        }
        assert!(
            run_path(
                Some(access::UIA_ComboBoxControlTypeId.0),
                &[HitStep::Descendant(combo_edit), HitStep::Target]
            )
            .is_err()
        );

        // 4. Win32 ComboBox intrinsic child Edit -> Ok when reaching ComboBox, Err when Edit is unrelated.
        assert!(
            run_path(
                Some(access::UIA_ComboBoxControlTypeId.0),
                &[HitStep::ComboEditor, HitStep::Target],
            )
            .is_ok()
        );
        assert_eq!(
            run_path(
                Some(access::UIA_DocumentControlTypeId.0),
                &[HitStep::Descendant(combo_edit), HitStep::Target],
            )
            .unwrap_err()
            .code,
            "stale_ref"
        );

        // 5. Unrelated sibling / desktop (never reaches Target) -> Err(stale_ref) with 0 clicks.
        let mut sibling_clicks = 0usize;
        let sibling_res = run_path(
            Some(access::UIA_ButtonControlTypeId.0),
            &[
                HitStep::Descendant(decorative_text),
                HitStep::Descendant(decorative_group),
            ],
        );
        if sibling_res.is_ok() {
            sibling_clicks += 1;
        }
        assert_eq!(sibling_clicks, 0);
        assert_eq!(sibling_res.unwrap_err().code, "stale_ref");
    }
}

#[test]
fn transient_foreground_between_provider_reads_revokes_write_and_submit() {
    use std::cell::Cell;
    let cancel = AtomicBool::new(false);
    for exposed in [false, true] {
        for submit in [false, true] {
            let input = super::input::InputController::new();
            let foreground = Cell::new(false);
            let changed = Cell::new(false);
            let gate = super::Dispatch {
                cancel: &cancel,
                activity: &|| {
                    if input.watch(foreground.get()) && changed.get() {
                        return Err(HelperError::new("human_takeover", "physical input"));
                    }
                    Ok(())
                },
            };
            gate.check().unwrap();
            let mut field = String::from("draft");
            let original = gate
                .read({
                    foreground.set(exposed);
                    field.clone()
                })
                .unwrap();
            foreground.set(false);
            changed.set(true);
            field.push_str("+human");
            let mut calls = 0;
            let result = if submit {
                super::guards::commit_guarded(gate, true, || {
                    calls += 1;
                    Ok(())
                })
            } else {
                commit_value(gate, Some(false), || {
                    calls += 1;
                    field = format!("{original}+agent");
                    Ok(())
                })
            };
            assert_eq!(calls, usize::from(!exposed));
            if exposed {
                assert_eq!(result.unwrap_err().code, "human_takeover");
                assert_eq!(field, "draft+human");
            } else {
                result.unwrap();
            }
        }
    }
}

#[test]
fn activity_during_final_property_read_revokes_ui_actions() {
    use std::cell::Cell;
    let cancel = AtomicBool::new(false);
    for foreground in [true, false] {
        let changed = Cell::new(false);
        let check = || {
            if foreground && changed.get() {
                Err(HelperError::new("human_takeover", "physical input"))
            } else {
                Ok(())
            }
        };
        let gate = super::Dispatch {
            cancel: &cancel,
            activity: &check,
        };
        let mut field = String::from("draft");
        let planned = format!("{field}+agent");
        let mut writes = 0;
        let result = commit_value(
            gate,
            {
                field.push_str("+human");
                changed.set(true);
                Some(false)
            },
            || {
                writes += 1;
                field = planned;
                Ok(())
            },
        );
        if foreground {
            assert_eq!(result.unwrap_err().code, "human_takeover");
            assert_eq!(field, "draft+human");
        } else {
            result.unwrap();
        }
        assert_eq!(writes, usize::from(!foreground));
        changed.set(false);
        let mut calls = 0;
        let result = super::guards::commit_guarded(
            gate,
            {
                changed.set(true);
                true
            },
            || {
                calls += 1;
                Ok(())
            },
        );
        if foreground {
            assert_eq!(result.unwrap_err().code, "human_takeover");
        } else {
            result.unwrap();
        }
        assert_eq!(calls, usize::from(!foreground));
        for route in ["uia_invoke", "uia_toggle", "uia_select"] {
            let mut dispatched = false;
            let result = invoke_provider(gate, route, || {
                dispatched = true;
                Ok(())
            });
            assert_eq!(dispatched, !foreground);
            if foreground {
                assert_eq!(result.unwrap_err().code, "human_takeover");
            } else {
                assert_eq!(result.unwrap(), Some(route));
            }
        }
    }
}
