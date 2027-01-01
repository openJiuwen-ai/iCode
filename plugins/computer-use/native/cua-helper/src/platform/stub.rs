// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use crate::platform::{
    ActResult, AppActionResult, ClipboardResult, DesktopPlatform, ObserveResult,
};
use crate::protocol::{
    ActParams, AppParams, ClipboardParams, DesktopState, DisplayInfo, HelloParams, HelperError,
    ObserveParams, WaitParams, WindowInfo,
};

pub struct PlatformBackend;

impl PlatformBackend {
    pub fn new() -> Result<Self, HelperError> {
        Ok(Self)
    }

    fn unsupported() -> HelperError {
        HelperError::new(
            "unavailable",
            "This native helper binary was compiled for a non-Windows target without platform bindings wired yet.",
        )
    }
}

impl DesktopPlatform for PlatformBackend {
    fn hello(&mut self, _params: &HelloParams) -> Result<DesktopState, HelperError> {
        Ok(DesktopState {
            platform: std::env::consts::OS.to_string(),
            display: DisplayInfo {
                scale_factor: 1.0,
                ..Default::default()
            },
            permission_ok: false,
            permission_hint: "Native platform backend not built for this OS yet.".to_string(),
            ..Default::default()
        })
    }

    fn list_apps(&mut self) -> Result<(DesktopState, Vec<WindowInfo>), HelperError> {
        Err(Self::unsupported())
    }

    fn observe(
        &mut self,
        _params: &ObserveParams,
        _cancel: &Arc<AtomicBool>,
    ) -> Result<ObserveResult, HelperError> {
        Err(Self::unsupported())
    }

    fn act(
        &mut self,
        _params: &ActParams,
        _cancel: &Arc<AtomicBool>,
    ) -> Result<ActResult, HelperError> {
        Err(Self::unsupported())
    }

    fn app(
        &mut self,
        _params: &AppParams,
        _cancel: &AtomicBool,
    ) -> Result<AppActionResult, HelperError> {
        Err(Self::unsupported())
    }

    fn clipboard(
        &mut self,
        _params: &ClipboardParams,
        _cancel: &AtomicBool,
    ) -> Result<ClipboardResult, HelperError> {
        Err(Self::unsupported())
    }

    fn wait(
        &mut self,
        _params: &WaitParams,
        _cancel: &Arc<AtomicBool>,
    ) -> Result<AppActionResult, HelperError> {
        Err(Self::unsupported())
    }

    fn release_held_inputs(&mut self) -> Result<(), HelperError> {
        Ok(())
    }
}
