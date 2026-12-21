// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Last-mile checks for a single semantic action. Never use the display cache as evidence.

use super::Dispatch;
use super::uia::{PublishedView, StoredRef, verify_for_dispatch};
use crate::protocol::{HelperError, StepInput};

pub(super) fn commit_guarded(
    gate: Dispatch<'_>,
    name_matches: bool,
    invoke: impl FnOnce() -> windows::core::Result<()>,
) -> Result<(), HelperError> {
    gate.commit(|| {
        if !name_matches {
            return Err(blocked());
        }
        invoke().map_err(|_| {
            HelperError::new(
                "uncertain",
                "Invoke attempted. Verify the result before further input.",
            )
        })
    })
}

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
    gate: Dispatch<'_>,
) -> Result<(), HelperError> {
    if !(1..=8).contains(&step.guards.len()) || step.expected_name.is_empty() {
        return Err(blocked());
    }
    unsafe {
        let invoke = gate.read(button.invoke_pattern())?.ok_or_else(blocked)?;
        for guard in &step.guards {
            let control = view.refs.get(&guard.reference).ok_or_else(blocked)?;
            if (button.hwnd, button.pid, button.process_create_time)
                != (control.hwnd, control.pid, control.process_create_time)
            {
                return Err(blocked());
            }
            verify_for_dispatch(control, gate)?;
            let el = &control.element;
            if let Some(name) = &guard.name
                && !gate
                    .read(el.CurrentName())?
                    .is_ok_and(|n| super::uia::control_name(n) == name.as_str())
            {
                return Err(blocked());
            }
            let ok = match (&guard.value, guard.checked) {
                (Some(expected), None) => {
                    if gate
                        .read(el.CurrentIsPassword())?
                        .map_err(|_| blocked())?
                        .as_bool()
                    {
                        return Err(blocked());
                    }
                    let pattern = gate.read(control.value_pattern())?.ok_or_else(blocked)?;
                    gate.read(pattern.CurrentValue())?.map_err(|_| blocked())? == expected.as_str()
                }
                (None, Some(expected)) => {
                    let pattern = gate.read(control.toggle_pattern())?.ok_or_else(blocked)?;
                    gate.read(super::uia::checked(&pattern))? == Some(expected)
                }
                _ => false,
            };
            if !ok {
                return Err(blocked());
            }
        }
        verify_for_dispatch(button, gate)?;
        let name_matches = button
            .element
            .CurrentName()
            .is_ok_and(|n| super::uia::control_name(n) == step.expected_name.as_str());
        commit_guarded(gate, name_matches, || invoke.Invoke())
    }
}
