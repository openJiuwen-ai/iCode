# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Compact page observation via CDP ``Accessibility.getFullAXTree`` + ``DOMSnapshot`` and persistent ``eN`` refs."""

from __future__ import annotations

import base64
import contextlib
import itertools
import re
import struct
from collections.abc import Awaitable, Callable
from typing import Any

from ..cdp import CDPClient
from ..protocol import (
    BrowserError,
    DialogInfo,
    PageState,
    QueryOutcome,
    QueryRequest,
    ReadOutcome,
    ReadRequest,
    ScreenshotOutcome,
    TabInfo,
    ViewElement,
)
from .observe_ax import (
    _HTML_PICKERS,
    _INTERACTIVE_ROLES,
    AxRedaction,
    RefTable,
    _ax_descendants,
    _ax_states,
    _ax_str,
    _classify_ax_subtrees,
    _collect_child_frames,
    _compute_regions,
    _is_sensitive_autocomplete,
    _prefix_ax_nodes,
    _snapshot_layout,
    _status_text,
)

_MAX_CHILD_FRAMES = 8

__all__ = [
    "AxRedaction",
    "RefTable",
    "_classify_ax_subtrees",
    "_collect_child_frames",
    "_is_sensitive_autocomplete",
    "_snapshot_layout",
    "capture_page_state",
    "capture_screenshot",
    "query_dom_outcome",
    "read_text_outcome",
]


async def capture_page_state(
    cdp: CDPClient,
    session_id: str,
    refs: RefTable,
    *,
    tab_id: str,
    doc_epoch: int,
    url: str,
    title: str,
    tabs: tuple[TabInfo, ...],
    dialog: DialogInfo | None,
    http_status: int | None = None,
) -> PageState:
    """Build a compact :class:`PageState` from CDP Accessibility (main + same-origin iframes) + DOMSnapshot."""
    ax_nodes: list[dict[str, Any]] = []
    bounds_map: dict[int, tuple[float, float, float, float]] = {}
    tags: dict[int, str] = {}
    password_ids: set[int] = set()
    notes: list[str] = []
    viewport_h = 900.0
    scroll_y = 0.0

    try:
        ax_resp = await cdp.send("Accessibility.getFullAXTree", session_id=session_id, timeout=8.0)
        raw_nodes = ax_resp.get("nodes")
        if isinstance(raw_nodes, list):
            ax_nodes.extend(_prefix_ax_nodes(raw_nodes, "main"))
    except BrowserError:
        notes.append("incomplete: accessibility tree capture failed")

    # Collect same-origin child iframe AX trees so elements inside same-origin iframes appear in [VIEW].
    try:
        frame_tree = await cdp.send("Page.getFrameTree", session_id=session_id, timeout=3.0)
    except BrowserError:
        frame_tree = None
        notes.append("partial: unable to enumerate child frames")
    if isinstance(frame_tree, dict):
        same_origin_ids, cross_origin_count = _collect_child_frames(frame_tree)
        if cross_origin_count:
            notes.append(f"partial: {cross_origin_count} cross-origin/opaque iframe(s) not inspected")
        if len(same_origin_ids) > _MAX_CHILD_FRAMES:
            notes.append(f"partial: {len(same_origin_ids) - _MAX_CHILD_FRAMES} child frame(s) skipped by cap")
        failed_frames = 0
        for fid in same_origin_ids[:_MAX_CHILD_FRAMES]:
            try:
                child_ax = await cdp.send(
                    "Accessibility.getFullAXTree", {"frameId": fid}, session_id=session_id, timeout=5.0
                )
                raw_child = child_ax.get("nodes")
                if isinstance(raw_child, list):
                    ax_nodes.extend(_prefix_ax_nodes(raw_child, fid))
            except BrowserError:
                failed_frames += 1
        if failed_frames:
            notes.append(f"partial: {failed_frames} child frame AX capture(s) failed")

    snapshot_ok = False
    try:
        snap_resp = await cdp.send(
            "DOMSnapshot.captureSnapshot",
            {"computedStyles": [], "includeDOMRects": True},
            session_id=session_id,
            timeout=8.0,
        )
        bounds_map, tags, password_ids = _snapshot_layout(snap_resp)
        snapshot_ok = True
    except BrowserError:
        notes.append("partial: layout snapshot unavailable; editable values omitted")

    with contextlib.suppress(BrowserError):
        metrics = await cdp.send("Page.getLayoutMetrics", session_id=session_id, timeout=3.0)
        vp = metrics.get("cssVisualViewport") or metrics.get("visualViewport") or {}
        if isinstance(vp, dict):
            viewport_h = float(vp.get("clientHeight") or 900.0)
            scroll_y = float(vp.get("pageY") or 0.0)

    ax_by_id = {str(node["nodeId"]): node for node in ax_nodes if node.get("nodeId")}
    regions, parent_of = _compute_regions(ax_by_id)
    ax_policy = _classify_ax_subtrees(
        ax_by_id, parent_of, snapshot_ok=snapshot_ok, tags=tags, password_ids=password_ids
    )
    # Chrome exposes private picker fields as AX descendants of the native input.
    picker_children = {
        str(child.get("nodeId"))
        for node in ax_nodes
        if tags.get(node.get("backendDOMNodeId"), "").removeprefix("input:") in _HTML_PICKERS
        for child in itertools.islice(_ax_descendants(ax_by_id, node), 64)
    }
    headings: list[str] = []
    # Collect prioritized candidates before minting refs so capping to refs.max_per_tab prevents same-snapshot eviction.
    Candidate = tuple[int, str, str, str, tuple[str, ...], str, str]
    statuses: list[Candidate] = []
    tables: list[Candidate] = []
    in_viewport: list[Candidate] = []
    off_viewport: list[Candidate] = []

    for node in ax_nodes:
        node_id = str(node.get("nodeId") or "")
        if node.get("ignored") or node_id in picker_children:
            continue
        role = _ax_str(node.get("role")).lower()
        name = _ax_str(node.get("name")).strip()
        if role == "heading" and name and node_id not in ax_policy.redacted_subtrees:
            headings.append(name)
            continue
        backend_id = node.get("backendDOMNodeId")
        if not isinstance(backend_id, int) or backend_id <= 0:
            continue
        tag = tags.get(backend_id, "")
        region = regions.get(node_id, "")
        rect = bounds_map.get(backend_id)
        if role in {"status", "alert"} and len(statuses) < 3 and rect is not None:
            _, y, w, h = rect
            if (
                (w > 0 or h > 0)
                and y + h >= scroll_y
                and y <= scroll_y + viewport_h
                and (message := _status_text(ax_by_id, node, skip_ids=ax_policy.control_subtrees))
            ):
                statuses.append((backend_id, role, message, "", (), "", ""))
            continue
        if tag == "table" and role in {"table", "grid", "treegrid"} and len(tables) < 3 and rect is not None:
            if rect[2] > 0 and rect[3] > 0:
                tables.append((backend_id, "table", name, "", (), region, ""))
            continue
        if role not in _INTERACTIVE_ROLES and not tag.startswith("input:"):
            continue
        if role == "option" and node_id not in ax_policy.public_option_ids:
            continue
        control = ""
        if tag == "select" or tag.startswith("input:"):
            control = tag
        elif role == "combobox" and tag:
            control = "custom"
        value = _ax_str(node.get("value")).strip()
        if value and node_id in ax_policy.redacted_subtrees:
            value = "[REDACTED]" if node_id in ax_policy.redacted_roots else ""
        states = _ax_states(node)
        cand: Candidate = (backend_id, role, name, value, states, region, control)
        if rect is None:
            in_viewport.append(cand)
            continue
        _x, y, w, h = rect
        if w <= 0 and h <= 0:
            off_viewport.append(cand)
        elif y + h >= scroll_y - 40 and y <= scroll_y + viewport_h + 40:
            in_viewport.append(cand)
        else:
            off_viewport.append(cand)

    # Keep viewport elements first, then append offscreen tail capped to refs.max_per_tab before minting refs.
    ordered = (statuses + tables + in_viewport + off_viewport)[: refs.max_per_tab]
    combined = tuple(
        ViewElement(
            ref=refs.ref_for(tab_id, doc_epoch, bid),
            role=role,
            name=name,
            value=value,
            states=states,
            region=region,
            control=control,
        )
        for bid, role, name, value, states, region, control in ordered
    )
    return PageState(
        url=url,
        title=title,
        tabs=tabs,
        dialog=dialog,
        elements=combined,
        headings=tuple(headings[:20]),
        offscreen_count=len(off_viewport),
        http_status=http_status,
        observation_notes=tuple(notes),
    )


_NORMALIZED_REF_RE = re.compile(r"^e\d+$")


async def read_text_outcome(
    state: PageState,
    request: ReadRequest,
    call_runtime: Callable[..., Awaitable[Any]],
    call_on_ref: Callable[..., Awaitable[Any]] | None = None,
) -> ReadOutcome:
    """Execute ``browser_read`` (snapshot or paginated visible text, resolving ``ref`` when given)."""
    if request.mode == "snapshot":
        return ReadOutcome(state=state, mode="snapshot", max_chars=request.max_chars)
    if request.ref:
        if call_on_ref is None:
            raise BrowserError("stale_ref", f"Element ref {request.ref!r} cannot be resolved.")
        res = await call_on_ref(request.ref, "readTextOn", request.offset, request.max_chars)
    else:
        res = await call_runtime("readText", request.selector, request.offset, request.max_chars)
    if not isinstance(res, dict) or not res.get("ok"):
        raise BrowserError(
            "stale_ref" if request.ref else "not_found", str((res or {}).get("message") or "Selector not found.")
        )
    return ReadOutcome(
        state=state,
        mode="text",
        text=str(res.get("text") or ""),
        total_chars=int(res.get("totalChars") or 0),
        offset=request.offset,
        max_chars=request.max_chars,
    )


async def query_dom_outcome(
    tab_url: str,
    request: QueryRequest,
    call_runtime: Callable[..., Awaitable[Any]],
    call_on_ref: Callable[..., Awaitable[Any]] | None = None,
) -> QueryOutcome:
    """Execute declarative ``browser_query`` via standalone ``dom_runtime.js``, resolving ``root`` refs."""
    fields = [
        {"key": f.key, "selector": f.selector, "mode": f.mode, "attr": f.attr, "multi": f.multi} for f in request.fields
    ]
    is_ref_root = bool(request.root and _NORMALIZED_REF_RE.fullmatch(request.root))
    if is_ref_root:
        if call_on_ref is None:
            raise BrowserError("stale_ref", f"Root ref {request.root!r} cannot be resolved.")
        res = await call_on_ref(
            request.root, "queryDomOn", request.selector, fields, request.visible_only, request.offset, request.limit
        )
    else:
        res = await call_runtime(
            "queryDom",
            request.selector,
            fields,
            request.root,
            request.visible_only,
            request.offset,
            request.limit,
        )
    if not isinstance(res, dict) or not res.get("ok"):
        raise BrowserError(
            "stale_ref" if is_ref_root else "not_found", str((res or {}).get("message") or "Query failed.")
        )
    items = tuple(row for row in (res.get("items") or ()) if isinstance(row, dict))
    return QueryOutcome(
        url=str(res.get("url") or tab_url),
        selector=request.selector,
        total_matched=int(res.get("totalMatched") or 0),
        offset=request.offset,
        items=items,
        scan_capped=bool(res.get("scanCapped")),
    )


def _png_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", data[16:24])
        return int(w), int(h)
    return 0, 0


async def capture_screenshot(
    cdp: CDPClient,
    session_id: str,
    *,
    ref: str,
    full_page: bool,
    inspect_ref: Callable[[str], Awaitable[Any]],
) -> ScreenshotOutcome:
    """Capture a viewport, full-page, or element-clipped PNG screenshot (using document coordinates for clip)."""
    params: dict[str, Any] = {"format": "png"}
    if ref:
        info = await inspect_ref(ref)
        if not isinstance(info, dict) or not info.get("found"):
            raise BrowserError("stale_ref", f"Element ref {ref!r} is stale; read the latest [VIEW].")
        w, h = float(info["width"]), float(info["height"])
        doc_x = float(info.get("docX", info["x"]))
        doc_y = float(info.get("docY", info["y"]))
        params["clip"] = {
            "x": max(0.0, doc_x - w / 2),
            "y": max(0.0, doc_y - h / 2),
            "width": max(1.0, w),
            "height": max(1.0, h),
            "scale": 1,
        }
    elif full_page:
        params["captureBeyondViewport"] = True
    res = await cdp.send("Page.captureScreenshot", params, session_id=session_id, timeout=15.0)
    raw = base64.b64decode(str(res.get("data") or ""))
    width, height = _png_dimensions(raw)
    return ScreenshotOutcome(data=raw, mime_type="image/png", width=width, height=height)
