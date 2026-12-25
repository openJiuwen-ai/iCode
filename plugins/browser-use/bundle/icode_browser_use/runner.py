# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single run-and-teardown owner for sandboxed JS execution over JSON-Line pipes.

Uses non-blocking pipe polling (``await asyncio.sleep(0.005)``) so Windows handles
are never waited on inside ``run_in_executor`` / ``to_thread``. Revokes ``run_id``
capabilities immediately on exit/error/cancel, asks the sole ``InputDispatcher``
to quarantine any non-clean in-flight input state (never emitting a speculative release), terminates the
JobObject, and returns an immutable host-authored ``RunReceipt`` preserving recorded actions and screenshots.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import time
import uuid
from collections.abc import Callable
from typing import Any

from .broker import PROTOCOL_VERSION, RunBroker, classify_result_field, parse_json_object_strict
from .policy import (
    BrowserConfig,
    Owner,
    url_origin,
    validate_helper_binary,
    validate_query_code,
    validate_run_code,
    validate_write_origin,
)
from .protocol import BrowserDriver, BrowserError, RunReceipt
from .sandbox_win32 import SandboxError, SandboxProcess, spawn_sandboxed


class _BoundedLineReader:
    """Streaming UTF-8 line reader enforcing a hard byte cap before allocation completes."""

    def __init__(self, proc: SandboxProcess, *, max_bytes: int) -> None:
        self._proc = proc
        self._max_bytes = max_bytes
        self._buf = bytearray()

    async def read_line(self, *, deadline: float) -> bytes | None:
        while True:
            nl = self._buf.find(b"\n")
            if nl >= 0:
                if nl > self._max_bytes:
                    raise BrowserError("frame_too_large", f"Helper frame exceeded {self._max_bytes} bytes.")
                line = bytes(self._buf[:nl]).rstrip(b"\r")
                del self._buf[: nl + 1]
                return line
            if len(self._buf) > self._max_bytes:
                raise BrowserError("frame_too_large", f"Helper frame exceeded {self._max_bytes} bytes.")
            if time.monotonic() >= deadline:
                raise BrowserError("timeout", "JS helper exceeded execution deadline.")
            chunk, eof = self._proc.poll_read_pipe(stderr=False, max_bytes=65536)
            if chunk:
                self._buf.extend(chunk)
                if len(self._buf) > self._max_bytes and b"\n" not in self._buf[: self._max_bytes + 1]:
                    raise BrowserError("frame_too_large", f"Helper frame exceeded {self._max_bytes} bytes.")
                continue
            if eof:
                if not self._buf:
                    return None
                if len(self._buf) > self._max_bytes:
                    raise BrowserError("frame_too_large", f"Helper frame exceeded {self._max_bytes} bytes.")
                line = bytes(self._buf).rstrip(b"\r")
                self._buf.clear()
                return line
            await asyncio.sleep(0.005)


def _send_frame(proc: SandboxProcess, payload: dict[str, Any], *, max_bytes: int) -> None:
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > max_bytes:
        raise BrowserError("frame_too_large", f"Outgoing frame exceeds {max_bytes} bytes limit.")
    try:
        proc.write_stdin(raw + b"\n")
    except SandboxError as exc:
        raise BrowserError("sandbox_error", str(exc)) from exc


async def run_query_script(
    driver: BrowserDriver,
    owner: Owner,
    config: BrowserConfig,
    *,
    tab_id: str,
    code: str,
    run_id: str | None = None,
) -> RunReceipt:
    """Execute one read-only JS script inside L2 AppContainer + JobObject."""
    safe_code = validate_query_code(code, config)
    return await _run_script(driver, owner, config, tab_id=tab_id, code=safe_code, readonly=True, run_id=run_id)


async def run_write_script(
    driver: BrowserDriver,
    owner: Owner,
    config: BrowserConfig,
    *,
    tab_id: str,
    code: str,
    run_id: str | None = None,
    ledger_is_full: Callable[[], bool] | None = None,
) -> RunReceipt:
    """Execute one approved write-capable JS script inside L2 AppContainer + JobObject."""
    safe_code, _writes = validate_run_code(code, config)
    return await _run_script(
        driver,
        owner,
        config,
        tab_id=tab_id,
        code=safe_code,
        readonly=False,
        run_id=run_id,
        ledger_is_full=ledger_is_full,
    )


async def _run_script(
    driver: BrowserDriver,
    owner: Owner,
    config: BrowserConfig,
    *,
    tab_id: str,
    code: str,
    readonly: bool,
    run_id: str | None = None,
    ledger_is_full: Callable[[], bool] | None = None,
) -> RunReceipt:
    helper_exe = validate_helper_binary(owner.helper_path, expected_sha256=config.helper_sha256)
    info = await driver.tab_info(tab_id)
    if not readonly:
        validate_write_origin(info.url, config)
    tabs = await driver.list_tabs()
    rid = run_id or f"run-{uuid.uuid4().hex[:12]}"
    broker = RunBroker(
        driver=driver,
        owner_key=owner.key,
        run_id=rid,
        tab_id=tab_id,
        doc_epoch=info.doc_epoch,
        readonly=readonly,
        max_calls=config.max_calls,
        max_writes=config.max_writes,
        initial_origin=url_origin(info.url),
        initial_tab_ids=frozenset(t.tab_id for t in tabs),
        config=config,
        ledger_is_full=ledger_is_full,
        run_deadline=time.monotonic() + config.op_timeout,
    )

    deadline = broker.run_deadline if broker.run_deadline is not None else time.monotonic() + config.op_timeout
    proc: SandboxProcess | None = None
    fatal_codes = {"protocol_error", "call_limit_exceeded", "frame_too_large", "doc_changed", "write_halted"}
    try:
        try:
            proc = spawn_sandboxed(
                helper_exe,
                memory_limit_bytes=config.sandbox_memory_bytes,
                active_process_limit=1,
            )
        except SandboxError as exc:
            raise BrowserError("sandbox_error", f"Failed to start sandboxed JS helper: {exc}") from exc

        reader = _BoundedLineReader(proc, max_bytes=config.max_frame_bytes)
        _send_frame(proc, {"v": PROTOCOL_VERSION, "op": "hello"}, max_bytes=config.max_frame_bytes)
        hello_raw = await reader.read_line(deadline=min(deadline, time.monotonic() + 5.0))
        if hello_raw is None:
            raise BrowserError("sandbox_error", "JS helper exited during hello handshake.")
        hello = parse_json_object_strict(hello_raw, max_bytes=config.max_frame_bytes)
        if hello.get("v") != PROTOCOL_VERSION or hello.get("op") != "hello":
            raise BrowserError("protocol_error", f"Unexpected hello reply: {hello!r}")

        timeout_ms = max(50, int((deadline - time.monotonic()) * 1000))
        _send_frame(
            proc,
            {
                "v": PROTOCOL_VERSION,
                "op": "run",
                "run": rid,
                "code": code,
                "timeout_ms": timeout_ms,
                "readonly": readonly,
            },
            max_bytes=config.max_frame_bytes,
        )

        while True:
            raw = await reader.read_line(deadline=deadline)
            if raw is None:
                return _build_receipt(
                    rid,
                    tab_id,
                    broker,
                    status="interrupted",
                    stop_reason="helper_exited",
                    script_result=None,
                    partial=True,
                    next_hint="Helper exited before finishing. Inspect page state before retrying.",
                )
            frame = parse_json_object_strict(raw, max_bytes=config.max_frame_bytes)
            op_state, op = classify_result_field(frame, "op")
            if op_state != "present" or not isinstance(op, str):
                raise BrowserError("protocol_error", "Helper frame missing string 'op' field.")
            if op == "call":
                seq = frame.get("seq")
                reply_payload: dict[str, Any]
                try:
                    value = await broker.handle_call_frame(frame)
                    reply_payload = {
                        "v": PROTOCOL_VERSION,
                        "op": "result",
                        "run": rid,
                        "seq": seq,
                        "ok": True,
                        "value": value,
                    }
                except BrowserError as exc:
                    if exc.code in fatal_codes or any(a.dispatch == "unknown" for a in broker.actions):
                        return _build_receipt(
                            rid,
                            tab_id,
                            broker,
                            status="error",
                            stop_reason=f"{exc.code}: {exc.message}",
                            script_result=None,
                            partial=broker.calls_used > 0,
                            next_hint="Inspect actions and page state via browser_query before retrying.",
                        )
                    if exc.code == "timeout":
                        return _build_receipt(
                            rid,
                            tab_id,
                            broker,
                            status="interrupted",
                            stop_reason=f"{exc.code}: {exc.message}",
                            script_result=None,
                            partial=broker.calls_used > 0 or bool(broker.actions),
                            next_hint="Execution deadline reached; inspect actions and page state before retrying.",
                        )
                    reply_payload = {
                        "v": PROTOCOL_VERSION,
                        "op": "result",
                        "run": rid,
                        "seq": seq,
                        "ok": False,
                        "error": f"{exc.code}: {exc.message}",
                    }
                # Sent outside the inner handler so broken-pipe / frame_too_large unwinds to terminal receipt.
                _send_frame(proc, reply_payload, max_bytes=config.max_frame_bytes)
            elif op == "done":
                if frame.get("v") != PROTOCOL_VERSION or frame.get("run") != rid:
                    raise BrowserError("protocol_error", "Helper 'done' frame mismatch.")
                val_state, val = classify_result_field(frame, "value")
                if val_state == "unknown":
                    raise BrowserError("protocol_error", "Helper 'done' frame missing explicit 'value' field.")
                hint = (
                    "Inspect script_result; read-only run performed zero page mutations."
                    if readonly
                    else "Inspect authoritative actions and verify application receipt via browser_query."
                )
                return _build_receipt(
                    rid,
                    tab_id,
                    broker,
                    status="ok",
                    stop_reason="completed",
                    script_result=val,
                    partial=False,
                    next_hint=hint,
                )
            elif op == "error":
                err_code = str(frame.get("code") or "script_error")
                err_msg = str(frame.get("error") or "JS execution failed")
                return _build_receipt(
                    rid,
                    tab_id,
                    broker,
                    status="interrupted" if err_code in {"timeout", "cancelled"} else "error",
                    stop_reason=f"{err_code}: {err_msg}",
                    script_result=None,
                    partial=broker.calls_used > 0,
                    next_hint="Review stop_reason and actions; never auto-replay unknown writes.",
                )
            else:
                raise BrowserError("protocol_error", f"Unknown helper frame op: {op!r}")
    except asyncio.CancelledError:
        broker.revoke()
        raise
    except BrowserError as exc:
        if exc.code in {"timeout", "frame_too_large"} or broker.actions or broker.screenshots:
            return _build_receipt(
                rid,
                tab_id,
                broker,
                status="interrupted" if exc.code in {"timeout", "sandbox_error"} else "error",
                stop_reason=f"{exc.code}: {exc.message}",
                script_result=None,
                partial=broker.calls_used > 0 or bool(broker.actions) or bool(broker.screenshots),
                next_hint="Execution halted; inspect actions and page state before retrying.",
            )
        raise
    finally:
        broker.revoke()
        with contextlib.suppress(Exception):
            await driver.release_input_if_pressed()
        if proc is not None:
            try:
                await proc.akill_and_cleanup(timeout_s=3.0)
            except asyncio.CancelledError:
                proc.kill_and_cleanup(timeout_s=1.0)
                raise


def _build_receipt(
    run_id: str,
    tab_id: str,
    broker: RunBroker,
    *,
    status: Any,
    stop_reason: str,
    script_result: Any,
    partial: bool,
    next_hint: str,
) -> RunReceipt:
    return RunReceipt(
        run=run_id,
        tab=tab_id,
        status=status,
        stop_reason=stop_reason,
        actions=tuple(broker.actions),
        script_result=script_result,
        partial=partial,
        calls_used=broker.calls_used,
        next=next_hint,
        screenshots=tuple(broker.screenshots),
    )
