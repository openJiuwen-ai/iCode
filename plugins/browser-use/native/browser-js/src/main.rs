// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
// Restricted pure-compute Boa JS helper for iCode Browser Use v0.3.
// Exposes NO std/os/fs/net/fetch/require/process/eval/Function capabilities.

use boa_engine::context::ContextBuilder;
use boa_engine::js_string;
use boa_engine::object::builtins::JsPromise;
use boa_engine::{Context, JsError, JsResult, JsValue, NativeFunction, Source};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use std::cell::RefCell;
use std::io::{self, BufRead, BufReader, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

const PROTOCOL_VERSION: u32 = 1;
const BOA_VERSION: &str = "0.22.0";
const MAX_FRAME_BYTES: usize = 256 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 20_000;
const MAX_TIMEOUT_MS: u64 = 120_000;
const MAX_PROXY_CALLS: u64 = 128;
const MAX_RECURSION_LIMIT: usize = 128;
const MAX_STACK_SIZE_LIMIT: usize = 2048;
const MAX_LOOP_ITERATIONS: u64 = 10_000_000;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum HostFrame {
    Hello {
        v: u32,
    },
    Run {
        v: u32,
        run: String,
        code: String,
        #[serde(default)]
        timeout_ms: Option<u64>,
        #[serde(default = "default_readonly")]
        readonly: bool,
    },
    Result {
        v: u32,
        run: String,
        seq: u64,
        ok: bool,
        #[serde(default)]
        value: JsonValue,
        #[serde(default)]
        error: Option<String>,
    },
    Cancel {
        v: u32,
        #[serde(default)]
        run: Option<String>,
    },
}

fn default_readonly() -> bool {
    true
}

#[derive(Serialize)]
struct OutCall<'a> {
    v: u32,
    op: &'static str,
    run: &'a str,
    seq: u64,
    method: &'a str,
    handle: Option<u64>,
    args: JsonValue,
}

enum ReaderEvent {
    Frame(HostFrame),
    Eof,
    Error(String),
}

struct BridgeState {
    run_id: String,
    deadline: Instant,
    next_seq: u64,
    aborted: bool,
    abort_reason: Option<String>,
    cancel_flag: Arc<AtomicBool>,
    rx: mpsc::Receiver<ReaderEvent>,
}

fn read_bounded_line<R: BufRead>(reader: &mut R, limit: usize) -> io::Result<Option<String>> {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            let s = String::from_utf8(buf)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid utf-8 frame"))?;
            return Ok(Some(s));
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() + pos > limit {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "frame exceeds 256 KiB limit"));
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(take);
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            let s = String::from_utf8(buf)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid utf-8 frame"))?;
            return Ok(Some(s));
        }
        let n = available.len();
        if buf.len() + n > limit {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "frame exceeds 256 KiB limit"));
        }
        buf.extend_from_slice(available);
        reader.consume(n);
    }
}

fn write_json_line(payload: &JsonValue) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(payload)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "outgoing frame exceeds 256 KiB limit"));
    }
    bytes.push(b'\n');
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    handle.write_all(&bytes)?;
    handle.flush()
}

fn spawn_reader(cancel_flag: Arc<AtomicBool>) -> mpsc::Receiver<ReaderEvent> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        loop {
            match read_bounded_line(&mut reader, MAX_FRAME_BYTES) {
                Ok(None) => {
                    cancel_flag.store(true, Ordering::SeqCst);
                    let _ = tx.send(ReaderEvent::Eof);
                    break;
                }
                Ok(Some(line)) => {
                    if line.is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<HostFrame>(&line) {
                        Ok(HostFrame::Cancel { v, run }) => {
                            cancel_flag.store(true, Ordering::SeqCst);
                            if tx.send(ReaderEvent::Frame(HostFrame::Cancel { v, run })).is_err() {
                                break;
                            }
                        }
                        Ok(frame) => {
                            if tx.send(ReaderEvent::Frame(frame)).is_err() {
                                break;
                            }
                        }
                        Err(err) => {
                            cancel_flag.store(true, Ordering::SeqCst);
                            let _ = tx.send(ReaderEvent::Error(format!("invalid_frame: {err}")));
                            break;
                        }
                    }
                }
                Err(err) => {
                    cancel_flag.store(true, Ordering::SeqCst);
                    let _ = tx.send(ReaderEvent::Error(format!("read_error: {err}")));
                    break;
                }
            }
        }
    });
    rx
}

fn perform_rpc(
    state: &Arc<Mutex<BridgeState>>,
    method: String,
    handle: Option<u64>,
    args_json: String,
) -> Result<JsonValue, String> {
    let args: JsonValue =
        serde_json::from_str(&args_json).map_err(|e| format!("invalid_args_json: {e}"))?;

    let mut st = state.lock().map_err(|_| "bridge_poisoned".to_string())?;
    if st.aborted {
        return Err(st.abort_reason.clone().unwrap_or_else(|| "run_aborted".to_string()));
    }
    if st.cancel_flag.load(Ordering::SeqCst) {
        st.aborted = true;
        st.abort_reason = Some("cancelled".to_string());
        return Err("cancelled".to_string());
    }
    if Instant::now() >= st.deadline {
        st.aborted = true;
        st.abort_reason = Some("timeout".to_string());
        return Err("timeout".to_string());
    }
    if st.next_seq >= MAX_PROXY_CALLS {
        st.aborted = true;
        st.abort_reason = Some("call_limit_exceeded".to_string());
        return Err("call_limit_exceeded".to_string());
    }
    st.next_seq += 1;
    let seq = st.next_seq;
    let run_id = st.run_id.clone();

    let call = OutCall {
        v: PROTOCOL_VERSION,
        op: "call",
        run: &run_id,
        seq,
        method: &method,
        handle,
        args,
    };
    let payload = serde_json::to_value(call).map_err(|e| format!("encode_call: {e}"))?;
    if let Err(err) = write_json_line(&payload) {
        st.aborted = true;
        st.abort_reason = Some(format!("write_error: {err}"));
        return Err(format!("write_error: {err}"));
    }

    let remaining = st.deadline.saturating_duration_since(Instant::now());
    match st.rx.recv_timeout(remaining) {
        Ok(ReaderEvent::Frame(HostFrame::Result {
            v,
            run,
            seq: rseq,
            ok,
            value,
            error,
        })) => {
            if v != PROTOCOL_VERSION || run != run_id || rseq != seq {
                st.aborted = true;
                st.abort_reason = Some("protocol_mismatch".to_string());
                return Err("protocol_mismatch".to_string());
            }
            if ok {
                Ok(value)
            } else {
                Err(error.unwrap_or_else(|| "host_error".to_string()))
            }
        }
        Ok(ReaderEvent::Frame(HostFrame::Cancel { .. })) | Ok(ReaderEvent::Eof) => {
            st.aborted = true;
            st.abort_reason = Some("cancelled".to_string());
            Err("cancelled".to_string())
        }
        Ok(ReaderEvent::Error(msg)) => {
            st.aborted = true;
            st.abort_reason = Some(msg.clone());
            Err(msg)
        }
        Ok(_) => {
            st.aborted = true;
            st.abort_reason = Some("unexpected_frame".to_string());
            Err("unexpected_frame".to_string())
        }
        Err(_) => {
            st.aborted = true;
            st.abort_reason = Some("timeout".to_string());
            Err("timeout".to_string())
        }
    }
}

const BOOTSTRAP_JS: &str = r#"
(function(rpcRaw, readonlyFlag) {
  "use strict";

  function callAsync(method, handle, args) {
    try {
      const jsonArgs = JSON.stringify(args === undefined ? {} : args);
      const raw = rpcRaw(method, handle === null ? -1 : handle, jsonArgs);
      const parsed = JSON.parse(raw);
      if (parsed && parsed.ok === true) {
        return Promise.resolve(parsed.value);
      }
      return Promise.reject(new Error((parsed && parsed.error) || "host_error"));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  function wrapNode(handleId) {
    if (typeof handleId !== "number" || !Number.isInteger(handleId) || handleId <= 0) {
      throw new Error("invalid_handle");
    }
    const node = {
      text: () => callAsync("node.text", handleId, {}),
      attr: (name) => callAsync("node.attr", handleId, { name: String(name) }),
      value: () => callAsync("node.value", handleId, {}),
      checked: () => callAsync("node.checked", handleId, {}),
      options: () => callAsync("node.options", handleId, {}),
      click: readonlyFlag ? undefined : () => callAsync("node.click", handleId, {}),
      fill: readonlyFlag ? undefined : (text) => callAsync("node.fill", handleId, { text: String(text) }),
      selectValue: readonlyFlag ? undefined : (value) => callAsync("node.selectValue", handleId, { value: String(value) }),
      press: readonlyFlag ? undefined : (key) => callAsync("node.press", handleId, { key: String(key) }),
      scroll: readonlyFlag ? undefined : () => callAsync("node.scroll", handleId, {}),
      one: async (css) => {
        const res = await callAsync("node.one", handleId, { css: String(css) });
        return wrapNode(res.handle);
      },
      queryAll: async (css, opts) => {
        const o = opts || {};
        const res = await callAsync("node.queryAll", handleId, {
          css: String(css),
          limit: o.limit,
          offset: o.offset,
        });
        return {
          items: res.handles.map(wrapNode),
          total: res.total,
          complete: res.complete,
        };
      },
      queryFields: (css, spec, opts) => {
        const o = opts || {};
        return callAsync("node.queryFields", handleId, {
          css: String(css),
          spec: spec,
          limit: o.limit,
          offset: o.offset,
        });
      },
    };
    if (readonlyFlag) {
      delete node.click;
      delete node.fill;
      delete node.selectValue;
      delete node.press;
      delete node.scroll;
    }
    return Object.freeze(node);
  }

  const browser = Object.freeze({
    tabs: () => callAsync("browser.tabs", null, {}),
  });

  const tabObj = {
    url: () => callAsync("tab.url", null, {}),
    title: () => callAsync("tab.title", null, {}),
    snapshot: (opts) => callAsync("tab.snapshot", null, opts || {}),
    screenshot: () => callAsync("tab.screenshot", null, {}),
    dialog: () => callAsync("tab.dialog", null, {}),
    waitFor: (css, opts) => {
      const o = opts || {};
      return callAsync("tab.waitFor", null, {
        css: String(css),
        state: o.state === undefined ? "visible" : String(o.state),
        timeoutMs: o.timeoutMs,
      });
    },
    one: async (css) => {
      const res = await callAsync("tab.one", null, { css: String(css) });
      return wrapNode(res.handle);
    },
    queryAll: async (css, opts) => {
      const o = opts || {};
      const res = await callAsync("tab.queryAll", null, {
        css: String(css),
        limit: o.limit,
        offset: o.offset,
      });
      return {
        items: res.handles.map(wrapNode),
        total: res.total,
        complete: res.complete,
      };
    },
    queryFields: (css, spec, opts) => {
      const o = opts || {};
      return callAsync("tab.queryFields", null, {
        css: String(css),
        spec: spec,
        limit: o.limit,
        offset: o.offset,
      });
    },
  };
  if (!readonlyFlag) {
    tabObj.respondDialog = (accept, promptText) =>
      callAsync("tab.respondDialog", null, {
        accept: Boolean(accept),
        promptText: promptText === undefined || promptText === null ? null : String(promptText),
      });
    tabObj.close = () => callAsync("tab.close", null, {});
  }
  const tab = Object.freeze(tabObj);

  // Erase and lock down dynamic code evaluation constructors.
  const deny = function() {
    throw new EvalError("dynamic code evaluation is disabled");
  };
  const ctors = [
    (function() {}).constructor,
    (async function() {}).constructor,
    (function*() {}).constructor,
    (async function*() {}).constructor,
  ];
  for (const ctor of ctors) {
    if (ctor && ctor.prototype) {
      try {
        Object.defineProperty(ctor.prototype, "constructor", {
          value: deny,
          writable: false,
          configurable: false,
        });
      } catch (_) {}
    }
  }
  try {
    Object.defineProperty(globalThis, "eval", {
      value: deny,
      writable: false,
      configurable: false,
    });
  } catch (_) {}
  try {
    Object.defineProperty(globalThis, "Function", {
      value: deny,
      writable: false,
      configurable: false,
    });
  } catch (_) {}

  return { browser, tab, readonly: Boolean(readonlyFlag) };
})
"#;

thread_local! {
    static ACTIVE_BRIDGE: RefCell<Option<Arc<Mutex<BridgeState>>>> = const { RefCell::new(None) };
    static ACTIVE_ENTRY_PROMISE: RefCell<Option<JsPromise>> = const { RefCell::new(None) };
}

struct EntryPromiseGuard;
impl Drop for EntryPromiseGuard {
    fn drop(&mut self) {
        ACTIVE_ENTRY_PROMISE.with(|slot| {
            *slot.borrow_mut() = None;
        });
    }
}

fn format_js_error(err: JsError, context: &mut Context) -> String {
    if let Ok(val) = err.clone().into_opaque(context) {
        if let Ok(s) = val.to_string(context) {
            return s.to_std_string_escaped();
        }
    }
    err.to_string()
}

fn value_to_json(val: &JsValue, context: &mut Context) -> Result<JsonValue, String> {
    if val.is_undefined() || val.is_null() {
        return Ok(JsonValue::Null);
    }
    match val.to_json(context) {
        Ok(Some(v)) => Ok(v),
        Ok(None) => Ok(JsonValue::Null),
        Err(err) => Err(format!("result_not_serializable: {}", format_js_error(err, context))),
    }
}

fn execute_run(
    run_id: String,
    code: String,
    timeout_ms: u64,
    readonly: bool,
    cancel_flag: Arc<AtomicBool>,
    rx: mpsc::Receiver<ReaderEvent>,
) -> JsonValue {
    let clamped_ms = timeout_ms.clamp(50, MAX_TIMEOUT_MS);
    let deadline = Instant::now() + Duration::from_millis(clamped_ms);

    let mut context = match ContextBuilder::default().build() {
        Ok(c) => c,
        Err(err) => {
            return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "context_init_failed", "error": err.to_string()});
        }
    };

    context.runtime_limits_mut().set_recursion_limit(MAX_RECURSION_LIMIT);
    context.runtime_limits_mut().set_stack_size_limit(MAX_STACK_SIZE_LIMIT);
    context.runtime_limits_mut().set_loop_iteration_limit(MAX_LOOP_ITERATIONS);

    let bridge = Arc::new(Mutex::new(BridgeState {
        run_id: run_id.clone(),
        deadline,
        next_seq: 0,
        aborted: false,
        abort_reason: None,
        cancel_flag: Arc::clone(&cancel_flag),
        rx,
    }));

    ACTIVE_BRIDGE.with(|slot| {
        *slot.borrow_mut() = Some(Arc::clone(&bridge));
    });
    struct BridgeGuard;
    impl Drop for BridgeGuard {
        fn drop(&mut self) {
            ACTIVE_BRIDGE.with(|slot| {
                *slot.borrow_mut() = None;
            });
        }
    }
    let _guard = BridgeGuard;

    let rpc_fn = NativeFunction::from_copy_closure(
        |_this, args, ctx| -> JsResult<JsValue> {
            // B1: revoke all new proxy calls the instant the async entry promise settles
            // (Fulfilled or Rejected), before queued microtask callbacks can write.
            let settled = ACTIVE_ENTRY_PROMISE.with(|slot| {
                slot.borrow()
                    .as_ref()
                    .is_some_and(|p| !matches!(p.state(), boa_engine::builtins::promise::PromiseState::Pending))
            });
            if settled {
                return Ok(JsValue::from(js_string!(
                    json!({
                        "ok": false,
                        "error": "entry_settled: script entry already settled; new proxy calls are forbidden"
                    })
                    .to_string()
                )));
            }
            let method = args
                .first()
                .map(|v| v.to_string(ctx))
                .transpose()?
                .map(|s| s.to_std_string_escaped())
                .unwrap_or_default();
            let handle_i64 = args.get(1).and_then(|v| v.as_number()).map(|n| n as i64).unwrap_or(-1);
            let args_json = args
                .get(2)
                .map(|v| v.to_string(ctx))
                .transpose()?
                .map(|s| s.to_std_string_escaped())
                .unwrap_or_else(|| "{}".to_string());
            let h = if handle_i64 > 0 { Some(handle_i64 as u64) } else { None };
            let res = ACTIVE_BRIDGE.with(|slot| {
                let maybe = slot.borrow().clone();
                match maybe {
                    Some(br) => perform_rpc(&br, method, h, args_json),
                    None => Err("bridge_unavailable".to_string()),
                }
            });
            match res {
                Ok(v) => Ok(JsValue::from(js_string!(json!({"ok": true, "value": v}).to_string()))),
                Err(e) => Ok(JsValue::from(js_string!(json!({"ok": false, "error": e}).to_string()))),
            }
        },
    );
    let rpc_val = JsValue::from(rpc_fn.to_js_function(context.realm()));

    let bootstrap_fn = match context.eval(Source::from_bytes(BOOTSTRAP_JS.as_bytes())) {
        Ok(v) => v,
        Err(err) => {
            let msg = format_js_error(err, &mut context);
            return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "bootstrap_failed", "error": msg});
        }
    };
    let Some(bootstrap_obj) = bootstrap_fn.as_callable() else {
        return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "bootstrap_failed", "error": "bootstrap not callable"});
    };

    let env_val = match bootstrap_obj.call(&JsValue::undefined(), &[rpc_val, JsValue::from(readonly)], &mut context) {
        Ok(v) => v,
        Err(err) => {
            let msg = format_js_error(err, &mut context);
            return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "bootstrap_failed", "error": msg});
        }
    };

    let Some(env_obj) = env_val.as_object() else {
        return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "bootstrap_failed", "error": "env not object"});
    };
    let browser = match env_obj.get(js_string!("browser"), &mut context) {
        Ok(v) => v,
        Err(err) => {
            return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "bootstrap_failed", "error": format_js_error(err, &mut context)});
        }
    };
    let tab = match env_obj.get(js_string!("tab"), &mut context) {
        Ok(v) => v,
        Err(err) => {
            return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "bootstrap_failed", "error": format_js_error(err, &mut context)});
        }
    };

    // globalThis.eval, Function, AsyncFunction, GeneratorFunction constructors are locked down in BOOTSTRAP_JS.

    let wrapped = format!("(async function(browser, tab) {{\n\"use strict\";\n{code}\n}})");
    let entry_val = match context.eval(Source::from_bytes(wrapped.as_bytes())) {
        Ok(v) => v,
        Err(err) => {
            let msg = format_js_error(err, &mut context);
            return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "syntax_error", "error": msg});
        }
    };
    let Some(entry_fn) = entry_val.as_callable() else {
        return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "syntax_error", "error": "entry is not callable"});
    };

    let promise_val = match entry_fn.call(&JsValue::undefined(), &[browser, tab], &mut context) {
        Ok(v) => v,
        Err(err) => {
            let msg = format_js_error(err, &mut context);
            return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "runtime_error", "error": msg});
        }
    };

    let Some(promise_obj) = promise_val.as_object() else {
        return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "runtime_error", "error": "expected Promise"});
    };
    let Ok(promise) = JsPromise::from_object(promise_obj.clone()) else {
        return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "runtime_error", "error": "expected JsPromise"});
    };

    if matches!(promise.state(), boa_engine::builtins::promise::PromiseState::Pending) {
        ACTIVE_ENTRY_PROMISE.with(|slot| {
            *slot.borrow_mut() = Some(promise.clone());
        });
        let _entry_guard = EntryPromiseGuard;
        let _ = context.run_jobs();
    }

    if cancel_flag.load(Ordering::SeqCst) {
        return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "cancelled", "error": "cancelled"});
    }
    if Instant::now() >= deadline {
        return json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "timeout", "error": "timeout"});
    }

    match promise.state() {
        boa_engine::builtins::promise::PromiseState::Fulfilled(val) => match value_to_json(&val, &mut context) {
            Ok(j) => json!({"v": PROTOCOL_VERSION, "op": "done", "run": run_id, "value": j}),
            Err(e) => json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "result_error", "error": e}),
        },
        boa_engine::builtins::promise::PromiseState::Rejected(reason) => {
            let msg = reason
                .to_string(&mut context)
                .map(|s| s.to_std_string_escaped())
                .unwrap_or_else(|_| "rejected".to_string());
            let code: String = if cancel_flag.load(Ordering::SeqCst) {
                "cancelled".to_string()
            } else if Instant::now() >= deadline {
                "timeout".to_string()
            } else if let Ok(st) = bridge.lock() {
                if st.aborted {
                    st.abort_reason.clone().unwrap_or_else(|| "runtime_error".to_string())
                } else {
                    "runtime_error".to_string()
                }
            } else {
                "runtime_error".to_string()
            };
            json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": code, "error": msg})
        }
        boa_engine::builtins::promise::PromiseState::Pending => {
            json!({"v": PROTOCOL_VERSION, "op": "error", "run": run_id, "code": "unresolved_promise", "error": "script returned an unresolved promise"})
        }
    }
}

fn main() {
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let rx = spawn_reader(Arc::clone(&cancel_flag));

    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(ReaderEvent::Frame(HostFrame::Hello { v })) if v == PROTOCOL_VERSION => {
            let reply = json!({
                "v": PROTOCOL_VERSION,
                "op": "hello",
                "engine": "boa",
                "version": BOA_VERSION,
                "max_calls": MAX_PROXY_CALLS,
                "max_loop_iterations": MAX_LOOP_ITERATIONS,
            });
            if write_json_line(&reply).is_err() {
                std::process::exit(1);
            }
        }
        _ => {
            let _ = write_json_line(&json!({"v": PROTOCOL_VERSION, "op": "error", "code": "handshake_failed", "error": "expected hello v1"}));
            std::process::exit(2);
        }
    }

    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(ReaderEvent::Frame(HostFrame::Run {
            v,
            run,
            code,
            timeout_ms,
            readonly,
        })) if v == PROTOCOL_VERSION => {
            let run_id = run.clone();
            let timeout = timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
            let out = execute_run(run, code, timeout, readonly, cancel_flag, rx);
            if let Err(err) = write_json_line(&out) {
                if err.kind() == io::ErrorKind::InvalidData {
                    let err_frame = json!({
                        "v": PROTOCOL_VERSION,
                        "op": "error",
                        "run": run_id,
                        "code": "frame_too_large",
                        "error": err.to_string(),
                    });
                    let _ = write_json_line(&err_frame);
                }
                std::process::exit(1);
            }
        }
        Ok(ReaderEvent::Frame(HostFrame::Cancel { .. })) | Ok(ReaderEvent::Eof) => {
            std::process::exit(0);
        }
        _ => {
            let _ = write_json_line(&json!({"v": PROTOCOL_VERSION, "op": "error", "code": "protocol_error", "error": "expected run v1"}));
            std::process::exit(2);
        }
    }
}
