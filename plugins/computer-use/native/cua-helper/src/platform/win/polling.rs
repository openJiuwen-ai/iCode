// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Cancellable bounded waits. Providers may apply an action asynchronously.
use crate::protocol::HelperError;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

pub(super) fn sleep_cancellable(ms: u64, cancel: &AtomicBool) -> bool {
    let deadline = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < deadline {
        if cancel.load(Ordering::SeqCst) {
            return true;
        }
        let rem = deadline.saturating_duration_since(Instant::now());
        thread::sleep(rem.min(Duration::from_millis(20)));
    }
    cancel.load(Ordering::SeqCst)
}

pub(super) fn confirm(
    cancel: &AtomicBool,
    timeout: Duration,
    mut satisfied: impl FnMut() -> Result<bool, HelperError>,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        match satisfied() {
            Ok(true) => return true,
            Ok(false) => (),
            Err(_) => return false,
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || sleep_cancellable(left.as_millis().clamp(1, 20) as u64, cancel) {
            return false;
        }
    }
}

/// Poll until `sample()` returns `Some`, clamping each sleep to the remaining budget
/// so one final sample always runs at the deadline.
pub(super) fn poll_until_deadline<T>(
    timeout: Duration,
    max_step: Duration,
    mut now: impl FnMut() -> Instant,
    mut is_cancelled: impl FnMut() -> bool,
    mut sample: impl FnMut() -> Option<T>,
    mut sleep: impl FnMut(Duration) -> bool,
) -> Result<Option<T>, HelperError> {
    let deadline = now() + timeout;
    loop {
        if is_cancelled() {
            return Err(HelperError::new("unavailable", "Wait cancelled in flight."));
        }
        if let Some(hit) = sample() {
            return Ok(Some(hit));
        }
        let remaining = deadline.saturating_duration_since(now());
        if remaining.is_zero() {
            return Ok(None);
        }
        if sleep(remaining.min(max_step)) {
            return Err(HelperError::new("unavailable", "Wait cancelled in flight."));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn confirmation_reads_are_bounded_and_cancellable() {
        let cancel = AtomicBool::new(false);
        assert!(!confirm(&cancel, Duration::ZERO, || Ok(false)));
        let mut reads = 0;
        assert!(!confirm(&cancel, Duration::from_secs(1), || {
            reads += 1;
            Err(HelperError::new("human_takeover", "input during readback"))
        }));
        assert_eq!(reads, 1);
        cancel.store(true, Ordering::SeqCst);
        assert!(!confirm(&cancel, Duration::from_secs(1), || panic!(
            "read after cancellation"
        )));
    }

    #[test]
    fn poll_until_deadline_clamps_final_sleep_and_catches_late_match() {
        let origin = Instant::now();
        let clock = Cell::new(origin);
        let mut sampled_at = Vec::new();
        let mut slept = Vec::new();
        let hit = poll_until_deadline(
            Duration::from_millis(100),
            Duration::from_millis(80),
            || clock.get(),
            || false,
            || {
                let elapsed = clock.get().duration_since(origin);
                sampled_at.push(elapsed.as_millis());
                (elapsed >= Duration::from_millis(90)).then_some("window_ready")
            },
            |step| {
                slept.push(step.as_millis());
                clock.set(clock.get() + step);
                false
            },
        )
        .unwrap();
        assert_eq!(hit, Some("window_ready"));
        assert_eq!(sampled_at, vec![0, 80, 100]);
        assert_eq!(slept, vec![80, 20]);
    }

    #[test]
    fn poll_until_deadline_times_out_after_final_sample_at_deadline() {
        let origin = Instant::now();
        let clock = Cell::new(origin);
        let mut sampled_at = Vec::new();
        let hit: Option<()> = poll_until_deadline(
            Duration::from_millis(100),
            Duration::from_millis(80),
            || clock.get(),
            || false,
            || {
                sampled_at.push(clock.get().duration_since(origin).as_millis());
                None
            },
            |step| {
                clock.set(clock.get() + step);
                false
            },
        )
        .unwrap();
        assert_eq!(hit, None);
        assert_eq!(sampled_at, vec![0, 80, 100]);
    }
}
