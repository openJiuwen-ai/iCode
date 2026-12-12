// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Last-mile checks for a single semantic action. Never use the display cache as evidence.

use super::uia::{PublishedView, StoredRef, verify_control};
use crate::protocol::{HelperError, StepInput};
use std::sync::atomic::{AtomicBool, Ordering};
use windows::Win32::UI::Accessibility::{
    IUIAutomationInvokePattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
    UIA_InvokePatternId, UIA_TogglePatternId, UIA_ValuePatternId,
};

fn blocked() -> HelperError {
    HelperError::new(
        "blocked",
        "Live precondition failed or could not be proven. No invocation sent. Observe again.",
    )
}

pub(super) fn invoke(
    view: &PublishedView,
    button: &StoredRef,
    step: &StepInput,
    cancel: &AtomicBool,
) -> Result<(), HelperError> {
    if !(1..=8).contains(&step.guards.len()) || step.expected_name.is_empty() {
        return Err(blocked());
    }
    unsafe {
        let invoke = button
            .element
            .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .map_err(|_| blocked())?;
        for guard in &step.guards {
            let control = view.refs.get(&guard.reference).ok_or_else(blocked)?;
            if (button.hwnd, button.pid, button.process_create_time)
                != (control.hwnd, control.pid, control.process_create_time)
            {
                return Err(blocked());
            }
            verify_control(control)?;
            let el = &control.element;
            if let Some(name) = &guard.name
                && !el.CurrentName().is_ok_and(|n| n == name.as_str())
            {
                return Err(blocked());
            }
            let ok = match (&guard.value, guard.checked) {
                (Some(expected), None)
                    if el.CurrentIsPassword().is_ok_and(|flag| !flag.as_bool()) =>
                {
                    el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                        .and_then(|p| p.CurrentValue())
                        .is_ok_and(|v| v == expected.as_str())
                }
                (None, Some(expected)) => el
                    .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                    .and_then(|p| p.CurrentToggleState())
                    .is_ok_and(|state| state.0 == i32::from(expected)),
                _ => false,
            };
            if !ok {
                return Err(blocked());
            }
        }
        verify_control(button)?;
        if !button
            .element
            .CurrentName()
            .is_ok_and(|n| n == step.expected_name.as_str())
            || cancel.load(Ordering::SeqCst)
        {
            return Err(blocked());
        }
        invoke.Invoke().map_err(|_| {
            HelperError::new(
                "uncertain",
                "Invoke attempted. Verify the result before further input.",
            )
        })
    }
}
