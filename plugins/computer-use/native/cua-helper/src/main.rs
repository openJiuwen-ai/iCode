// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

mod platform;
mod protocol;

use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::Duration;

use platform::{DesktopPlatform, PlatformBackend};
use protocol::{
    ActParams, AppParams, ClipboardParams, HelloParams, HelperError, ObserveParams, RpcRequest,
    RpcResponse, WaitParams,
};
use serde_json::{Value, json};

const MAX_REQ_LINE_BYTES: usize = 1024 * 1024; // 1 MiB ceiling per inbound JSONL request
const MAX_RESP_LINE_BYTES: usize = 32 * 1024 * 1024; // 32 MiB ceiling matching Python MAX_RPC_LINE_BYTES
const MAX_QUEUED_REQUESTS: usize = 16;
const INIT_TIMEOUT: Duration = Duration::from_secs(10);
const WORKER_JOIN_TIMEOUT: Duration = Duration::from_secs(2);

struct QueuedRequest {
    req: RpcRequest,
    cancel: Arc<AtomicBool>,
}

#[derive(Default)]
struct WorkQueue {
    active_id: Option<u64>,
    active_cancel: Option<Arc<AtomicBool>>,
    pending: VecDeque<QueuedRequest>,
    shutdown_id: Option<u64>,
    shutdown_requested: bool,
    eof: bool,
    worker_stopping: bool,
    worker_exited: bool,
    worker_panicked: bool,
    cleanup_failed: bool,
    io_broken: bool,
}

enum CancelTarget {
    All,
    Id(u64),
}

fn parse_cancel_target(params: &Value) -> Result<CancelTarget, HelperError> {
    match params.get("id") {
        None => Ok(CancelTarget::All),
        Some(v) => v.as_u64().map(CancelTarget::Id).ok_or_else(|| {
            HelperError::new(
                "bad_request",
                "Invalid cancel 'id' parameter: must be a non-negative integer.",
            )
        }),
    }
}

/// RAII beacon dropped at the very end of the worker thread (AFTER ``backend`` drops and all
/// drained responses are written) so ``worker_exited`` never races ahead of teardown.
struct WorkerExitBeacon {
    queue_pair: Arc<(Mutex<WorkQueue>, Condvar)>,
    panicked: bool,
    cleanup_failed: bool,
}

impl Drop for WorkerExitBeacon {
    fn drop(&mut self) {
        let (lock, cv) = &*self.queue_pair;
        if let Ok(mut q) = lock.lock() {
            q.worker_stopping = true;
            q.worker_exited = true;
            q.worker_panicked |= self.panicked;
            q.cleanup_failed |= self.cleanup_failed;
            cv.notify_all();
        }
    }
}

fn mark_io_broken(queue_pair: &Arc<(Mutex<WorkQueue>, Condvar)>) {
    let (lock, cv) = &**queue_pair;
    if let Ok(mut q) = lock.lock() {
        q.io_broken = true;
        cv.notify_all();
    }
}

struct BoundedVec {
    buf: Vec<u8>,
    limit: usize,
    exceeded: bool,
}

impl Write for BoundedVec {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.buf.len().saturating_add(data.len()) > self.limit {
            self.exceeded = true;
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "frame limit exceeded",
            ));
        }
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn value_min_json_len(val: &Value) -> usize {
    match val {
        Value::Null | Value::Bool(_) | Value::Number(_) => 1,
        Value::String(s) => s.len().saturating_add(2),
        Value::Array(items) => items
            .iter()
            .fold(2usize, |acc, v| acc.saturating_add(value_min_json_len(v))),
        Value::Object(map) => map.iter().fold(2usize, |acc, (k, v)| {
            acc.saturating_add(k.len())
                .saturating_add(3)
                .saturating_add(value_min_json_len(v))
        }),
    }
}

fn encode_response_line(resp: &RpcResponse, max_bytes: usize) -> Option<Vec<u8>> {
    let oversize_fast = resp
        .result
        .as_ref()
        .is_some_and(|val| value_min_json_len(val) >= max_bytes);
    if !oversize_fast {
        let mut writer = BoundedVec {
            buf: Vec::new(),
            limit: max_bytes.saturating_sub(1),
            exceeded: false,
        };
        if serde_json::to_writer(&mut writer, resp).is_ok() {
            writer.buf.push(b'\n');
            return Some(writer.buf);
        }
        if !writer.exceeded {
            return None;
        }
    }
    let fallback = RpcResponse::err(
        resp.id,
        "unavailable",
        format!(
            "Response exceeded maximum {} MiB frame size; resize the window or capture a smaller region.",
            MAX_RESP_LINE_BYTES / (1024 * 1024)
        ),
    );
    let mut err_line = serde_json::to_vec(&fallback).ok()?;
    err_line.push(b'\n');
    (err_line.len() <= max_bytes).then_some(err_line)
}

fn write_response<W: Write>(
    out: &Arc<Mutex<BufWriter<W>>>,
    queue_pair: &Arc<(Mutex<WorkQueue>, Condvar)>,
    resp: &RpcResponse,
) -> bool {
    let ok = encode_response_line(resp, MAX_RESP_LINE_BYTES).is_some_and(|line| match out.lock() {
        Ok(mut guard) => guard.write_all(&line).is_ok() && guard.flush().is_ok(),
        Err(_) => false,
    });
    if !ok {
        mark_io_broken(queue_pair);
    }
    ok
}

fn dispatch<B: DesktopPlatform>(
    backend: &mut B,
    req: &RpcRequest,
    cancel: &Arc<AtomicBool>,
) -> RpcResponse {
    if cancel.load(Ordering::SeqCst) {
        return RpcResponse::err(req.id, "unavailable", "Request cancelled before execution.");
    }
    let result: Result<Value, HelperError> = match req.method.as_str() {
        "hello" => serde_json::from_value::<HelloParams>(req.params.clone())
            .map_err(|e| HelperError::new("bad_request", format!("Invalid hello params: {e}")))
            .and_then(|params| backend.hello(&params))
            .map(|state| json!({"version": env!("CARGO_PKG_VERSION"), "protocol_version": 2, "capabilities": ["set_checked", "isolated_probe", "match_role", "delta_view", "live_guard", "local_refresh", "checkpoint", "ref_check", "new_field", "event_wait", "targeted_hid", "region", "keyboard_focus", "continuous_capture"], "state": state.to_wire_json()})),
        "list_apps" => backend.list_apps().map(|(state, windows)| {
            json!({
                "state": state.to_wire_json(),
                "windows": windows,
            })
        }),
        "observe" => serde_json::from_value::<ObserveParams>(req.params.clone())
            .map_err(|e| HelperError::new("bad_request", format!("Invalid observe params: {e}")))
            .and_then(|params| backend.observe(&params, cancel))
            .map(|out| {
                json!({
                    "state": out.state.to_wire_json(),
                    "screenshot": out.screenshot,
                })
            }),
        "act" => serde_json::from_value::<ActParams>(req.params.clone())
            .map_err(|e| HelperError::new("bad_request", format!("Invalid act params: {e}")))
            .and_then(|params| backend.act(&params, cancel))
            .map(|out| {
                json!({
                    "state": out.state.to_wire_json(),
                    "steps": out.steps,
                    "stop_reason": out.stop_reason,
                    "warning": out.warning,
                    "total_steps": out.total_steps,
                })
            }),
        "app" => serde_json::from_value::<AppParams>(req.params.clone())
            .map_err(|e| HelperError::new("bad_request", format!("Invalid app params: {e}")))
            .and_then(|params| backend.app(&params,cancel))
            .map(|out| {
                json!({
                    "state": out.state.to_wire_json(),
                    "warning": out.warning,
                })
            }),
        "clipboard" => serde_json::from_value::<ClipboardParams>(req.params.clone())
            .map_err(|e| HelperError::new("bad_request", format!("Invalid clipboard params: {e}")))
            .and_then(|params| backend.clipboard(&params,cancel))
            .map(|out| {
                json!({
                    "text": out.text,
                    "truncated": out.truncated,
                })
            }),
        "wait" => serde_json::from_value::<WaitParams>(req.params.clone())
            .map_err(|e| HelperError::new("bad_request", format!("Invalid wait params: {e}")))
            .and_then(|params| backend.wait(&params, cancel))
            .map(|out| {
                json!({
                    "state": out.state.to_wire_json(),
                    "warning": out.warning,
                })
            }),
        "release_held_inputs" => backend
            .release_held_inputs()
            .map(|()| json!({"released": true})),
        other => Err(HelperError::new(
            "bad_request",
            format!("Unknown RPC method {other:?}."),
        )),
    };

    match result {
        Ok(val) => RpcResponse::ok(req.id, val),
        Err(err) => RpcResponse::err(req.id, err.code, err.message),
    }
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<Option<String>> {
    let mut buf = Vec::new();
    let mut total = 0usize;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if total + take > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Inbound JSONL request exceeded maximum allowed frame size.",
                ));
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            break;
        }
        let len = available.len();
        if total + len > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Inbound JSONL request exceeded maximum allowed frame size.",
            ));
        }
        buf.extend_from_slice(available);
        total += len;
        reader.consume(len);
    }
    String::from_utf8(buf).map(Some).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Invalid UTF-8 in request: {e}"),
        )
    })
}

fn fail_queued_items<W: Write>(
    out: &Arc<Mutex<BufWriter<W>>>,
    queue_pair: &Arc<(Mutex<WorkQueue>, Condvar)>,
    items: Vec<QueuedRequest>,
    reason: &str,
) -> bool {
    let mut all_ok = true;
    for item in items {
        item.cancel.store(true, Ordering::SeqCst);
        if !write_response(
            out,
            queue_pair,
            &RpcResponse::err(item.req.id, "unavailable", reason),
        ) {
            all_ok = false;
        }
    }
    all_ok
}

fn wait_worker_bounded(
    queue_pair: &Arc<(Mutex<WorkQueue>, Condvar)>,
    handle: thread::JoinHandle<()>,
    timeout: Duration,
) -> i32 {
    let (lock, cv) = &**queue_pair;
    let (exited, panicked, cleanup_failed, io_broken) = if let Ok(guard) = lock.lock() {
        match cv.wait_timeout_while(guard, timeout, |q| !q.worker_exited) {
            Ok((q, _)) => (
                q.worker_exited,
                q.worker_panicked,
                q.cleanup_failed,
                q.io_broken,
            ),
            Err(_) => (false, true, true, true),
        }
    } else {
        (false, true, true, true)
    };

    if exited {
        let join_err = handle.join().is_err();
        if panicked || cleanup_failed || io_broken || join_err {
            1
        } else {
            0
        }
    } else {
        // Worker is wedged in a blocking OS call; exit non-zero promptly rather than hanging forever.
        2
    }
}

fn run_server_with_timeouts<R, W, B, F>(
    reader: R,
    writer: W,
    backend_factory: F,
    init_timeout: Duration,
    join_timeout: Duration,
) -> i32
where
    R: BufRead + Send + 'static,
    W: Write + Send + 'static,
    B: DesktopPlatform + 'static,
    F: FnOnce() -> Result<B, HelperError> + Send + 'static,
{
    let out = Arc::new(Mutex::new(BufWriter::new(writer)));
    let queue_pair = Arc::new((Mutex::new(WorkQueue::default()), Condvar::new()));
    let (init_tx, init_rx) = mpsc::channel::<Result<(), HelperError>>();

    let worker_queue = Arc::clone(&queue_pair);
    let worker_out = Arc::clone(&out);
    let worker = thread::Builder::new()
        .name("cua-worker".to_string())
        .spawn(move || {
            // Declared FIRST so it drops LAST — strictly AFTER backend drops and drained writes complete!
            let mut exit_beacon = WorkerExitBeacon {
                queue_pair: Arc::clone(&worker_queue),
                panicked: false,
                cleanup_failed: false,
            };

            let mut backend = match catch_unwind(AssertUnwindSafe(backend_factory)) {
                Ok(Ok(b)) => {
                    let _ = init_tx.send(Ok(()));
                    b
                }
                Ok(Err(err)) => {
                    let _ = init_tx.send(Err(err));
                    return;
                }
                Err(_) => {
                    exit_beacon.panicked = true;
                    let _ = init_tx.send(Err(HelperError::new(
                        "unavailable",
                        "Native helper backend panicked during initialization.",
                    )));
                    return;
                }
            };

            let (lock, cv) = &*worker_queue;
            let mut shutdown_released_ok = false;
            loop {
                let next_work: Option<Result<QueuedRequest, u64>> = {
                    let Ok(mut q) = lock.lock() else {
                        exit_beacon.cleanup_failed = true;
                        break;
                    };
                    while q.shutdown_id.is_none() && q.pending.is_empty() && !q.eof && !q.io_broken
                    {
                        match cv.wait(q) {
                            Ok(guard) => q = guard,
                            Err(_) => {
                                exit_beacon.cleanup_failed = true;
                                return;
                            }
                        }
                    }
                    // Shutdown ALWAYS preempts pending requests.
                    if let Some(sid) = q.shutdown_id.take() {
                        q.active_id = None;
                        q.active_cancel = None;
                        Some(Err(sid))
                    } else if q.io_broken {
                        None
                    } else if let Some(item) = q.pending.pop_front() {
                        q.active_id = Some(item.req.id);
                        q.active_cancel = Some(Arc::clone(&item.cancel));
                        Some(Ok(item))
                    } else {
                        None
                    }
                };

                match next_work {
                    Some(Ok(item)) => {
                        let req_id = item.req.id;
                        let resp = match catch_unwind(AssertUnwindSafe(|| {
                            dispatch(&mut backend, &item.req, &item.cancel)
                        })) {
                            Ok(r) => r,
                            Err(_) => {
                                exit_beacon.panicked = true;
                                // Immediately publish panic to coordinator BEFORE cleanup/drop so bounded wait starts right away!
                                if let Ok(mut q) = lock.lock() {
                                    q.worker_panicked = true;
                                    q.worker_stopping = true;
                                    cv.notify_all();
                                }
                                let _ = write_response(
                                    &worker_out,
                                    &worker_queue,
                                    &RpcResponse::err(
                                        req_id,
                                        "unavailable",
                                        "Native helper worker panicked while executing request.",
                                    ),
                                );
                                break;
                            }
                        };
                        if let Ok(mut q) = lock.lock() {
                            q.active_id = None;
                            q.active_cancel = None;
                        }
                        if !write_response(&worker_out, &worker_queue, &resp) {
                            break;
                        }
                    }
                    Some(Err(sid)) => {
                        let resp = match catch_unwind(AssertUnwindSafe(|| {
                            backend.release_held_inputs()
                        })) {
                            Ok(Ok(())) => {
                                shutdown_released_ok = true;
                                RpcResponse::ok(sid, json!({"shutdown": true}))
                            }
                            Ok(Err(err)) => {
                                exit_beacon.cleanup_failed = true;
                                RpcResponse::err(sid, err.code, err.message)
                            }
                            Err(_) => {
                                exit_beacon.panicked = true;
                                exit_beacon.cleanup_failed = true;
                                RpcResponse::err(
                                    sid,
                                    "unavailable",
                                    "Native helper panicked during shutdown cleanup.",
                                )
                            }
                        };
                        let _ = write_response(&worker_out, &worker_queue, &resp);
                        break;
                    }
                    None => break,
                }
            }

            // Transition to stopping BEFORE draining so IO thread cannot enqueue behind us,
            // while keeping worker_exited=false until teardown & drop(backend) finish!
            let (drained, stray_shutdown) = if let Ok(mut q) = lock.lock() {
                q.worker_stopping = true;
                q.active_id = None;
                q.active_cancel = None;
                let items: Vec<QueuedRequest> = q.pending.drain(..).collect();
                let sid = q.shutdown_id.take();
                (items, sid)
            } else {
                exit_beacon.cleanup_failed = true;
                (Vec::new(), None)
            };

            if !shutdown_released_ok {
                match catch_unwind(AssertUnwindSafe(|| backend.release_held_inputs())) {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) => exit_beacon.cleanup_failed = true,
                    Err(_) => {
                        exit_beacon.panicked = true;
                        exit_beacon.cleanup_failed = true;
                    }
                }
            }

            if !drained.is_empty() {
                let _ = fail_queued_items(
                    &worker_out,
                    &worker_queue,
                    drained,
                    if exit_beacon.panicked {
                        "Native helper worker panicked; queued request aborted."
                    } else {
                        "Native helper worker exited before executing queued request."
                    },
                );
            }
            if let Some(sid) = stray_shutdown {
                let _ = write_response(
                    &worker_out,
                    &worker_queue,
                    &RpcResponse::err(
                        sid,
                        "unavailable",
                        "Native helper worker exited unexpectedly during shutdown.",
                    ),
                );
            }

            // Explicitly drop backend BEFORE exit_beacon drops so COM/handles finish releasing first.
            if catch_unwind(AssertUnwindSafe(|| drop(backend))).is_err() {
                exit_beacon.panicked = true;
                exit_beacon.cleanup_failed = true;
            }
        });

    let Ok(worker_handle) = worker else {
        eprintln!("Failed to spawn cua-worker thread");
        return 1;
    };

    match init_rx.recv_timeout(init_timeout) {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            eprintln!(
                "icode-cua-helper init failed [{}]: {}",
                err.code, err.message
            );
            let _ = wait_worker_bounded(&queue_pair, worker_handle, join_timeout);
            return 1;
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            eprintln!(
                "icode-cua-helper init timed out after {}ms",
                init_timeout.as_millis()
            );
            return 2;
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            eprintln!("cua-worker thread terminated during initialization");
            let _ = wait_worker_bounded(&queue_pair, worker_handle, join_timeout);
            return 1;
        }
    }

    // Spawn dedicated stdin control-plane thread so a broken stdout / worker crash wakes the
    // coordinator via Condvar immediately even if the host leaves stdin open!
    let stdin_queue = Arc::clone(&queue_pair);
    let stdin_out = Arc::clone(&out);
    let stdin_spawned = thread::Builder::new()
        .name("cua-stdin".to_string())
        .spawn(move || {
            let mut reader = reader;
            let (lock, cv) = &*stdin_queue;
            loop {
                let line = match read_bounded_line(&mut reader, MAX_REQ_LINE_BYTES) {
                    Ok(Some(l)) => l,
                    Ok(None) => break,
                    Err(err) => {
                        let _ = write_response(
                            &stdin_out,
                            &stdin_queue,
                            &RpcResponse::err(0, "bad_request", err.to_string()),
                        );
                        break;
                    }
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let req: RpcRequest = match serde_json::from_str(trimmed) {
                    Ok(r) => r,
                    Err(err) => {
                        if !write_response(
                            &stdin_out,
                            &stdin_queue,
                            &RpcResponse::err(
                                0,
                                "bad_request",
                                format!("Invalid JSON request: {err}"),
                            ),
                        ) {
                            break;
                        }
                        continue;
                    }
                };

                if req.method == "cancel" {
                    let target = match parse_cancel_target(&req.params) {
                        Ok(t) => t,
                        Err(err) => {
                            if !write_response(
                                &stdin_out,
                                &stdin_queue,
                                &RpcResponse::err(req.id, err.code, err.message),
                            ) {
                                break;
                            }
                            continue;
                        }
                    };
                    let (had_active, dropped_items) = {
                        let Ok(mut q) = lock.lock() else {
                            break;
                        };
                        match target {
                            CancelTarget::Id(tid) => {
                                let active_match = if q.active_id == Some(tid) {
                                    if let Some(flag) = &q.active_cancel {
                                        flag.store(true, Ordering::SeqCst);
                                    }
                                    true
                                } else {
                                    false
                                };
                                let mut removed = Vec::new();
                                let mut i = 0;
                                while i < q.pending.len() {
                                    if q.pending[i].req.id == tid {
                                        if let Some(item) = q.pending.remove(i) {
                                            removed.push(item);
                                        }
                                    } else {
                                        i += 1;
                                    }
                                }
                                (active_match, removed)
                            }
                            CancelTarget::All => {
                                let had = if let Some(flag) = &q.active_cancel {
                                    flag.store(true, Ordering::SeqCst);
                                    true
                                } else {
                                    false
                                };
                                let removed: Vec<QueuedRequest> = q.pending.drain(..).collect();
                                (had, removed)
                            }
                        }
                    };
                    let dropped_count = dropped_items.len();
                    if !fail_queued_items(
                        &stdin_out,
                        &stdin_queue,
                        dropped_items,
                        "Request cancelled before execution.",
                    ) {
                        break;
                    }
                    if !write_response(
                        &stdin_out,
                        &stdin_queue,
                        &RpcResponse::ok(
                            req.id,
                            json!({
                                "cancelled": true,
                                "had_active": had_active,
                                "dropped_queued": dropped_count,
                            }),
                        ),
                    ) {
                        break;
                    }
                    continue;
                }

                if req.method == "shutdown" {
                    let (drained, already_stopping) = {
                        let Ok(mut q) = lock.lock() else {
                            break;
                        };
                        if let Some(flag) = &q.active_cancel {
                            flag.store(true, Ordering::SeqCst);
                        }
                        let removed: Vec<QueuedRequest> = q.pending.drain(..).collect();
                        q.shutdown_requested = true;
                        let stopping = q.worker_stopping || q.worker_exited || q.io_broken;
                        if !stopping {
                            q.shutdown_id = Some(req.id);
                        }
                        cv.notify_all();
                        (removed, stopping)
                    };
                    let _ = fail_queued_items(
                        &stdin_out,
                        &stdin_queue,
                        drained,
                        "Native helper is shutting down.",
                    );
                    if already_stopping {
                        // Worker is already past shutdown_id consumption: reply directly so shutdown gets exactly one response.
                        let _ = write_response(
                            &stdin_out,
                            &stdin_queue,
                            &RpcResponse::err(
                                req.id,
                                "unavailable",
                                "Native helper worker is already stopping or exited.",
                            ),
                        );
                    }
                    return;
                }

                // Ordinary request gets its own isolated cancel token and bounded queue admission.
                let req_id = req.id;
                enum EnqueueOutcome {
                    Enqueued,
                    QueueFull,
                    WorkerGone,
                }
                let outcome = {
                    let Ok(mut q) = lock.lock() else {
                        break;
                    };
                    if q.worker_stopping || q.worker_exited || q.io_broken {
                        EnqueueOutcome::WorkerGone
                    } else if q.pending.len() >= MAX_QUEUED_REQUESTS {
                        EnqueueOutcome::QueueFull
                    } else {
                        q.pending.push_back(QueuedRequest {
                            req,
                            cancel: Arc::new(AtomicBool::new(false)),
                        });
                        // Both coordinator and worker wait on ``cv`` with distinct predicates; always notify_all!
                        cv.notify_all();
                        EnqueueOutcome::Enqueued
                    }
                };
                match outcome {
                    EnqueueOutcome::Enqueued => {}
                    EnqueueOutcome::QueueFull => {
                        if !write_response(
                            &stdin_out,
                            &stdin_queue,
                            &RpcResponse::err(
                                req_id,
                                "unavailable",
                                "Native helper request queue is full.",
                            ),
                        ) {
                            break;
                        }
                    }
                    EnqueueOutcome::WorkerGone => {
                        let _ = write_response(
                            &stdin_out,
                            &stdin_queue,
                            &RpcResponse::err(
                                req_id,
                                "unavailable",
                                "Native helper worker is no longer running.",
                            ),
                        );
                        break;
                    }
                }
            }

            if let Ok(mut q) = lock.lock() {
                q.eof = true;
                cv.notify_all();
            }
        });

    if stdin_spawned.is_err() {
        eprintln!("Failed to spawn cua-stdin thread");
        let (lock, cv) = &*queue_pair;
        if let Ok(mut q) = lock.lock() {
            q.eof = true;
            cv.notify_all();
        }
        let _ = wait_worker_bounded(&queue_pair, worker_handle, join_timeout);
        return 1;
    }

    // Coordinator waits on Condvar for ANY terminal trigger: stdin EOF, shutdown, io_broken, or worker exit/panic.
    let (lock, cv) = &*queue_pair;
    let (drained_on_stop, stopped_by_panic) = {
        if let Ok(guard) = lock.lock() {
            match cv.wait_while(guard, |q| {
                !q.eof
                    && !q.shutdown_requested
                    && !q.io_broken
                    && !q.worker_panicked
                    && !q.worker_exited
            }) {
                Ok(mut q) => {
                    let was_panic = q.worker_panicked;
                    if !q.shutdown_requested {
                        q.eof = true;
                        if let Some(flag) = &q.active_cancel {
                            flag.store(true, Ordering::SeqCst);
                        }
                        let items: Vec<QueuedRequest> = q.pending.drain(..).collect();
                        cv.notify_all();
                        (items, was_panic)
                    } else {
                        (Vec::new(), was_panic)
                    }
                }
                Err(_) => (Vec::new(), false),
            }
        } else {
            (Vec::new(), false)
        }
    };
    if !drained_on_stop.is_empty() {
        let _ = fail_queued_items(
            &out,
            &queue_pair,
            drained_on_stop,
            if stopped_by_panic {
                "Native helper worker panicked; queued request aborted."
            } else {
                "Native helper stopping due to EOF or broken I/O."
            },
        );
    }

    wait_worker_bounded(&queue_pair, worker_handle, join_timeout)
}

fn run_server<R, W, B, F>(reader: R, writer: W, backend_factory: F) -> i32
where
    R: BufRead + Send + 'static,
    W: Write + Send + 'static,
    B: DesktopPlatform + 'static,
    F: FnOnce() -> Result<B, HelperError> + Send + 'static,
{
    run_server_with_timeouts(
        reader,
        writer,
        backend_factory,
        INIT_TIMEOUT,
        WORKER_JOIN_TIMEOUT,
    )
}

fn main() {
    let reader = BufReader::new(io::stdin());
    let rc = run_server(reader, io::stdout(), PlatformBackend::new);
    if rc != 0 {
        std::process::exit(rc);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::{ActResult, AppActionResult, ClipboardResult, ObserveResult};
    use crate::protocol::{DesktopState, WindowInfo};
    use std::io::Cursor;

    struct SharedBuffer(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedBuffer {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct FailingWriter;
    impl Write for FailingWriter {
        fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "broken pipe"))
        }
        fn flush(&mut self) -> io::Result<()> {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "broken pipe"))
        }
    }

    struct ChannelReader {
        rx: mpsc::Receiver<Vec<u8>>,
        cur: Vec<u8>,
        pos: usize,
    }

    impl ChannelReader {
        fn new(rx: mpsc::Receiver<Vec<u8>>) -> Self {
            Self {
                rx,
                cur: Vec::new(),
                pos: 0,
            }
        }
    }

    impl io::Read for ChannelReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            while self.pos >= self.cur.len() {
                match self.rx.recv() {
                    Ok(chunk) => {
                        self.cur = chunk;
                        self.pos = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let n = (self.cur.len() - self.pos).min(buf.len());
            buf[..n].copy_from_slice(&self.cur[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    struct MockBackend {
        act_started: Arc<AtomicBool>,
        act_saw_cancel: Arc<AtomicBool>,
        act_gate: Option<Arc<AtomicBool>>,
        panic_on_list: bool,
        fail_release: bool,
        release_gate: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
        release_calls: Arc<Mutex<usize>>,
        observe_screenshot_bytes: usize,
    }

    #[test]
    fn desktop_mutations_share_the_request_cancellation_latch() {
        for (method, action) in [
            ("app", "open"),
            ("app", "focus"),
            ("app", "close"),
            ("clipboard", "write"),
        ] {
            let cancel = Arc::new(AtomicBool::new(false));
            let request = RpcRequest {
                id: 1,
                method: method.into(),
                params: json!({"action":action}),
            };
            dispatch(&mut MockBackend::default(), &request, &cancel);
            assert!(cancel.load(Ordering::SeqCst), "{method} {action}");
        }
    }

    impl Default for MockBackend {
        fn default() -> Self {
            Self {
                act_started: Arc::new(AtomicBool::new(false)),
                act_saw_cancel: Arc::new(AtomicBool::new(false)),
                act_gate: None,
                panic_on_list: false,
                fail_release: false,
                release_gate: None,
                release_calls: Arc::new(Mutex::new(0)),
                observe_screenshot_bytes: 0,
            }
        }
    }

    impl DesktopPlatform for MockBackend {
        fn hello(&mut self, _params: &HelloParams) -> Result<DesktopState, HelperError> {
            Ok(DesktopState {
                platform: "mock".to_string(),
                ..Default::default()
            })
        }

        fn list_apps(&mut self) -> Result<(DesktopState, Vec<WindowInfo>), HelperError> {
            if let Some(gate) = &self.act_gate {
                self.act_started.store(true, Ordering::SeqCst);
                let deadline = std::time::Instant::now() + Duration::from_secs(2);
                while !gate.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(5));
                }
            }
            if self.panic_on_list {
                panic!("simulated worker panic");
            }
            Ok((DesktopState::default(), Vec::new()))
        }

        fn observe(
            &mut self,
            _params: &ObserveParams,
            _cancel: &Arc<AtomicBool>,
        ) -> Result<ObserveResult, HelperError> {
            let screenshot =
                (self.observe_screenshot_bytes > 0).then(|| crate::protocol::ScreenshotPayload {
                    capture_ms: 1,
                    encode_ms: 1,
                    zoom: 1,
                    data_base64: "A".repeat(self.observe_screenshot_bytes),
                    mime_type: "image/png".to_string(),
                    width: 3840,
                    height: 2160,
                    scale_factor: 1.0,
                    origin_x: 0,
                    origin_y: 0,
                });
            Ok(ObserveResult {
                state: DesktopState::default(),
                screenshot,
            })
        }

        fn act(
            &mut self,
            _params: &ActParams,
            cancel: &Arc<AtomicBool>,
        ) -> Result<ActResult, HelperError> {
            self.act_started.store(true, Ordering::SeqCst);
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while std::time::Instant::now() < deadline {
                if cancel.load(Ordering::SeqCst) {
                    self.act_saw_cancel.store(true, Ordering::SeqCst);
                    return Ok(ActResult {
                        state: DesktopState::default(),
                        steps: Vec::new(),
                        stop_reason: "step_failed".to_string(),
                        warning: "cancelled".to_string(),
                        total_steps: 1,
                    });
                }
                thread::sleep(Duration::from_millis(5));
            }
            Ok(ActResult {
                state: DesktopState::default(),
                steps: Vec::new(),
                stop_reason: String::new(),
                warning: String::new(),
                total_steps: 1,
            })
        }

        fn app(
            &mut self,
            _params: &AppParams,
            cancel: &AtomicBool,
        ) -> Result<AppActionResult, HelperError> {
            cancel.store(true, Ordering::SeqCst);
            Ok(AppActionResult {
                state: DesktopState::default(),
                warning: String::new(),
            })
        }

        fn clipboard(
            &mut self,
            _params: &ClipboardParams,
            cancel: &AtomicBool,
        ) -> Result<ClipboardResult, HelperError> {
            cancel.store(true, Ordering::SeqCst);
            Ok(ClipboardResult {
                text: String::new(),
                truncated: false,
            })
        }

        fn wait(
            &mut self,
            _params: &WaitParams,
            _cancel: &Arc<AtomicBool>,
        ) -> Result<AppActionResult, HelperError> {
            Ok(AppActionResult {
                state: DesktopState::default(),
                warning: String::new(),
            })
        }

        fn release_held_inputs(&mut self) -> Result<(), HelperError> {
            *self.release_calls.lock().unwrap() += 1;
            if let Some((started, resume)) = self.release_gate.take() {
                started.send(()).unwrap();
                let _ = resume.recv();
            }
            if self.fail_release {
                return Err(HelperError::new("unavailable", "simulated release failure"));
            }
            Ok(())
        }
    }

    fn wait_for_reply_id(buf: &Arc<Mutex<Vec<u8>>>, target_id: u64) -> Value {
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            let text = String::from_utf8_lossy(&buf.lock().unwrap()).to_string();
            for line in text.lines() {
                if let Ok(v) = serde_json::from_str::<Value>(line)
                    && v["id"] == target_id
                {
                    return v;
                }
            }
            thread::sleep(Duration::from_millis(5));
        }
        panic!("Timed out waiting for reply id={target_id}");
    }

    #[test]
    fn bounded_line_reader_rejects_oversized_frames() {
        let payload = format!("{}\n", "a".repeat(200));
        let mut cursor = Cursor::new(payload.into_bytes());
        let err = read_bounded_line(&mut cursor, 64).expect_err("oversized line must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn bounded_line_reader_accepts_valid_jsonl() {
        let mut cursor = Cursor::new(b"{\"id\":1}\n{\"id\":2}\n".to_vec());
        assert_eq!(
            read_bounded_line(&mut cursor, 128).unwrap().as_deref(),
            Some("{\"id\":1}\n")
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 128).unwrap().as_deref(),
            Some("{\"id\":2}\n")
        );
        assert_eq!(read_bounded_line(&mut cursor, 128).unwrap(), None);
    }

    #[test]
    fn targeted_cancel_works_independently_of_shutdown_and_rejects_invalid_id() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let out_writer = SharedBuffer(Arc::clone(&out_buf));
        let act_started = Arc::new(AtomicBool::new(false));
        let act_saw_cancel = Arc::new(AtomicBool::new(false));
        let s_started = Arc::clone(&act_started);
        let s_cancel = Arc::clone(&act_saw_cancel);

        let srv = thread::spawn(move || {
            run_server(
                BufReader::new(ChannelReader::new(rx)),
                out_writer,
                move || {
                    Ok(MockBackend {
                        act_started: s_started,
                        act_saw_cancel: s_cancel,
                        ..Default::default()
                    })
                },
            )
        });

        // 1. Start slow act (id=1).
        tx.send(b"{\"id\":1,\"method\":\"act\",\"params\":{\"steps\":[]}}\n".to_vec())
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while !act_started.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(act_started.load(Ordering::SeqCst));

        // 2. Invalid cancel id ("1" string) MUST return bad_request and NOT cancel id=1!
        tx.send(b"{\"id\":2,\"method\":\"cancel\",\"params\":{\"id\":\"1\"}}\n".to_vec())
            .unwrap();
        let r2 = wait_for_reply_id(&out_buf, 2);
        assert_eq!(r2["ok"], false);
        assert_eq!(r2["error"]["code"], "bad_request");
        assert!(!act_saw_cancel.load(Ordering::SeqCst));

        // 3. Unrelated targeted cancel (id=99) MUST NOT cancel id=1!
        tx.send(b"{\"id\":3,\"method\":\"cancel\",\"params\":{\"id\":99}}\n".to_vec())
            .unwrap();
        let r3 = wait_for_reply_id(&out_buf, 3);
        assert_eq!(r3["ok"], true);
        assert_eq!(r3["result"]["had_active"], false);
        assert!(!act_saw_cancel.load(Ordering::SeqCst));

        // 4. Targeted cancel(id=1) followed immediately by ordinary request id=5 (NO shutdown yet!):
        //    id=1 MUST settle as cancelled BEFORE shutdown is ever sent, proving id=5 did NOT clear it!
        tx.send(b"{\"id\":4,\"method\":\"cancel\",\"params\":{\"id\":1}}\n".to_vec())
            .unwrap();
        tx.send(b"{\"id\":5,\"method\":\"hello\",\"params\":{}}\n".to_vec())
            .unwrap();

        let r1 = wait_for_reply_id(&out_buf, 1);
        assert_eq!(r1["ok"], true);
        assert_eq!(r1["result"]["warning"], "cancelled");
        assert!(act_saw_cancel.load(Ordering::SeqCst));

        // Ordinary follow-up id=5 still succeeds!
        let r5 = wait_for_reply_id(&out_buf, 5);
        assert_eq!(r5["ok"], true);

        // 5. Clean shutdown.
        tx.send(b"{\"id\":6,\"method\":\"shutdown\",\"params\":{}}\n".to_vec())
            .unwrap();
        drop(tx);
        assert_eq!(srv.join().unwrap(), 0);
    }

    #[test]
    fn worker_panic_drains_already_queued_request_and_exits_nonzero() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let out_writer = SharedBuffer(Arc::clone(&out_buf));
        let started = Arc::new(AtomicBool::new(false));
        let gate = Arc::new(AtomicBool::new(false));
        let s_started = Arc::clone(&started);
        let s_gate = Arc::clone(&gate);

        let srv = thread::spawn(move || {
            run_server(
                BufReader::new(ChannelReader::new(rx)),
                out_writer,
                move || {
                    Ok(MockBackend {
                        act_started: s_started,
                        act_gate: Some(s_gate),
                        panic_on_list: true,
                        ..Default::default()
                    })
                },
            )
        });

        // Enqueue id=10 (blocks on gate) then wait until worker is actively inside id=10,
        // THEN enqueue id=11 (guaranteed to sit in pending queue), THEN release gate to panic!
        tx.send(b"{\"id\":10,\"method\":\"list_apps\",\"params\":{}}\n".to_vec())
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while !started.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(started.load(Ordering::SeqCst));

        tx.send(b"{\"id\":11,\"method\":\"hello\",\"params\":{}}\n".to_vec())
            .unwrap();
        thread::sleep(Duration::from_millis(25));
        gate.store(true, Ordering::SeqCst);

        let r10 = wait_for_reply_id(&out_buf, 10);
        assert_eq!(r10["ok"], false);
        assert!(
            r10["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("panicked")
        );
        let r11 = wait_for_reply_id(&out_buf, 11);
        assert_eq!(r11["ok"], false);
        assert!(
            r11["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("worker panicked"),
            "id=11 must be drained by worker panic handler, got {r11}"
        );

        drop(tx);
        assert_ne!(srv.join().unwrap(), 0);
    }

    #[test]
    fn queue_full_rejects_excess_without_killing_server() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let out_writer = SharedBuffer(Arc::clone(&out_buf));
        let act_started = Arc::new(AtomicBool::new(false));
        let s_started = Arc::clone(&act_started);

        let srv = thread::spawn(move || {
            run_server(
                BufReader::new(ChannelReader::new(rx)),
                out_writer,
                move || {
                    Ok(MockBackend {
                        act_started: s_started,
                        ..Default::default()
                    })
                },
            )
        });

        tx.send(b"{\"id\":1,\"method\":\"act\",\"params\":{\"steps\":[]}}\n".to_vec())
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while !act_started.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        // Fill all 16 pending slots + 1 overflow (id=100).
        for id in 2..(2 + MAX_QUEUED_REQUESTS as u64) {
            tx.send(format!("{{\"id\":{id},\"method\":\"hello\",\"params\":{{}}}}\n").into_bytes())
                .unwrap();
        }
        tx.send(b"{\"id\":100,\"method\":\"hello\",\"params\":{}}\n".to_vec())
            .unwrap();
        let r100 = wait_for_reply_id(&out_buf, 100);
        assert_eq!(r100["ok"], false);
        assert!(
            r100["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("queue is full")
        );

        // Server MUST still be alive and accept shutdown cleanly!
        tx.send(b"{\"id\":200,\"method\":\"shutdown\",\"params\":{}}\n".to_vec())
            .unwrap();
        let r200 = wait_for_reply_id(&out_buf, 200);
        assert_eq!(r200["ok"], true);
        drop(tx);
        assert_eq!(srv.join().unwrap(), 0);
    }

    #[test]
    fn init_timeout_cleanup_failure_and_broken_writer_all_exit_nonzero() {
        // 1. Bounded init timeout (returns 2 promptly when backend_factory hangs).
        let start = std::time::Instant::now();
        let rc_init = run_server_with_timeouts(
            Cursor::new(b"".as_slice()),
            SharedBuffer(Arc::new(Mutex::new(Vec::new()))),
            || -> Result<MockBackend, HelperError> {
                thread::sleep(Duration::from_millis(400));
                Ok(MockBackend::default())
            },
            Duration::from_millis(40),
            Duration::from_millis(50),
        );
        assert_eq!(rc_init, 2);
        assert!(start.elapsed() < Duration::from_millis(300));

        // 2. Cleanup failure on shutdown/EOF is sticky -> exits non-zero.
        let rc_clean = run_server(
            Cursor::new(b"{\"id\":1,\"method\":\"shutdown\",\"params\":{}}\n".as_slice()),
            SharedBuffer(Arc::new(Mutex::new(Vec::new()))),
            || {
                Ok(MockBackend {
                    fail_release: true,
                    ..Default::default()
                })
            },
        );
        assert_ne!(rc_clean, 0);

        // 3. Broken stdout writer MUST wake coordinator and exit non-zero promptly even while stdin stays OPEN!
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let start_io = std::time::Instant::now();
        let srv = thread::spawn(move || {
            run_server(
                BufReader::new(ChannelReader::new(rx)),
                FailingWriter,
                || Ok(MockBackend::default()),
            )
        });
        tx.send(b"{\"id\":1,\"method\":\"hello\",\"params\":{}}\n".to_vec())
            .unwrap();
        // Deliberately keep ``tx`` alive (stdin stays open!) until server finishes!
        let rc_io = srv.join().unwrap();
        assert_ne!(rc_io, 0, "broken writer must exit non-zero");
        assert!(
            start_io.elapsed() < Duration::from_millis(500),
            "broken writer must wake blocked stdin coordinator promptly without waiting for EOF"
        );
        drop(tx);
    }

    #[test]
    fn panic_notifies_coordinator_during_slow_cleanup_and_stopping_shutdown_gets_reply() {
        // Case A: dispatch panic wakes coordinator immediately even if final release_held_inputs blocks!
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let out_writer = SharedBuffer(Arc::clone(&out_buf));
        let (started_tx, started_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let srv = thread::spawn(move || {
            let rc = run_server_with_timeouts(
                BufReader::new(ChannelReader::new(rx)),
                out_writer,
                move || {
                    Ok(MockBackend {
                        panic_on_list: true,
                        release_gate: Some((started_tx, resume_rx)),
                        ..Default::default()
                    })
                },
                Duration::from_secs(2),
                Duration::from_millis(80),
            );
            done_tx.send(rc).unwrap();
        });
        tx.send(b"{\"id\":1,\"method\":\"list_apps\",\"params\":{}}\n".to_vec())
            .unwrap();
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        tx.send(b"{\"id\":2,\"method\":\"shutdown\",\"params\":{}}\n".to_vec())
            .unwrap();

        // Prove the coordinator exits with stdin open and cleanup still blocked.
        // Timing the whole server startup also measures thread scheduling and panic reporting.
        let rc = done_rx.recv_timeout(Duration::from_millis(450));
        drop(resume_tx);
        srv.join().unwrap();
        assert_eq!(rc.unwrap(), 2);

        // Shutdown id=2 sent while worker was stopping MUST receive an explicit error reply!
        let r2 = wait_for_reply_id(&out_buf, 2);
        assert_eq!(r2["ok"], false);
        drop(tx);
    }

    #[test]
    fn oversize_response_returns_recoverable_same_id_error_within_limit() {
        let small = RpcResponse::ok(7, json!({"state": "ok"}));
        let small_line = encode_response_line(&small, 1024).unwrap();
        assert!(small_line.ends_with(b"\n"));
        let parsed: Value = serde_json::from_slice(&small_line).unwrap();
        assert_eq!(parsed["id"], 7);
        assert_eq!(parsed["ok"], true);

        let large = RpcResponse::ok(
            42,
            json!({"state": {}, "screenshot": {"data_base64": "A".repeat(4096)}}),
        );
        let fallback_line = encode_response_line(&large, 512).unwrap();
        assert!(fallback_line.len() <= 512);
        let parsed: Value = serde_json::from_slice(&fallback_line).unwrap();
        assert_eq!(parsed["id"], 42);
        assert_eq!(parsed["ok"], false);
        assert_eq!(parsed["error"]["code"], "unavailable");
        assert!(
            parsed["error"]["message"]
                .as_str()
                .unwrap()
                .contains("region")
        );
    }

    #[test]
    fn oversize_observe_response_keeps_server_alive_for_subsequent_list_apps() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let out_writer = SharedBuffer(Arc::clone(&out_buf));
        let srv = thread::spawn(move || {
            run_server_with_timeouts(
                BufReader::new(ChannelReader::new(rx)),
                out_writer,
                || {
                    Ok(MockBackend {
                        // Matches a high-noise 3840x2160 PNG (~44 MiB base64) exceeding the 32 MiB JSONL cap.
                        observe_screenshot_bytes: 44_243_144,
                        ..Default::default()
                    })
                },
                Duration::from_secs(2),
                Duration::from_secs(2),
            )
        });

        tx.send(
            b"{\"id\":1,\"method\":\"observe\",\"params\":{\"mode\":\"screenshot\"}}\n".to_vec(),
        )
        .unwrap();
        let r1 = wait_for_reply_id(&out_buf, 1);
        assert_eq!(r1["ok"], false);
        assert_eq!(r1["error"]["code"], "unavailable");
        assert!(r1["error"]["message"].as_str().unwrap().contains("region"));

        tx.send(b"{\"id\":2,\"method\":\"list_apps\",\"params\":{}}\n".to_vec())
            .unwrap();
        let r2 = wait_for_reply_id(&out_buf, 2);
        assert_eq!(r2["ok"], true);

        tx.send(b"{\"id\":3,\"method\":\"shutdown\",\"params\":{}}\n".to_vec())
            .unwrap();
        let r3 = wait_for_reply_id(&out_buf, 3);
        assert_eq!(r3["ok"], true);
        drop(tx);
        assert_eq!(srv.join().unwrap(), 0);
    }
}
