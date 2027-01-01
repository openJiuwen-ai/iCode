// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Bound local refresh to a stable target. Only unchanged static labels can skip UIA.
//!
//! Scope boundary: opt-in, default-off display-only optimization (`ICODE_CUA_LOCAL_REFRESH`);
//! never used for `require`/`expect`/`checkpoint` verification, and falls back to a full UIA
//! walk whenever events are incomplete, structural, unknown, or arrive during refresh.

use super::events::Watch;
use super::uia::{PublishedView, Sample, UiaContext};
use super::windows_util::parse_window_token;
use crate::protocol::{UiElement, WindowInfo};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use windows::Win32::UI::WindowsAndMessaging::IsWindow;

fn all_changes_accounted_for(changed: &HashSet<usize>, known_handles: &HashSet<usize>) -> bool {
    changed.iter().all(|id| known_handles.contains(id))
}

pub(super) fn local(
    watch: &mut Watch,
    view: &PublishedView,
    uia: &UiaContext,
    target: &WindowInfo,
    baseline: &[UiElement],
    cancel: &AtomicBool,
) -> Option<(Sample, usize, usize)> {
    if watch.window_id != target.window_id
        || watch.rounds >= 8
        || baseline.is_empty()
        || view.incomplete
        || target.is_minimized
    {
        return None;
    }
    let changes = watch.take();
    if changes.reset || changes.names.is_empty() {
        return None;
    }
    let root_hwnd = parse_window_token(&target.window_id).map(|(h, _, _)| h.0 as usize);
    let mut sample = Sample {
        limits: view.limits_for(&target.window_id),
        ..Default::default()
    };
    let mut plan = Vec::with_capacity(baseline.len());
    let mut handles = HashSet::new();
    let mut known_handles = HashSet::new();
    let mut hits = 0;
    for old in baseline {
        if cancel.load(Ordering::SeqCst) || old.window_id != target.window_id {
            return None;
        }
        let stored = view.refs.get(&old.ref_id)?;
        let reusable = old.role == "text" && old.patterns.is_empty() && old.states.is_empty();
        if reusable {
            let id = unsafe { stored.element.CachedNativeWindowHandle() }.ok()?;
            if id.0.is_null()
                || Some(id.0 as usize) == root_hwnd
                || !handles.insert(id.0 as usize)
                || !unsafe { IsWindow(id) }.as_bool()
            {
                return None;
            }
            known_handles.insert(id.0 as usize);
            let dirty = changes.names.contains(&(id.0 as usize));
            hits += usize::from(dirty);
            plan.push((old, stored, dirty));
        } else {
            if let Ok(id) = unsafe { stored.element.CachedNativeWindowHandle() }
                && !id.0.is_null()
                && Some(id.0 as usize) != root_hwnd
            {
                known_handles.insert(id.0 as usize);
            }
            plan.push((old, stored, true));
        }
    }
    if !all_changes_accounted_for(&changes.names, &known_handles)
        || hits == 0
        || hits == handles.len()
    {
        return None;
    }
    let reads = baseline.len() - handles.len() + hits;
    for (old, stored, dirty) in plan {
        if cancel.load(Ordering::SeqCst) {
            return None;
        }
        if !dirty {
            sample.entries.push((old.clone(), stored.clone()));
            continue;
        }
        let entry = uia.refresh(stored, target)?;
        if entry.0.role != old.role {
            return None;
        }
        sample.entries.push(entry);
    }
    let late = watch.take();
    if late.reset || !late.names.is_empty() {
        return None;
    }
    watch.rounds += 1;
    Some((sample, reads, hits))
}

#[cfg(test)]
mod tests {
    use super::all_changes_accounted_for;
    use std::collections::HashSet;

    #[test]
    fn local_refresh_requires_all_changed_hwnds_to_be_covered_by_baseline() {
        // Baseline covers static labels (10, 20) plus interactive button/edit controls (30, 40).
        let known = HashSet::from([10usize, 20, 30, 40]);

        // Positive: dirty static label alone is covered.
        assert!(all_changes_accounted_for(&HashSet::from([10]), &known));
        // Non-interference: interactive button/edit event alongside a dirty static label stays covered.
        assert!(all_changes_accounted_for(
            &HashSet::from([10, 30, 40]),
            &known
        ));
        // Negative: previously-empty label (HWND 99, absent from baseline) became non-empty -> fall back.
        assert!(!all_changes_accounted_for(&HashSet::from([10, 99]), &known));
    }
}
