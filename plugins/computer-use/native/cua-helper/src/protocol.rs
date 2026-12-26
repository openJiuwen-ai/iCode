// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Deserialize)]
pub struct RpcRequest {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct RpcError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct RpcResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl RpcResponse {
    pub fn ok(id: u64, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: u64, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(RpcError {
                code: code.into(),
                message: message.into(),
            }),
        }
    }
}

#[derive(Debug, Clone)]
pub struct HelperError {
    pub code: String,
    pub message: String,
}

impl HelperError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DisplayInfo {
    pub width: i32,
    pub height: i32,
    pub scale_factor: f64,
    pub virtual_left: i32,
    pub virtual_top: i32,
    pub virtual_width: i32,
    pub virtual_height: i32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WindowInfo {
    #[cfg(windows)]
    #[serde(skip)]
    pub dpi: u32,
    pub window_id: String,
    pub app_id: String,
    pub pid: u32,
    pub title: String,
    pub process_name: String,
    pub process_create_time: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Bounds>,
    pub is_active: bool,
    pub is_minimized: bool,
    pub is_elevated: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UiElement {
    #[serde(skip)]
    pub previous_ref: String,
    #[serde(default)]
    pub source_ref: String,
    pub ref_id: String,
    pub role: String,
    pub name: String,
    pub value: String,
    pub states: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Bounds>,
    pub window_id: String,
    pub changed: bool,
    pub patterns: Vec<String>,
}

impl UiElement {
    // Reuse display data only. Every element still has a fresh native object and ref.
    #[cfg(any(windows, test))]
    pub fn same_content(&self, old: &Self) -> bool {
        self.window_id == old.window_id
            && self.role == old.role
            && self.name == old.name
            && self.value == old.value
            && self.states == old.states
            && self.patterns == old.patterns
            && self.bounds == old.bounds
    }

    pub fn to_wire_json(&self) -> Value {
        let mut row = if !self.previous_ref.is_empty() {
            serde_json::json!({"ref":self.ref_id,"from":self.previous_ref})
        } else {
            serde_json::json!({
                "ref": self.ref_id,
                "role": self.role,
                "name": self.name,
                "value": self.value,
                "states": self.states,
                "bounds": self.bounds,
                "window_id": self.window_id,
                "changed": self.changed,
                "patterns": self.patterns,
            })
        };
        if !self.source_ref.is_empty() {
            row["source_ref"] = Value::String(self.source_ref.clone());
        }
        row
    }
}

#[derive(Debug, Clone, Default)]
pub struct DesktopState {
    pub refresh: String,
    pub local_refresh: bool,
    pub platform: String,
    pub display: DisplayInfo,
    pub active_window: Option<WindowInfo>,
    pub target_window_id: String,
    pub windows: Vec<WindowInfo>,
    pub elements: Vec<UiElement>,
    pub truncated_elements: usize,
    pub observation_notes: Vec<String>,
    pub permission_ok: bool,
    pub permission_hint: String,
}

impl DesktopState {
    pub fn to_wire_json(&self) -> Value {
        let mut obj = serde_json::json!({
            "platform": self.platform,
            "refresh":self.refresh,
            "display": self.display,
            "active_window": self.active_window,
            "target_window_id": self.target_window_id,
            "windows": self.windows,
            "elements": self.elements.iter().map(UiElement::to_wire_json).collect::<Vec<_>>(),
            "truncated_elements": self.truncated_elements,
            "observation_notes": self.observation_notes,
            "permission_ok": self.permission_ok,
            "permission_hint": self.permission_hint,
        });
        if self.local_refresh {
            obj["local_refresh"] = Value::Bool(true);
        }
        obj
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ScreenshotPayload {
    pub capture_ms: u64,
    pub encode_ms: u64,
    pub zoom: u32,
    pub data_base64: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub origin_x: i32,
    pub origin_y: i32,
}

#[derive(Debug, Default, Deserialize)]
// The non-Windows stub deserializes the same requests without consuming desktop fields.
#[cfg_attr(not(windows), expect(dead_code))]
pub struct HelloParams {
    #[serde(default)]
    pub local_refresh: bool,
    #[serde(default)]
    pub allow_elevated: bool,
    #[serde(default)]
    pub allow_agent_host: bool,
    #[serde(default)]
    pub blocked_apps: Vec<String>,
    #[serde(default)]
    pub allowed_apps: Vec<String>,
    #[serde(default)]
    pub blocked_hotkeys: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(not(windows), expect(dead_code))]
pub struct ObserveParams {
    #[serde(default)]
    pub follow_up: bool,
    pub region: Option<Bounds>,
    #[serde(default = "default_observe_mode")]
    pub mode: String,
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub window_id: String,
    #[serde(default = "default_max_depth")]
    pub max_depth: usize,
    #[serde(default = "default_max_elements")]
    pub max_elements: usize,
}

pub const DEFAULT_UIA_DEPTH: usize = 14;
#[cfg(windows)]
pub const MAX_UIA_DEPTH: usize = 24;

fn default_observe_mode() -> String {
    "both".to_string()
}
fn default_max_depth() -> usize {
    DEFAULT_UIA_DEPTH
}
fn default_max_elements() -> usize {
    120
}

#[derive(Debug, Deserialize)]
#[cfg_attr(not(windows), expect(dead_code))]
pub struct LiveGuard {
    pub name: Option<String>,
    pub reference: String,
    pub value: Option<String>,
    pub checked: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(not(windows), expect(dead_code))]
pub struct StepInput {
    #[serde(default)]
    pub new_role: String,
    #[serde(default)]
    pub new_name: String,
    #[serde(default)]
    pub checkpoint: bool,
    #[serde(default)]
    pub guards: Vec<LiveGuard>,
    #[serde(default)]
    pub expected_name: String,
    #[serde(default)]
    pub match_role: String,
    pub op: String,
    #[serde(default, rename = "ref")]
    pub ref_id: String,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub to_x: Option<f64>,
    pub to_y: Option<f64>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub key: String,
    #[serde(default = "default_direction")]
    pub direction: String,
    #[serde(default = "default_amount")]
    pub amount: i32,
    #[serde(default)]
    pub clear: bool,
    pub checked: Option<bool>,
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub window_id: String,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_direction() -> String {
    "down".to_string()
}
fn default_amount() -> i32 {
    3
}
fn default_timeout_ms() -> u64 {
    500
}

#[derive(Debug, Deserialize)]
#[cfg_attr(not(windows), expect(dead_code))]
pub struct ActParams {
    #[serde(default)]
    pub track_refs: Vec<String>,
    #[serde(default)]
    pub delta_base: String,
    pub steps: Vec<StepInput>,
    #[serde(default)]
    pub block_system_input: bool,
    #[serde(default)]
    pub semantic_continuation: bool,
    #[serde(default)]
    pub allow_elevated: bool,
    #[serde(default)]
    pub require_full_refresh: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StepReport {
    pub index: usize,
    pub op: String,
    pub status: String,
    pub target: String,
    pub detail: String,
    pub error_code: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(not(windows), expect(dead_code))]
pub struct AppParams {
    pub action: String,
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub window_id: String,
    #[serde(default)]
    pub app_name: String,
    #[serde(default)]
    pub allow_elevated: bool,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(not(windows), expect(dead_code))]
pub struct ClipboardParams {
    pub action: String,
    #[serde(default)]
    pub text: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(not(windows), expect(dead_code))]
pub struct WaitParams {
    #[serde(default)]
    pub match_role: String,
    #[serde(default = "default_wait_until")]
    pub until: String,
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub window_id: String,
    #[serde(default)]
    pub text: String,
    #[serde(default = "default_wait_timeout")]
    pub timeout_ms: u64,
}

fn default_wait_until() -> String {
    "delay".to_string()
}
fn default_wait_timeout() -> u64 {
    5000
}

#[cfg(test)]
mod delta_tests {
    use super::*;

    #[test]
    fn display_reuse_checks_state_bounds_and_patterns_and_keeps_new_ref() {
        let old = UiElement {
            ref_id: "e1".into(),
            window_id: "w".into(),
            ..Default::default()
        };
        let mut next = UiElement {
            ref_id: "e2".into(),
            ..old.clone()
        };
        assert!(next.same_content(&old));
        next.states.push("checked=false".into());
        assert!(!next.same_content(&old));
        next.states.clear();
        next.bounds = Some(Bounds::default());
        assert!(!next.same_content(&old));
        next.bounds = None;
        next.patterns.push("value".into());
        assert!(!next.same_content(&old));
        next.patterns.clear();
        next.previous_ref = old.ref_id;
        assert_eq!(
            next.to_wire_json(),
            serde_json::json!({"ref":"e2","from":"e1"})
        );
    }

    #[test]
    fn desktop_state_serializes_local_refresh_only_when_true_and_act_params_defaults_full_refresh()
    {
        let full = DesktopState {
            refresh: "full:2".into(),
            ..Default::default()
        };
        let full_wire = full.to_wire_json();
        assert!(
            full_wire.get("local_refresh").is_none(),
            "full refresh must omit local_refresh flag"
        );

        let local = DesktopState {
            refresh: "local:1/2 events=1".into(),
            local_refresh: true,
            ..Default::default()
        };
        let local_wire = local.to_wire_json();
        assert_eq!(local_wire.get("local_refresh"), Some(&Value::Bool(true)));

        let default_act: ActParams =
            serde_json::from_value(serde_json::json!({"steps": []})).expect("parse default act");
        assert!(!default_act.require_full_refresh);

        let strict_act: ActParams = serde_json::from_value(serde_json::json!({
            "steps": [],
            "require_full_refresh": true
        }))
        .expect("parse strict act");
        assert!(strict_act.require_full_refresh);
    }
}
