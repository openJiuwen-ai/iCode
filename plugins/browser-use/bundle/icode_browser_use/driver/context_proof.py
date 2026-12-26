# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Browser-side CDP receiving-context proofs for named targets and focus ownership.

Invoked ONLY when the classified native action genuinely depends on a non-reserved
named target (native submitter or HTML link) or same-document focus progression
(``Tab`` / ``Shift+Tab`` / ``Escape``). Never exposes cross-frame reads or raw CDP to model JS.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from ..cdp import CDPClient, CDPConnectionClosed, CDPTimeout
from ..protocol import ActionRecord, BrowserError
from .dom_actions import WriteDispatchError
from .tabs import TabRecord

_CTX_PROBE_WORLD = "icode_v3_ctx_probe"
_MAX_PROOF_FRAMES = 64
_NON_DOC_FOCUS_TAGS = frozenset({"iframe", "frame", "object", "embed"})
_NAME_PROBE_EXPR = (
    "({actualName: String(window.name || ''), hasOpener: window.opener !== null, nFrames: Number(window.length)})"
)
_ROOT_FOCUS_EXPR = (
    "(() => {"
    " const ae = document.activeElement;"
    " const tg = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName');"
    " const tag = ae instanceof Element && tg && tg.get ? String(tg.get.call(ae) || '').toLowerCase() : '';"
    " return {hasFocus: Boolean(document.hasFocus()), activeTag: tag, nFrames: Number(window.length)};"
    "})()"
)
_CHILD_FOCUS_EXPR = "({hasFocus: Boolean(document.hasFocus()), nFrames: Number(window.length)})"


@dataclass(frozen=True, slots=True)
class ContextProofResult:
    """Authoritative fail-closed result of a browser-side context proof."""

    ok: bool
    error_code: str = ""
    reason: str = ""
    binding: tuple[str, str] | None = None


def _flatten_frame_tree(tree_node: Any) -> list[tuple[str, str, str, int]]:
    """Return ``[(frame_id, parent_id, loader_id, direct_child_count), ...]``."""
    out: list[tuple[str, str, str, int]] = []

    def _walk(node: Any) -> None:
        if not isinstance(node, dict):
            return
        frame = node.get("frame")
        if not isinstance(frame, dict):
            return
        fid = str(frame.get("id") or "")
        pid = str(frame.get("parentId") or "")
        lid = str(frame.get("loaderId") or "")
        children = node.get("childFrames")
        child_list = children if isinstance(children, list) else []
        out.append((fid, pid, lid, len(child_list)))
        for child in child_list:
            _walk(child)

    _walk(tree_node)
    return out


async def _check_browsing_context_isolation(
    client: CDPClient,
    tab: TabRecord,
    *,
    check_opener_group: bool,
    timeout_s: float,
) -> tuple[bool, str]:
    res = await client.send("Target.getTargets", {}, timeout=timeout_s)
    infos = res.get("targetInfos") if isinstance(res, dict) else None
    if not isinstance(infos, list):
        return False, "target_list_unavailable"
    my_info: dict[str, Any] | None = None
    for info in infos:
        if not isinstance(info, dict):
            continue
        if str(info.get("targetId") or "") == tab.target_id:
            my_info = info
        if str(info.get("type") or "") == "iframe":
            return False, "oopif_present"
    if my_info is None:
        return False, "target_not_found"
    if check_opener_group:
        if str(my_info.get("openerId") or ""):
            return False, "has_opener_target"
        for info in infos:
            if isinstance(info, dict) and str(info.get("openerId") or "") == tab.target_id:
                return False, "has_auxiliary_target"
    return True, ""


async def _eval_in_frame_world(
    client: CDPClient,
    tab: TabRecord,
    frame_id: str,
    expression: str,
    *,
    timeout_s: float,
) -> dict[str, Any] | None:
    world = await client.send(
        "Page.createIsolatedWorld",
        {"frameId": frame_id, "worldName": _CTX_PROBE_WORLD, "grantUniveralAccess": False},
        session_id=tab.session_id,
        timeout=timeout_s,
    )
    ctx_id = world.get("executionContextId") if isinstance(world, dict) else None
    if type(ctx_id) is not int:
        return None
    ev = await client.send(
        "Runtime.evaluate",
        {"expression": expression, "contextId": ctx_id, "returnByValue": True},
        session_id=tab.session_id,
        timeout=timeout_s,
    )
    if not isinstance(ev, dict) or ev.get("exceptionDetails"):
        return None
    val = (ev.get("result") or {}).get("value")
    return val if isinstance(val, dict) else None


def _tree_identity(frames: list[tuple[str, str, str, int]]) -> list[tuple[str, str, str]]:
    return [(fid, pid, lid) for fid, pid, lid, _count in frames]


async def resolve_named_target_context(
    client: CDPClient,
    tab: TabRecord,
    target_name: str,
    *,
    expected_doc_epoch: int,
    timeout_s: float = 2.5,
) -> ContextProofResult:
    """Resolve *target_name* across the complete isolated frame tree of *tab*."""
    if not target_name:
        return ContextProofResult(False, "invalid_input", "empty_target_name")
    if tab.doc_epoch != expected_doc_epoch or tab.pending_dialog is not None:
        return ContextProofResult(False, "unavailable", "doc_or_dialog_changed")
    try:
        iso_ok, iso_reason = await _check_browsing_context_isolation(
            client, tab, check_opener_group=True, timeout_s=timeout_s
        )
        if not iso_ok:
            return ContextProofResult(False, "unsupported_capability", iso_reason)
        before_res = await client.send("Page.getFrameTree", {}, session_id=tab.session_id, timeout=timeout_s)
        frames = _flatten_frame_tree(before_res.get("frameTree") if isinstance(before_res, dict) else None)
        if not frames:
            return ContextProofResult(False, "unavailable", "frame_tree_unavailable")
        if len(frames) > _MAX_PROOF_FRAMES:
            return ContextProofResult(False, "unsupported_capability", "frame_budget_exceeded")
        matches: list[tuple[str, str]] = []
        for fid, pid, lid, child_count in frames:
            if not fid:
                return ContextProofResult(False, "unavailable", "missing_frame_id")
            val = await _eval_in_frame_world(client, tab, fid, _NAME_PROBE_EXPR, timeout_s=timeout_s)
            if val is None:
                return ContextProofResult(False, "unsupported_capability", "frame_probe_failed")
            if pid == "" and val.get("hasOpener") is True:
                return ContextProofResult(False, "unsupported_capability", "window_opener_present")
            n_frames = val.get("nFrames")
            if not isinstance(n_frames, (int, float)) or isinstance(n_frames, bool) or n_frames > child_count:
                return ContextProofResult(False, "unsupported_capability", "incomplete_frame_coverage")
            if str(val.get("actualName") or "") == target_name:
                matches.append((fid, lid))
        after_res = await client.send("Page.getFrameTree", {}, session_id=tab.session_id, timeout=timeout_s)
        after_frames = _flatten_frame_tree(after_res.get("frameTree") if isinstance(after_res, dict) else None)
        if _tree_identity(frames) != _tree_identity(after_frames):
            return ContextProofResult(False, "unavailable", "frame_tree_changed_during_proof")
        if tab.doc_epoch != expected_doc_epoch or tab.pending_dialog is not None:
            return ContextProofResult(False, "unavailable", "doc_or_dialog_changed")
    except (CDPTimeout, CDPConnectionClosed, BrowserError) as exc:
        return ContextProofResult(False, "unavailable", f"context_proof_error:{exc.code}")
    if len(matches) == 0:
        return ContextProofResult(False, "unsupported_capability", "unverifiable_named_target")
    if len(matches) > 1:
        return ContextProofResult(False, "unsupported_capability", "ambiguous_named_target")
    return ContextProofResult(True, binding=matches[0])


def _parse_named_targets(raw_targets: Any) -> tuple[bool, tuple[str, ...]]:
    """Return ``(valid, targets)`` without silently sanitizing missing or malformed inputs into ``()``."""
    if not isinstance(raw_targets, list):
        return False, ()
    out: list[str] = []
    for item in raw_targets:
        if not isinstance(item, str) or not item:
            return False, ()
        out.append(item)
    return True, tuple(out)


async def bind_named_targets(
    client: CDPClient,
    tab: TabRecord,
    raw_targets: Any,
    *,
    expected_doc_epoch: int,
    timeout_s: float = 2.5,
) -> tuple[bool, str, str, tuple[str, ...], dict[str, tuple[str, str]]]:
    """Bind all non-reserved named targets reported by ``prepareClick``."""
    valid, targets = _parse_named_targets(raw_targets)
    if not valid:
        return False, "unavailable", "missing_or_invalid_named_targets", (), {}
    bindings: dict[str, tuple[str, str]] = {}
    for tgt in targets:
        proof = await resolve_named_target_context(
            client, tab, tgt, expected_doc_epoch=expected_doc_epoch, timeout_s=timeout_s
        )
        if not proof.ok or proof.binding is None:
            return False, proof.error_code or "unsupported_capability", proof.reason, targets, {}
        bindings[tgt] = proof.binding
    return True, "", "", targets, bindings


async def verify_named_targets(
    client: CDPClient,
    tab: TabRecord,
    raw_targets: Any,
    prepared_targets: tuple[str, ...],
    prepared_bindings: dict[str, tuple[str, str]],
    *,
    expected_doc_epoch: int,
    timeout_s: float = 2.5,
) -> tuple[bool, str, str]:
    """Re-verify named targets match their prepared ``(frameId, loaderId)`` bindings."""
    valid, cur_targets = _parse_named_targets(raw_targets)
    if not valid:
        return False, "unavailable", "missing_or_invalid_named_targets"
    if cur_targets != prepared_targets:
        return False, "unavailable", "named_targets_changed"
    if not prepared_targets:
        return True, "", ""
    for tgt in prepared_targets:
        proof = await resolve_named_target_context(
            client, tab, tgt, expected_doc_epoch=expected_doc_epoch, timeout_s=timeout_s
        )
        if not proof.ok or proof.binding != prepared_bindings.get(tgt):
            return False, proof.error_code or "unavailable", proof.reason or "named_target_binding_changed"
    return True, "", ""


async def require_named_targets_bound(
    client: CDPClient,
    tab: TabRecord,
    raw_targets: Any,
    *,
    run_id: str,
    doc_epoch: int,
    seq: int,
    timeout_s: float,
) -> tuple[tuple[str, ...], dict[str, tuple[str, str]]]:
    """Bind named targets pre-hover or raise ``WriteDispatchError`` (``not_sent``)."""
    ok, err_code, reason, targets, bindings = await bind_named_targets(
        client, tab, raw_targets, expected_doc_epoch=doc_epoch, timeout_s=min(2.5, timeout_s)
    )
    if not ok:
        raise WriteDispatchError(
            ActionRecord(
                seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="context_proof", reason=reason
            ),
            err_code,
            f"Unresolved named target context: {reason}",
            halt_writes=True,
        )
    return targets, bindings


async def require_named_targets_same(
    client: CDPClient,
    tab: TabRecord,
    raw_targets: Any,
    prepared_targets: tuple[str, ...],
    prepared_bindings: dict[str, tuple[str, str]],
    *,
    run_id: str,
    doc_epoch: int,
    seq: int,
    timeout_s: float,
) -> None:
    """Re-verify named targets pre-press or raise ``WriteDispatchError`` (``not_sent``)."""
    ok, err_code, reason = await verify_named_targets(
        client,
        tab,
        raw_targets,
        prepared_targets,
        prepared_bindings,
        expected_doc_epoch=doc_epoch,
        timeout_s=min(2.5, timeout_s),
    )
    if not ok:
        raise WriteDispatchError(
            ActionRecord(
                seq, "node.click", "not_sent", run_id=run_id, tab_id=tab.tab_id, phase="context_proof", reason=reason
            ),
            err_code,
            f"Named target context changed after hover: {reason}",
            halt_writes=True,
        )


async def verify_focus_same_document(
    client: CDPClient,
    tab: TabRecord,
    *,
    expected_doc_epoch: int,
    timeout_s: float = 2.0,
) -> ContextProofResult:
    """Prove keyboard focus remains inside *tab*'s top document (no child frame holds focus)."""
    if tab.doc_epoch != expected_doc_epoch or tab.pending_dialog is not None:
        return ContextProofResult(False, "unavailable", "doc_or_dialog_changed")
    try:
        iso_ok, iso_reason = await _check_browsing_context_isolation(
            client, tab, check_opener_group=False, timeout_s=timeout_s
        )
        if not iso_ok:
            return ContextProofResult(False, "unavailable", iso_reason)
        before_res = await client.send("Page.getFrameTree", {}, session_id=tab.session_id, timeout=timeout_s)
        frames = _flatten_frame_tree(before_res.get("frameTree") if isinstance(before_res, dict) else None)
        if not frames:
            return ContextProofResult(False, "unavailable", "frame_tree_unavailable")
        if len(frames) > _MAX_PROOF_FRAMES:
            return ContextProofResult(False, "unavailable", "frame_budget_exceeded")
        # Probe child frames first, then probe the root document last so focus shifts into a
        # child frame during the scan are still caught immediately before keyUp.
        ordered = [f for f in frames if f[1] != ""] + [f for f in frames if f[1] == ""]
        for fid, pid, _lid, child_count in ordered:
            if not fid:
                return ContextProofResult(False, "unavailable", "missing_frame_id")
            if pid == "":
                val = await _eval_in_frame_world(client, tab, fid, _ROOT_FOCUS_EXPR, timeout_s=timeout_s)
                if val is None:
                    return ContextProofResult(False, "unavailable", "root_frame_probe_failed")
                active_tag = str(val.get("activeTag") or "").lower()
                if active_tag in _NON_DOC_FOCUS_TAGS:
                    return ContextProofResult(False, "unavailable", "focus_in_child_frame_element")
                if val.get("hasFocus") is not True:
                    return ContextProofResult(False, "unavailable", "top_document_unfocused")
            else:
                val = await _eval_in_frame_world(client, tab, fid, _CHILD_FOCUS_EXPR, timeout_s=timeout_s)
                if val is None:
                    return ContextProofResult(False, "unavailable", "child_frame_probe_failed")
                child_focus = val.get("hasFocus")
                if type(child_focus) is not bool:
                    return ContextProofResult(False, "unavailable", "missing_child_focus_evidence")
                if child_focus is True:
                    return ContextProofResult(False, "unavailable", "focus_in_child_document")
            n_frames = val.get("nFrames")
            if not isinstance(n_frames, (int, float)) or isinstance(n_frames, bool) or n_frames > child_count:
                return ContextProofResult(False, "unavailable", "incomplete_frame_coverage")
        after_res = await client.send("Page.getFrameTree", {}, session_id=tab.session_id, timeout=timeout_s)
        after_frames = _flatten_frame_tree(after_res.get("frameTree") if isinstance(after_res, dict) else None)
        if _tree_identity(frames) != _tree_identity(after_frames):
            return ContextProofResult(False, "unavailable", "frame_tree_changed_during_proof")
        if tab.doc_epoch != expected_doc_epoch or tab.pending_dialog is not None:
            return ContextProofResult(False, "unavailable", "doc_or_dialog_changed")
    except (CDPTimeout, CDPConnectionClosed, BrowserError) as exc:
        return ContextProofResult(False, "unavailable", f"focus_proof_error:{exc.code}")
    return ContextProofResult(True)
