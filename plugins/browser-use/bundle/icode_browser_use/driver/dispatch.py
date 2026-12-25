# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-owner native input dispatcher for Browser Use v0.3.

This module is the ONLY file in the repository permitted to emit
``Input.dispatchMouseEvent`` (enforced by ``tests/test_v3_architecture_gates.py``).
Enforces mutually exclusive terminal states (``clean`` / ``pressed_unverified`` /
``release_authorized`` / ``destroy_only``): once a post-press target conflict, malformed post-press check,
or ``mousedown``/``keydown`` dialog interruption occurs, ``_enter_destroy_only()``
synchronously seals ALL release paths (including ``runner.finally`` and cancel
cleanups), records the ``unknown`` action on the owner ledger, and marks the
disposable browser instance tainted for immediate quarantine destruction.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from ..cdp import CDPClient, CDPConnectionClosed, CDPTimeout
from ..protocol import ActionRecord, BrowserError
from .context_proof import (
    require_named_targets_bound,
    require_named_targets_same,
    verify_focus_same_document,
    verify_named_targets,
)
from .dom_actions import WriteDispatchError, call_async_or_not_sent, call_sync_or_not_sent, classify_press_key
from .tabs import TabRecord, call_isolated_dom

__all__ = ["InputDispatcher", "WriteDispatchError"]

TerminalMode = Literal["clean", "pressed_unverified", "release_authorized", "destroy_only"]


@dataclass(frozen=True, slots=True)
class _HeldInput:
    kind: Literal["mouse", "key"]
    session_id: str
    params: dict[str, Any]


async def _await_or_dialog(
    coro: Any,
    dialog_event: asyncio.Event,
    *,
    timeout: float,
) -> tuple[bool, Any]:
    cmd_task = asyncio.create_task(coro)
    dlg_task = asyncio.create_task(dialog_event.wait())
    try:
        done, pending = await asyncio.wait(
            {cmd_task, dlg_task},
            timeout=timeout,
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        if cmd_task in done:
            return False, cmd_task.result()
        if dlg_task in done and dialog_event.is_set():
            return True, None
        raise CDPTimeout("input_dispatch", timeout)
    except asyncio.CancelledError:
        for task in (cmd_task, dlg_task):
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
        raise


class InputDispatcher:
    """Sole owner of mouse/key dispatch and mutually exclusive release/destroy terminal state."""

    def __init__(self) -> None:
        self._held: _HeldInput | None = None
        self._terminal_mode: TerminalMode = "clean"
        self._tainted: bool = False

    @property
    def has_pressed(self) -> bool:
        return self._held is not None

    @property
    def tainted(self) -> bool:
        return self._tainted

    def _enter_destroy_only(self) -> None:
        """Synchronously seal all release paths before any ``await`` (I04/I06)."""
        self._terminal_mode = "destroy_only"
        self._held = None
        self._tainted = True

    async def release_if_pressed(self, client: CDPClient | None) -> bool:
        """Cleanup hook: never emit speculative releases; quarantine any non-clean terminal state."""
        del client
        if self._terminal_mode in {"pressed_unverified", "release_authorized"}:
            self._enter_destroy_only()
        else:
            self._held = None
        return False

    async def click(
        self,
        client: CDPClient,
        tab: TabRecord,
        *,
        runtime_source: str,
        runtime_sha256: str,
        run_id: str,
        doc_epoch: int,
        handle: int,
        seq: int,
        timeout_s: float = 8.0,
        on_unknown: Callable[[ActionRecord], None] | None = None,
    ) -> tuple[ActionRecord, dict[str, Any]]:
        if not run_id or seq <= 0:
            raise WriteDispatchError(
                ActionRecord(seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="missing_identity"),
                "protocol_error",
                "node.click requires non-empty run_id and seq > 0.",
                halt_writes=True,
            )
        if self._terminal_mode == "destroy_only":
            raise WriteDispatchError(
                ActionRecord(seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="quarantined"),
                "unavailable",
                "Browser instance is tainted and scheduled for destruction.",
                halt_writes=True,
            )
        if tab.pending_dialog is not None:
            raise WriteDispatchError(
                ActionRecord(seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="dialog_open"),
                "dialog_open",
                "A JavaScript dialog is open; respond or inspect before clicking.",
            )
        prep = await call_sync_or_not_sent(
            client,
            tab,
            runtime_source=runtime_source,
            runtime_sha256=runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op="prepareClick",
            payload={"handle": handle},
            seq=seq,
            action_op="node.click",
            halt_on_unavailable=True,
        )
        val = prep.get("value")
        if not isinstance(val, dict):
            raise WriteDispatchError(
                ActionRecord(seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="prepareClick"),
                "protocol_error",
                "prepareClick did not return coordinates.",
                halt_writes=True,
            )
        x, y = float(val["x"]), float(val["y"])
        nt, nb = await require_named_targets_bound(
            client, tab, val.get("namedTargets"), run_id=run_id, doc_epoch=doc_epoch, seq=seq, timeout_s=timeout_s
        )

        try:
            await client.send(
                "Input.dispatchMouseEvent",
                {"type": "mouseMoved", "x": x, "y": y, "button": "none"},
                session_id=tab.session_id,
                timeout=min(3.0, timeout_s),
            )
        except BrowserError as exc:
            raise WriteDispatchError(
                ActionRecord(seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="mouseMoved"),
                exc.code,
                exc.message,
                halt_writes=True,
            ) from exc

        verify = await call_sync_or_not_sent(
            client,
            tab,
            runtime_source=runtime_source,
            runtime_sha256=runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op="verifyClick",
            payload={"handle": handle},
            seq=seq,
            action_op="node.click",
            halt_on_unavailable=True,
        )
        v_val = verify.get("value")
        if not isinstance(v_val, dict):
            raise WriteDispatchError(
                ActionRecord(seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="verifyClick"),
                "protocol_error",
                "verifyClick did not return coordinates.",
                halt_writes=True,
            )
        x2, y2 = float(v_val["x"]), float(v_val["y"])
        await require_named_targets_same(
            client,
            tab,
            v_val.get("namedTargets"),
            nt,
            nb,
            run_id=run_id,
            doc_epoch=doc_epoch,
            seq=seq,
            timeout_s=timeout_s,
        )
        release_params: dict[str, Any] = {
            "type": "mouseReleased",
            "x": x2,
            "y": y2,
            "button": "left",
            "clickCount": 1,
        }

        sent = False
        release_attempted = False

        def _unk(phase: str, reason: str) -> ActionRecord:
            return ActionRecord(
                seq, "node.click", "unknown", run_id=run_id, tab_id=tab.tab_id, phase=phase, reason=reason
            )

        def _mark_pressed() -> None:
            nonlocal sent
            sent = True
            # No release authority until verifyClickAfterPress explicitly confirms intact=True.
            self._terminal_mode = "pressed_unverified"
            self._held = None

        def _mark_release_attempted() -> None:
            nonlocal release_attempted
            release_attempted = True
            self._held = None

        tab.dialog_event.clear()
        try:
            dlg_opened, _ = await _await_or_dialog(
                client.send(
                    "Input.dispatchMouseEvent",
                    {"type": "mousePressed", "x": x2, "y": y2, "button": "left", "clickCount": 1},
                    session_id=tab.session_id,
                    timeout=min(4.0, timeout_s),
                    on_before_wire=_mark_pressed,
                ),
                tab.dialog_event,
                timeout=min(4.0, timeout_s),
            )
            if dlg_opened:
                # I06: dialog interrupted mousePressed before release! Never claim clicked=true; destroy instance.
                self._enter_destroy_only()
                rec = _unk("mousePressed", "dialog_interrupted_down")
                if on_unknown is not None:
                    on_unknown(rec)
                raise WriteDispatchError(
                    rec,
                    "dialog_open",
                    "Dialog opened during mousePressed before release; quarantining instance.",
                    halt_writes=True,
                )

            # R03/I04: strict fail-closed decoding! Default intact=False; only explicit intact is True allows release.
            intact = False
            post_reason = "missing_intact_evidence"
            try:
                post_chk = await call_isolated_dom(
                    client,
                    tab,
                    runtime_source=runtime_source,
                    runtime_sha256=runtime_sha256,
                    run_id=run_id,
                    doc_epoch=doc_epoch,
                    op="verifyClickAfterPress",
                    payload={"handle": handle, "x": x2, "y": y2},
                    timeout_s=min(2.0, timeout_s),
                )
                p_val = post_chk.get("value")
                if isinstance(p_val, dict) and p_val.get("intact") is True:
                    intact, _, post_reason = await verify_named_targets(
                        client,
                        tab,
                        p_val.get("namedTargets"),
                        nt,
                        nb,
                        expected_doc_epoch=doc_epoch,
                        timeout_s=min(2.0, timeout_s),
                    )
                elif isinstance(p_val, dict) and p_val.get("intact") is False:
                    post_reason = str(p_val.get("reason") or "target_changed")
                else:
                    post_reason = "malformed_post_press_response"
            except (CDPTimeout, CDPConnectionClosed, BrowserError) as exc:
                post_reason = f"post_press_check_failed: {exc.code}"

            if not intact:
                # I04: do NOT emit mouseReleased onto a changed/unverified target (prevents click-card -> POST /card)!
                self._enter_destroy_only()
                rec = _unk("verifyClickAfterPress", post_reason)
                if on_unknown is not None:
                    on_unknown(rec)
                raise WriteDispatchError(
                    rec,
                    "unavailable",
                    f"Target changed or unverified after mousePressed ({post_reason}); suppressing release and quarantining.",
                    halt_writes=True,
                )

            self._terminal_mode = "release_authorized"
            self._held = _HeldInput("mouse", tab.session_id, release_params)
            dlg_opened_rel, _ = await _await_or_dialog(
                client.send(
                    "Input.dispatchMouseEvent",
                    release_params,
                    session_id=tab.session_id,
                    timeout=min(4.0, timeout_s),
                    on_before_wire=_mark_release_attempted,
                ),
                tab.dialog_event,
                timeout=min(4.0, timeout_s),
            )
            self._terminal_mode = "clean"
            return (
                ActionRecord(seq, "node.click", "acknowledged", run_id=run_id, tab_id=tab.tab_id, phase="completed"),
                {"clicked": True, "dialogOpened": dlg_opened_rel or tab.pending_dialog is not None},
            )
        except asyncio.CancelledError:
            if sent:
                rec = _unk("mouseReleased" if release_attempted else "mousePressed", "cancelled")
                self._enter_destroy_only()
                if on_unknown is not None:
                    on_unknown(rec)
            raise
        except WriteDispatchError:
            raise
        except (CDPTimeout, CDPConnectionClosed, BrowserError) as exc:
            if sent:
                rec = _unk("mouseReleased" if release_attempted else "mousePressed", exc.code)
                self._enter_destroy_only()
                if on_unknown is not None:
                    on_unknown(rec)
                raise WriteDispatchError(
                    rec, exc.code, f"Click outcome unknown after send: {exc}", halt_writes=True
                ) from exc
            raise WriteDispatchError(
                ActionRecord(seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="before_wire"),
                exc.code,
                exc.message,
            ) from exc

    async def press(
        self,
        client: CDPClient,
        tab: TabRecord,
        *,
        runtime_source: str,
        runtime_sha256: str,
        run_id: str,
        doc_epoch: int,
        handle: int,
        key: str,
        seq: int,
        timeout_s: float = 5.0,
        on_unknown: Callable[[ActionRecord], None] | None = None,
    ) -> tuple[ActionRecord, dict[str, Any]]:
        if not run_id or seq <= 0:
            raise WriteDispatchError(
                ActionRecord(seq, "node.press", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="missing_identity"),
                "protocol_error",
                "node.press requires non-empty run_id and seq > 0.",
                halt_writes=True,
            )
        if self._terminal_mode == "destroy_only":
            raise WriteDispatchError(
                ActionRecord(seq, "node.press", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="quarantined"),
                "unavailable",
                "Browser instance is tainted and scheduled for destruction.",
                halt_writes=True,
            )
        if tab.pending_dialog is not None:
            raise WriteDispatchError(
                ActionRecord(seq, "node.press", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="dialog_open"),
                "dialog_open",
                "A JavaScript dialog is open; respond before pressing keys.",
            )
        norm_key, err_code, err_msg = classify_press_key(key)
        if norm_key is None:
            raise WriteDispatchError(
                ActionRecord(seq, "node.press", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="key_rejected"),
                err_code,
                err_msg,
                halt_writes=True,
            )
        canonical_key, down_params, up_params = norm_key
        await call_async_or_not_sent(
            client,
            tab,
            runtime_source=runtime_source,
            runtime_sha256=runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op="prepareFocus",
            payload={"handle": handle, "mode": "press", "key": canonical_key},
            seq=seq,
            action_op="node.press",
            halt_on_unavailable=True,
        )

        sent = False
        release_attempted = False

        def _unk(phase: str, reason: str) -> ActionRecord:
            return ActionRecord(
                seq, "node.press", "unknown", run_id=run_id, tab_id=tab.tab_id, phase=phase, reason=reason
            )

        def _mark_down() -> None:
            nonlocal sent
            sent = True
            self._terminal_mode = "pressed_unverified"
            self._held = None

        def _mark_up_attempted() -> None:
            nonlocal release_attempted
            release_attempted = True
            self._held = None

        tab.dialog_event.clear()
        try:
            dlg_opened, _ = await _await_or_dialog(
                client.send(
                    "Input.dispatchKeyEvent",
                    down_params,
                    session_id=tab.session_id,
                    timeout=min(3.0, timeout_s),
                    on_before_wire=_mark_down,
                ),
                tab.dialog_event,
                timeout=min(3.0, timeout_s),
            )
            if dlg_opened:
                # I06: dialog interrupted keyDown before keyUp! Destroy instance & record unknown.
                self._enter_destroy_only()
                rec = _unk("keyDown", "dialog_interrupted_down")
                if on_unknown is not None:
                    on_unknown(rec)
                raise WriteDispatchError(
                    rec,
                    "dialog_open",
                    "Dialog opened during keyDown before keyUp; quarantining instance.",
                    halt_writes=True,
                )

            # A07: run browser-side frame-focus proof first, then verifyKeyAfterDown right before keyUp
            # so target disconnection or child-frame focus shifts during the frame scan are caught last.
            intact = False
            post_reason = "missing_intact_evidence"
            try:
                fp = await verify_focus_same_document(
                    client, tab, expected_doc_epoch=doc_epoch, timeout_s=min(2.0, timeout_s)
                )
                if fp.ok:
                    post_chk = await call_isolated_dom(
                        client,
                        tab,
                        runtime_source=runtime_source,
                        runtime_sha256=runtime_sha256,
                        run_id=run_id,
                        doc_epoch=doc_epoch,
                        op="verifyKeyAfterDown",
                        payload={"handle": handle, "key": canonical_key},
                        timeout_s=min(2.0, timeout_s),
                    )
                    p_val = post_chk.get("value")
                    if isinstance(p_val, dict) and p_val.get("intact") is True:
                        intact, post_reason = True, ""
                    elif isinstance(p_val, dict) and p_val.get("intact") is False:
                        post_reason = str(p_val.get("reason") or "focus_or_target_changed")
                    else:
                        post_reason = "malformed_post_keydown_response"
                else:
                    post_reason = fp.reason
            except (CDPTimeout, CDPConnectionClosed, BrowserError) as exc:
                post_reason = f"post_keydown_check_failed: {exc.code}"

            if not intact:
                self._enter_destroy_only()
                rec = _unk("verifyKeyAfterDown", post_reason)
                if on_unknown is not None:
                    on_unknown(rec)
                raise WriteDispatchError(
                    rec,
                    "unavailable",
                    f"Focus or target changed/unverified after keyDown ({post_reason}); suppressing keyUp and quarantining.",
                    halt_writes=True,
                )

            self._terminal_mode = "release_authorized"
            self._held = _HeldInput("key", tab.session_id, up_params)
            dlg_opened_up, _ = await _await_or_dialog(
                client.send(
                    "Input.dispatchKeyEvent",
                    up_params,
                    session_id=tab.session_id,
                    timeout=min(3.0, timeout_s),
                    on_before_wire=_mark_up_attempted,
                ),
                tab.dialog_event,
                timeout=min(3.0, timeout_s),
            )
            self._terminal_mode = "clean"
            return (
                ActionRecord(seq, "node.press", "acknowledged", run_id=run_id, tab_id=tab.tab_id, phase="completed"),
                {"pressed": key, "dialogOpened": dlg_opened_up or tab.pending_dialog is not None},
            )
        except asyncio.CancelledError:
            if sent:
                rec = _unk("keyUp" if release_attempted else "keyDown", "cancelled")
                self._enter_destroy_only()
                if on_unknown is not None:
                    on_unknown(rec)
            raise
        except WriteDispatchError:
            raise
        except (CDPTimeout, CDPConnectionClosed, BrowserError) as exc:
            if sent:
                rec = _unk("keyUp" if release_attempted else "keyDown", exc.code)
                self._enter_destroy_only()
                if on_unknown is not None:
                    on_unknown(rec)
                raise WriteDispatchError(
                    rec, exc.code, f"Key press outcome unknown after send: {exc}", halt_writes=True
                ) from exc
            raise WriteDispatchError(
                ActionRecord(seq, "node.press", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="before_wire"),
                exc.code,
                exc.message,
            ) from exc
