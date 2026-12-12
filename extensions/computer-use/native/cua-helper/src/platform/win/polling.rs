// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Cancellable bounded waits. Providers may apply an action asynchronously.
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
    mut satisfied: impl FnMut() -> bool,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        if satisfied() {
            return true;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || sleep_cancellable(left.as_millis().clamp(1, 20) as u64, cancel) {
            return false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn confirmation_reads_are_bounded_and_cancellable() {
        let cancel = AtomicBool::new(false);
        assert!(!confirm(&cancel, Duration::ZERO, || false));
        cancel.store(true, Ordering::SeqCst);
        assert!(!confirm(&cancel, Duration::from_secs(1), || panic!(
            "read after cancellation"
        )));
    }
}
