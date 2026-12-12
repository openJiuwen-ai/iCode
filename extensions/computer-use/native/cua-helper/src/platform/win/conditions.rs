// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Resolve deferred fields from one complete sample. Events are wakeups, never proof.

use super::uia::{PublishedView, Sample, StoredRef, UiaContext};
use crate::protocol::{HelperError, StepInput, UiElement, WindowInfo};

pub(super) struct Condition<'a> {
    pub text: &'a str,
    pub role: &'a str,
    pub continuation: Option<&'a [StepInput]>,
}

fn matches(el: &UiElement, step: &StepInput) -> bool {
    el.role == step.new_role && (step.new_name.is_empty() || el.name == step.new_name)
}

fn blocked() -> HelperError {
    HelperError::new(
        "blocked",
        "A new field must be unique, writable and distinct from existing controls.",
    )
}

impl Condition<'_> {
    pub fn ready(&self, sample: &Sample) -> Result<bool, HelperError> {
        let needle = self.text.trim().to_lowercase();
        let matches_text = sample.entries.iter().any(|(e, _)| {
            (self.role.is_empty() || self.role.eq_ignore_ascii_case(&e.role))
                && (e.name.to_lowercase().contains(&needle)
                    || e.value.to_lowercase().contains(&needle))
        });
        let Some(steps) = self.continuation else {
            return Ok(matches_text);
        };
        if sample.truncated != 0 {
            return Err(blocked());
        }
        if !matches_text {
            return Ok(false);
        }
        if sample
            .entries
            .iter()
            .filter(|(el, _)| el.role == "text" && el.name == self.text)
            .count()
            != 1
        {
            return Err(HelperError::new(
                "blocked",
                "Checkpoint requires one exact status label on a complete view.",
            ));
        }
        for step in steps.iter().filter(|s| !s.new_role.is_empty()) {
            let mut items = sample.entries.iter().filter(|(el, _)| matches(el, step));
            let Some((field, _)) = items.next() else {
                return Ok(false);
            };
            let pattern = match step.op.as_str() {
                "type" if step.clear => "value",
                "set_checked" => "toggle",
                _ => return Err(blocked()),
            };
            if items.next().is_some()
                || !field.patterns.iter().any(|p| p == pattern)
                || field
                    .states
                    .iter()
                    .any(|s| matches!(s.as_str(), "password" | "readonly" | "disabled"))
            {
                return Err(blocked());
            }
        }
        Ok(true)
    }
}

pub(super) fn resolve(
    steps: &[StepInput],
    sample: &Sample,
    view: &PublishedView,
    uia: &UiaContext,
    target: &WindowInfo,
) -> Result<Vec<(String, StoredRef)>, HelperError> {
    let mut bindings: Vec<(String, StoredRef)> = Vec::new();
    for step in steps.iter().filter(|s| !s.new_role.is_empty()) {
        let (_, field) = sample
            .entries
            .iter()
            .find(|(e, _)| matches(e, step))
            .ok_or_else(blocked)?;
        if !step.ref_id.starts_with("$new")
            || field.pid != target.pid
            || field.process_create_time != target.process_create_time
            || view.refs.values().any(|old| uia.same_control(old, field))
            || bindings
                .iter()
                .any(|(key, old)| key == &step.ref_id || uia.same_control(old, field))
        {
            return Err(blocked());
        }
        bindings.push((step.ref_id.clone(), field.clone()));
    }
    Ok(bindings)
}
