// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Bound local refresh to a stable target. Only unchanged static labels can skip UIA.

use super::events::Watch;
use super::uia::{PublishedView, Sample, UiaContext};
use crate::protocol::{UiElement, WindowInfo};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use windows::Win32::UI::WindowsAndMessaging::IsWindow;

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
    let mut sample = Sample {
        limits: view.limits_for(&target.window_id),
        ..Default::default()
    };
    let mut plan = Vec::with_capacity(baseline.len());
    let mut handles = HashSet::new();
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
                || !handles.insert(id.0 as usize)
                || !unsafe { IsWindow(id) }.as_bool()
            {
                return None;
            }
            let dirty = changes.names.contains(&(id.0 as usize));
            hits += usize::from(dirty);
            plan.push((old, stored, dirty));
        } else {
            plan.push((old, stored, true));
        }
    }
    if hits == 0 || hits == handles.len() {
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
