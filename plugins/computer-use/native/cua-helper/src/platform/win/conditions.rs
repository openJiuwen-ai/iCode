// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Resolve deferred fields from one complete sample. Events are wakeups, never proof.

use super::uia::{ControlIdentity, PublishedView, Sample, StoredRef, UiaContext};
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

fn bind_new_fields<T: Clone>(
    steps: &[StepInput],
    entries: &[(UiElement, T)],
    existing: &[&T],
    mut compare: impl FnMut(&T, &T) -> ControlIdentity,
    mut valid_target: impl FnMut(&T) -> bool,
) -> Result<Vec<(String, T)>, HelperError> {
    let mut bindings: Vec<(String, T)> = Vec::new();
    for step in steps.iter().filter(|s| !s.new_role.is_empty()) {
        let (_, field) = entries
            .iter()
            .find(|(e, _)| matches(e, step))
            .ok_or_else(blocked)?;
        let distinct_from_existing = existing
            .iter()
            .all(|old| compare(old, field) == ControlIdentity::Different);
        let distinct_from_bound = bindings.iter().all(|(key, old)| {
            key != &step.ref_id && compare(old, field) == ControlIdentity::Different
        });
        if !step.ref_id.starts_with("$new")
            || !valid_target(field)
            || !distinct_from_existing
            || !distinct_from_bound
        {
            return Err(blocked());
        }
        bindings.push((step.ref_id.clone(), field.clone()));
    }
    Ok(bindings)
}

pub(super) fn resolve(
    steps: &[StepInput],
    sample: &Sample,
    view: &PublishedView,
    uia: &UiaContext,
    target: &WindowInfo,
) -> Result<Vec<(String, StoredRef)>, HelperError> {
    let existing: Vec<&StoredRef> = view.refs.values().collect();
    bind_new_fields(
        steps,
        &sample.entries,
        &existing,
        |old, current| uia.compare_controls(old, current),
        |field| field.pid == target.pid && field.process_create_time == target.process_create_time,
    )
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

    #[test]
    fn new_field_binding_blocks_renamed_and_unverifiable_controls_and_allows_distinct_control() {
        let step: StepInput = serde_json::from_value(serde_json::json!({
            "op": "type",
            "ref": "$new2",
            "new_role": "edit",
            "new_name": "Reference",
            "clear": true,
            "text": "A12"
        }))
        .unwrap();
        let entry = (
            UiElement {
                role: "edit".into(),
                name: "Reference".into(),
                ..Default::default()
            },
            "candidate",
        );
        let old_draft = "old_draft";

        // 1. Original Draft renamed to Reference (Same): blocked.
        let err = bind_new_fields(
            std::slice::from_ref(&step),
            std::slice::from_ref(&entry),
            &[&old_draft],
            |_, _| ControlIdentity::Same,
            |_| true,
        )
        .unwrap_err();
        assert_eq!(err.code, "blocked");

        // 2. CompareElements COM failure (Unknown): fail-closed blocked.
        let err = bind_new_fields(
            std::slice::from_ref(&step),
            std::slice::from_ref(&entry),
            &[&old_draft],
            |_, _| ControlIdentity::Unknown,
            |_| true,
        )
        .unwrap_err();
        assert_eq!(err.code, "blocked");

        // 3. Genuine new control confirmed Different from old controls: allowed.
        let bound = bind_new_fields(
            std::slice::from_ref(&step),
            std::slice::from_ref(&entry),
            &[&old_draft],
            |_, _| ControlIdentity::Different,
            |_| true,
        )
        .unwrap();
        assert_eq!(bound, vec![("$new2".to_string(), "candidate")]);
    }
}
