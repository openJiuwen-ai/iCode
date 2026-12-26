// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use crate::protocol::{
    ActParams, AppParams, ClipboardParams, DesktopState, HelloParams, HelperError, ObserveParams,
    ScreenshotPayload, StepReport, WaitParams, WindowInfo,
};

#[cfg(not(windows))]
mod stub;
#[cfg(windows)]
mod win;

#[cfg(not(windows))]
pub use stub::PlatformBackend;
#[cfg(windows)]
pub use win::PlatformBackend;

pub struct ObserveResult {
    pub state: DesktopState,
    pub screenshot: Option<ScreenshotPayload>,
}

pub struct ActResult {
    pub state: DesktopState,
    pub steps: Vec<StepReport>,
    pub stop_reason: String,
    pub warning: String,
    pub total_steps: usize,
}

pub struct AppActionResult {
    pub state: DesktopState,
    pub warning: String,
}

pub struct ClipboardResult {
    pub text: String,
    pub truncated: bool,
}

pub trait DesktopPlatform {
    fn hello(&mut self, params: &HelloParams) -> Result<DesktopState, HelperError>;
    fn list_apps(&mut self) -> Result<(DesktopState, Vec<WindowInfo>), HelperError>;
    fn observe(
        &mut self,
        params: &ObserveParams,
        cancel: &Arc<AtomicBool>,
    ) -> Result<ObserveResult, HelperError>;
    fn act(
        &mut self,
        params: &ActParams,
        cancel: &Arc<AtomicBool>,
    ) -> Result<ActResult, HelperError>;
    fn app(
        &mut self,
        params: &AppParams,
        cancel: &AtomicBool,
    ) -> Result<AppActionResult, HelperError>;
    fn clipboard(
        &mut self,
        params: &ClipboardParams,
        cancel: &AtomicBool,
    ) -> Result<ClipboardResult, HelperError>;
    fn wait(
        &mut self,
        params: &WaitParams,
        cancel: &Arc<AtomicBool>,
    ) -> Result<AppActionResult, HelperError>;
    fn release_held_inputs(&mut self) -> Result<(), HelperError>;
}
