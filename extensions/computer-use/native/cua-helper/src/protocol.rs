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
    pub fn to_wire_json(&self) -> Value {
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
    }
}

#[derive(Debug, Clone, Default)]
pub struct DesktopState {
    pub platform: String,
    pub display: DisplayInfo,
    pub active_window: Option<WindowInfo>,
    pub windows: Vec<WindowInfo>,
    pub elements: Vec<UiElement>,
    pub truncated_elements: usize,
    pub observation_notes: Vec<String>,
    pub permission_ok: bool,
    pub permission_hint: String,
}

impl DesktopState {
    pub fn to_wire_json(&self) -> Value {
        serde_json::json!({
            "platform": self.platform,
            "display": self.display,
            "active_window": self.active_window,
            "windows": self.windows,
            "elements": self.elements.iter().map(UiElement::to_wire_json).collect::<Vec<_>>(),
            "truncated_elements": self.truncated_elements,
            "observation_notes": self.observation_notes,
            "permission_ok": self.permission_ok,
            "permission_hint": self.permission_hint,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ScreenshotPayload {
    pub data_base64: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub origin_x: i32,
    pub origin_y: i32,
}

#[derive(Debug, Default, Deserialize)]
pub struct HelloParams {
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
pub struct ObserveParams {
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
pub struct StepInput {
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
pub struct ActParams {
    pub steps: Vec<StepInput>,
    #[serde(default)]
    pub block_system_input: bool,
    #[serde(default)]
    pub allow_elevated: bool,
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
pub struct ClipboardParams {
    pub action: String,
    #[serde(default)]
    pub text: String,
}

#[derive(Debug, Deserialize)]
pub struct WaitParams {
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
