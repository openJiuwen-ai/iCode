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

fn has_visible_bounds(el: &UiElement) -> bool {
    el.bounds
        .as_ref()
        .is_some_and(|b| b.width > 0 && b.height > 0)
}

fn plain_text_ready<'a>(
    mut elements: impl Iterator<Item = &'a UiElement>,
    text: &str,
    role: &str,
) -> bool {
    let needle = text.trim().to_lowercase();
    elements.any(|e| {
        if e.role == "text" && !has_visible_bounds(e) {
            return false;
        }
        (role.is_empty() || role.eq_ignore_ascii_case(&e.role))
            && (e.name.to_lowercase().contains(&needle) || e.value.to_lowercase().contains(&needle))
    })
}

fn unique_label<'a>(
    elements: impl Iterator<Item = &'a UiElement>,
    text: &str,
) -> Result<bool, HelperError> {
    match elements
        .filter(|el| el.role == "text" && el.name == text && has_visible_bounds(el))
        .take(2)
        .count()
    {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(HelperError::new("blocked", "Ambiguous checkpoint label.")),
    }
}

impl Condition<'_> {
    pub fn ready(&self, sample: &Sample) -> Result<bool, HelperError> {
        let Some(steps) = self.continuation else {
            return Ok(plain_text_ready(
                sample.entries.iter().map(|(e, _)| e),
                self.text,
                self.role,
            ));
        };
        if sample.truncated != 0 {
            return Err(HelperError::new(
                "blocked",
                "Checkpoint requires a complete view.",
            ));
        }
        if !unique_label(sample.entries.iter().map(|(el, _)| el), self.text)? {
            return Ok(false);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Bounds;

    #[test]
    fn exact_label_can_arrive_after_a_partial_match() {
        let label = |name: &str| UiElement {
            role: "text".into(),
            name: name.into(),
            bounds: Some(Bounds {
                x: 10,
                y: 20,
                width: 100,
                height: 24,
            }),
            ..Default::default()
        };
        let labels = [label("Not Ready"), label("Ready"), label("Ready")];
        assert!(!unique_label(labels[..1].iter(), "Ready").unwrap());
        assert!(unique_label(labels[..2].iter(), "Ready").unwrap());
        assert_eq!(
            unique_label(labels.iter(), "Ready").unwrap_err().code,
            "blocked"
        );
    }

    #[test]
    fn zero_size_labels_never_unlock_checkpoint() {
        let hidden_none = UiElement {
            role: "text".into(),
            name: "Ready".into(),
            bounds: None,
            ..Default::default()
        };
        let hidden_zero = UiElement {
            role: "text".into(),
            name: "Ready".into(),
            bounds: Some(Bounds {
                x: 10,
                y: 20,
                width: 0,
                height: 0,
            }),
            ..Default::default()
        };
        let visible = UiElement {
            role: "text".into(),
            name: "Ready".into(),
            bounds: Some(Bounds {
                x: 10,
                y: 20,
                width: 100,
                height: 24,
            }),
            ..Default::default()
        };
        assert!(!unique_label([&hidden_none].into_iter(), "Ready").unwrap());
        assert!(!unique_label([&hidden_zero].into_iter(), "Ready").unwrap());
        assert!(unique_label([&hidden_none, &visible].into_iter(), "Ready").unwrap());
    }

    #[test]
    fn plain_wait_text_ignores_zero_size_text_labels_until_visible() {
        let hidden_zero = UiElement {
            role: "text".into(),
            name: "Ready".into(),
            bounds: Some(Bounds {
                x: 10,
                y: 20,
                width: 0,
                height: 0,
            }),
            ..Default::default()
        };
        let hidden_none = UiElement {
            role: "text".into(),
            name: "Ready".into(),
            bounds: None,
            ..Default::default()
        };
        let visible = UiElement {
            role: "text".into(),
            name: "Ready".into(),
            bounds: Some(Bounds {
                x: 10,
                y: 20,
                width: 80,
                height: 20,
            }),
            ..Default::default()
        };
        assert!(!plain_text_ready([&hidden_zero].into_iter(), "Ready", ""));
        assert!(!plain_text_ready(
            [&hidden_zero].into_iter(),
            "Ready",
            "text"
        ));
        assert!(!plain_text_ready(
            [&hidden_none].into_iter(),
            "Ready",
            "text"
        ));
        assert!(plain_text_ready([&visible].into_iter(), "Ready", "text"));
        assert!(plain_text_ready([&visible].into_iter(), "ready", ""));
    }
}
