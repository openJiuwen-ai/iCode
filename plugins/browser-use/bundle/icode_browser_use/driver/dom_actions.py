# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unified post-wire dispatch-truth helpers and mandatory completion decoders (C1/R03/R04).

Every mutating operation creates a single ``ActionRecord``, transitions to
``unknown`` unconditionally at ``on_before_wire``, runs a mandatory
operation-specific ``decode_completion`` verifier BEFORE finalizing, and NEVER
downgrades a post-wire timeout, malformed reply, disconnect, or cancellation back
to ``not_sent``.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Awaitable, Callable
from typing import Any

from ..cdp import CDPClient, CDPConnectionClosed, CDPTimeout
from ..protocol import ActionRecord, BrowserError, ReadbackState
from .tabs import DomRejectedBeforeMutationError, TabRecord, call_isolated_dom, call_isolated_dom_async

_VALID_READBACKS = frozenset({"matched", "mismatched", "unavailable"})


class WriteDispatchError(BrowserError):
    """Structured error carrying the authoritative ``ActionRecord`` for a failed write."""

    def __init__(
        self,
        record: ActionRecord,
        code: str,
        message: str,
        *,
        halt_writes: bool = False,
    ) -> None:
        super().__init__(code, message)
        self.record = record
        self.halt_writes = halt_writes


def _make_unknown(
    seq: int,
    action_op: str,
    *,
    run_id: str = "",
    tab_id: str = "",
    phase: str = "",
    reason: str = "",
    instance_gen: int = 0,
) -> ActionRecord:
    return ActionRecord(
        seq=seq,
        op=action_op,
        dispatch="unknown",
        readback="unavailable",
        run_id=run_id,
        tab_id=tab_id,
        phase=phase,
        reason=reason,
        instance_gen=instance_gen,
    )


async def call_sync_or_not_sent(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    run_id: str,
    doc_epoch: int,
    op: str,
    payload: dict[str, Any],
    seq: int,
    action_op: str,
    halt_on_unavailable: bool = False,
) -> dict[str, Any]:
    """Run a non-mutating preparation step; any failure proves zero mutation occurred."""
    try:
        return await call_isolated_dom(
            client,
            tab,
            runtime_source=runtime_source,
            runtime_sha256=runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op=op,
            payload=payload,
        )
    except BrowserError as exc:
        raise WriteDispatchError(
            ActionRecord(seq, action_op, "not_sent", run_id=run_id, tab_id=tab.tab_id, phase=op, reason=exc.code),
            exc.code,
            exc.message,
            halt_writes=(halt_on_unavailable and exc.code in {"unavailable", "stale_node", "unsupported_capability"}),
        ) from exc


async def call_async_or_not_sent(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    run_id: str,
    doc_epoch: int,
    op: str,
    payload: dict[str, Any],
    seq: int,
    action_op: str,
    halt_on_unavailable: bool = False,
) -> dict[str, Any]:
    """Run an async non-mutating preparation step (e.g., focus + microtask drain); failure proves zero mutation."""
    try:
        return await call_isolated_dom_async(
            client,
            tab,
            runtime_source=runtime_source,
            runtime_sha256=runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op=op,
            payload=payload,
        )
    except BrowserError as exc:
        raise WriteDispatchError(
            ActionRecord(seq, action_op, "not_sent", run_id=run_id, tab_id=tab.tab_id, phase=op, reason=exc.code),
            exc.code,
            exc.message,
            halt_writes=(halt_on_unavailable and exc.code in {"unavailable", "stale_node", "unsupported_capability"}),
        ) from exc


async def _run_wire_write(
    *,
    seq: int,
    action_op: str,
    run_id: str,
    tab_id: str,
    instance_gen: int,
    invoke: Callable[[Callable[[], None]], Awaitable[Any]],
    decode_completion: Callable[[Any], tuple[ReadbackState, dict[str, Any]]],
    on_unknown: Callable[[ActionRecord], None] | None,
) -> tuple[ActionRecord, dict[str, Any]]:
    """Single authoritative post-wire lifecycle + mandatory completion decoder wrapper (C1/R03)."""
    if not run_id or seq <= 0:
        raise WriteDispatchError(
            ActionRecord(seq, action_op, "not_sent", run_id=run_id, tab_id=tab_id, phase="missing_identity"),
            "protocol_error",
            f"Write action {action_op} requires non-empty run_id and seq > 0.",
            halt_writes=True,
        )
    sent = False

    def _mark_sent() -> None:
        nonlocal sent
        sent = True

    try:
        raw_res = await invoke(_mark_sent)
        readback, payload = decode_completion(raw_res)
        return (
            ActionRecord(
                seq,
                action_op,
                "acknowledged",
                readback=readback,
                run_id=run_id,
                tab_id=tab_id,
                phase="completed",
                instance_gen=instance_gen,
            ),
            payload,
        )
    except DomRejectedBeforeMutationError as exc:
        raise WriteDispatchError(
            ActionRecord(
                seq,
                action_op,
                "not_sent",
                run_id=run_id,
                tab_id=tab_id,
                phase="pre_mutation_rejected",
                reason=exc.code,
                instance_gen=instance_gen,
            ),
            exc.code,
            exc.message,
        ) from exc
    except asyncio.CancelledError:
        if sent and on_unknown is not None:
            on_unknown(
                _make_unknown(
                    seq,
                    action_op,
                    run_id=run_id,
                    tab_id=tab_id,
                    phase="cancelled_after_wire",
                    reason="cancelled",
                    instance_gen=instance_gen,
                )
            )
        raise
    except (CDPTimeout, CDPConnectionClosed, BrowserError, KeyError, TypeError, ValueError) as exc:
        code = exc.code if isinstance(exc, BrowserError) else "protocol_error"
        if sent:
            unk = _make_unknown(
                seq,
                action_op,
                run_id=run_id,
                tab_id=tab_id,
                phase="after_wire",
                reason=f"{code}: {exc}",
                instance_gen=instance_gen,
            )
            if on_unknown is not None:
                on_unknown(unk)
            raise WriteDispatchError(
                unk,
                code,
                f"{action_op} outcome unknown after send: {exc}",
                halt_writes=True,
            ) from exc
        raise WriteDispatchError(
            ActionRecord(
                seq,
                action_op,
                "not_sent",
                run_id=run_id,
                tab_id=tab_id,
                phase="before_wire",
                reason=code,
                instance_gen=instance_gen,
            ),
            code,
            str(exc),
        ) from exc


def _decode_readback(res: Any, *, key: str, op_name: str) -> tuple[ReadbackState, dict[str, Any]]:
    if not isinstance(res, dict):
        raise BrowserError("protocol_error", f"{op_name} returned non-object response.")
    val = res.get("value")
    if not isinstance(val, dict):
        raise BrowserError("protocol_error", f"{op_name} missing inner 'value' object.")
    rb = val.get("readback")
    if not isinstance(rb, str) or rb not in _VALID_READBACKS:
        raise BrowserError("protocol_error", f"{op_name} missing or invalid 'readback' field: {rb!r}")
    typed_rb: ReadbackState = "matched" if rb == "matched" else ("mismatched" if rb == "mismatched" else "unavailable")
    return typed_rb, {key: True, "readback": typed_rb}


async def fill_dom_node(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    run_id: str,
    doc_epoch: int,
    handle: int,
    text: str,
    seq: int,
    instance_gen: int = 0,
    timeout_s: float = 8.0,
    on_unknown: Callable[[ActionRecord], None] | None = None,
) -> tuple[ActionRecord, dict[str, Any]]:
    if tab.pending_dialog is not None:
        raise WriteDispatchError(
            ActionRecord(seq, "node.fill", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="dialog_open"),
            "dialog_open",
            "A JavaScript dialog is open; respond before filling.",
        )
    await call_async_or_not_sent(
        client,
        tab,
        runtime_source=runtime_source,
        runtime_sha256=runtime_sha256,
        run_id=run_id,
        doc_epoch=doc_epoch,
        op="prepareFocus",
        payload={"handle": handle},
        seq=seq,
        action_op="node.fill",
        halt_on_unavailable=True,
    )
    return await _run_wire_write(
        seq=seq,
        action_op="node.fill",
        run_id=run_id,
        tab_id=tab.tab_id,
        instance_gen=instance_gen,
        invoke=lambda mark_sent: call_isolated_dom_async(
            client,
            tab,
            runtime_source=runtime_source,
            runtime_sha256=runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op="applyFill",
            payload={"handle": handle, "text": text},
            timeout_s=timeout_s,
            on_before_wire=mark_sent,
        ),
        decode_completion=lambda res: _decode_readback(res, key="filled", op_name="applyFill"),
        on_unknown=on_unknown,
    )


async def select_dom_node_value(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    run_id: str,
    doc_epoch: int,
    handle: int,
    value: str,
    seq: int,
    instance_gen: int = 0,
    timeout_s: float = 8.0,
    on_unknown: Callable[[ActionRecord], None] | None = None,
) -> tuple[ActionRecord, dict[str, Any]]:
    if tab.pending_dialog is not None:
        raise WriteDispatchError(
            ActionRecord(seq, "node.selectValue", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="dialog_open"),
            "dialog_open",
            "A JavaScript dialog is open; respond before selecting.",
        )
    return await _run_wire_write(
        seq=seq,
        action_op="node.selectValue",
        run_id=run_id,
        tab_id=tab.tab_id,
        instance_gen=instance_gen,
        invoke=lambda mark_sent: call_isolated_dom_async(
            client,
            tab,
            runtime_source=runtime_source,
            runtime_sha256=runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op="applySelectValue",
            payload={"handle": handle, "value": value},
            timeout_s=timeout_s,
            on_before_wire=mark_sent,
        ),
        decode_completion=lambda res: _decode_readback(res, key="selected", op_name="applySelectValue"),
        on_unknown=on_unknown,
    )


async def scroll_dom_node(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    run_id: str,
    doc_epoch: int,
    handle: int,
    seq: int,
    instance_gen: int = 0,
    timeout_s: float = 8.0,
    on_unknown: Callable[[ActionRecord], None] | None = None,
) -> tuple[ActionRecord, dict[str, Any]]:
    def _decode_scroll(res: Any) -> tuple[ReadbackState, dict[str, Any]]:
        if not isinstance(res, dict) or res.get("value") is not True:
            raise BrowserError("protocol_error", "scrollNode did not confirm boolean true.")
        return "unavailable", {"scrolled": True}

    return await _run_wire_write(
        seq=seq,
        action_op="node.scroll",
        run_id=run_id,
        tab_id=tab.tab_id,
        instance_gen=instance_gen,
        invoke=lambda mark_sent: call_isolated_dom(
            client,
            tab,
            runtime_source=runtime_source,
            runtime_sha256=runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op="scrollNode",
            payload={"handle": handle},
            timeout_s=timeout_s,
            on_before_wire=mark_sent,
        ),
        decode_completion=_decode_scroll,
        on_unknown=on_unknown,
    )


async def respond_tab_dialog(
    client: CDPClient,
    tab: TabRecord,
    *,
    accept: bool,
    prompt_text: str | None,
    seq: int,
    run_id: str,
    instance_gen: int = 0,
    timeout_s: float = 5.0,
    on_unknown: Callable[[ActionRecord], None] | None = None,
) -> tuple[ActionRecord, dict[str, Any]]:
    if tab.pending_dialog is None:
        raise WriteDispatchError(
            ActionRecord(seq, "tab.respondDialog", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="no_dialog"),
            "not_found",
            "No JavaScript dialog is currently open on this tab.",
        )
    params: dict[str, Any] = {"accept": accept}
    if prompt_text is not None:
        params["promptText"] = prompt_text
    tab.dialog_closed_event.clear()

    def _decode_dialog(res: Any) -> tuple[ReadbackState, dict[str, Any]]:
        # CDP Page.handleJavaScriptDialog validly returns an empty dict {}.
        if not isinstance(res, dict):
            raise BrowserError("protocol_error", "handleJavaScriptDialog returned non-object response.")
        return "unavailable", {"responded": True}

    rec, payload = await _run_wire_write(
        seq=seq,
        action_op="tab.respondDialog",
        run_id=run_id,
        tab_id=tab.tab_id,
        instance_gen=instance_gen,
        invoke=lambda mark_sent: client.send(
            "Page.handleJavaScriptDialog",
            params,
            session_id=tab.session_id,
            timeout=timeout_s,
            on_before_wire=mark_sent,
        ),
        decode_completion=_decode_dialog,
        on_unknown=on_unknown,
    )
    with contextlib.suppress(TimeoutError):
        await asyncio.wait_for(tab.dialog_closed_event.wait(), timeout=0.25)
    await asyncio.sleep(0.05)
    payload["nextDialog"] = tab.pending_dialog
    return rec, payload


async def close_browser_tab(
    client: CDPClient,
    tab: TabRecord,
    *,
    seq: int,
    run_id: str,
    instance_gen: int = 0,
    on_confirmed: Callable[[], None],
    timeout_s: float = 5.0,
    on_unknown: Callable[[ActionRecord], None] | None = None,
) -> tuple[ActionRecord, dict[str, Any]]:
    def _decode_close(res: Any) -> tuple[ReadbackState, dict[str, Any]]:
        if not isinstance(res, dict) or res.get("success") is not True:
            raise BrowserError("protocol_error", f"Target.closeTarget did not return success=true (got {res!r}).")
        return "unavailable", {"closed": True, "tabId": tab.tab_id}

    rec, payload = await _run_wire_write(
        seq=seq,
        action_op="tab.close",
        run_id=run_id,
        tab_id=tab.tab_id,
        instance_gen=instance_gen,
        invoke=lambda mark_sent: client.send(
            "Target.closeTarget",
            {"targetId": tab.target_id},
            timeout=timeout_s,
            on_before_wire=mark_sent,
        ),
        decode_completion=_decode_close,
        on_unknown=on_unknown,
    )
    on_confirmed()
    return rec, payload


_KEY_SPECS: dict[str, tuple[str, str, int, str, int]] = {
    "Enter": ("Enter", "Enter", 13, "\r", 0),
    "Tab": ("Tab", "Tab", 9, "", 0),
    "Shift+Tab": ("Tab", "Tab", 9, "", 8),
    "Escape": ("Escape", "Escape", 27, "", 0),
    "Backspace": ("Backspace", "Backspace", 8, "", 0),
    "Delete": ("Delete", "Delete", 46, "", 0),
    "ArrowUp": ("ArrowUp", "ArrowUp", 38, "", 0),
    "ArrowDown": ("ArrowDown", "ArrowDown", 40, "", 0),
    "ArrowLeft": ("ArrowLeft", "ArrowLeft", 37, "", 0),
    "ArrowRight": ("ArrowRight", "ArrowRight", 39, "", 0),
    "Home": ("Home", "Home", 36, "", 0),
    "End": ("End", "End", 35, "", 0),
    "PageUp": ("PageUp", "PageUp", 33, "", 0),
    "PageDown": ("PageDown", "PageDown", 34, "", 0),
    " ": (" ", "Space", 32, " ", 0),
}

_ENTER_ALIASES: frozenset[str] = frozenset({"Enter", "Return", "NumpadEnter", "\r", "\n"})


def normalize_press_key(key: str) -> tuple[str, dict[str, Any], dict[str, Any]] | None:
    """Normalize supported key aliases into canonical key + CDP keyDown/keyUp params."""
    if not key:
        return None
    if key in _ENTER_ALIASES:
        return (
            "Enter",
            {"type": "keyDown", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "text": "\r"},
            {"type": "keyUp", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13},
        )
    canonical = " " if key in {"Space", "Spacebar", " "} else key
    spec = _KEY_SPECS.get(canonical)
    if spec is not None:
        cdp_key, code, vk, text, modifiers = spec
        down_params: dict[str, Any] = {
            "type": "keyDown",
            "key": cdp_key,
            "code": code,
            "windowsVirtualKeyCode": vk,
        }
        up_params: dict[str, Any] = {
            "type": "keyUp",
            "key": cdp_key,
            "code": code,
            "windowsVirtualKeyCode": vk,
        }
        if text:
            down_params["text"] = text
        if modifiers:
            down_params["modifiers"] = modifiers
            up_params["modifiers"] = modifiers
        return canonical, down_params, up_params
    if len(canonical) == 1 and ord(canonical) >= 0x20 and ord(canonical) != 0x7F and canonical.isprintable():
        return (
            canonical,
            {
                "type": "keyDown",
                "key": canonical,
                "code": canonical,
                "windowsVirtualKeyCode": ord(canonical),
                "text": canonical,
            },
            {"type": "keyUp", "key": canonical, "code": canonical, "windowsVirtualKeyCode": ord(canonical)},
        )
    return None
