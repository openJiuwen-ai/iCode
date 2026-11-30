# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Compact page observation via CDP ``Accessibility.getFullAXTree`` + ``DOMSnapshot`` and persistent ``eN`` refs."""

from __future__ import annotations

import base64
import contextlib
import itertools
import re
import struct
from collections.abc import Awaitable, Callable, Iterator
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

_INTERACTIVE_ROLES = frozenset(
    {
        "button",
        "link",
        "textbox",
        "searchbox",
        "combobox",
        "checkbox",
        "radio",
        "switch",
        "tab",
        "menuitem",
        "menuitemcheckbox",
        "menuitemradio",
        "option",
        "slider",
        "spinbutton",
        "listbox",
    }
)

_LANDMARK_ROLES: dict[str, str] = {
    "banner": "header",
    "navigation": "nav",
    "main": "main",
    "complementary": "aside",
    "contentinfo": "footer",
    "form": "form",
    "search": "search",
    "dialog": "dialog",
    "alertdialog": "dialog",
    "region": "region",
}


_HTML_PICKERS = frozenset({"date", "datetime-local", "month", "time", "week"})
_REF_COUNTER = itertools.count(1)


class RefTable:
    """Instance-wide opaque ``eN`` table scoped by ``(tab_id, doc_epoch, backend_node_id)``.

    Process-monotonic numbering guarantees a ref minted on one instance, tab, or document can never
    resolve on another.
    """

    def __init__(self) -> None:
        self._key_to_ref: dict[tuple[str, int, int], str] = {}
        self._ref_to_key: dict[str, tuple[str, int, int]] = {}

    def ref_for(self, tab_id: str, doc_epoch: int, backend_node_id: int) -> str:
        key = (tab_id, doc_epoch, backend_node_id)
        existing = self._key_to_ref.get(key)
        if existing is not None:
            return existing
        ref = f"e{next(_REF_COUNTER)}"
        self._key_to_ref[key] = ref
        self._ref_to_key[ref] = key
        return ref

    def resolve(self, ref: str, *, tab_id: str, doc_epoch: int) -> int:
        entry = self._ref_to_key.get(ref)
        if entry is None or entry[0] != tab_id or entry[1] != doc_epoch:
            raise BrowserError(
                "stale_ref",
                f"Element ref {ref!r} is stale or belongs to another tab/document; read the latest [VIEW].",
            )
        return entry[2]

    def prune_tab(self, tab_id: str, *, keep_epoch: int | None = None) -> None:
        stale = [
            ref
            for ref, (tid, epoch, _bid) in self._ref_to_key.items()
            if tid == tab_id and (keep_epoch is None or epoch != keep_epoch)
        ]
        for ref in stale:
            key = self._ref_to_key.pop(ref)
            self._key_to_ref.pop(key, None)


def _ax_str(prop: Any) -> str:
    if isinstance(prop, dict):
        val = prop.get("value")
        return "" if val is None else str(val)
    return ""


def _ax_states(node: dict[str, Any]) -> tuple[str, ...]:
    states: list[str] = []
    for prop in node.get("properties") or ():
        if not isinstance(prop, dict):
            continue
        name = str(prop.get("name") or "")
        val = prop.get("value", {}).get("value") if isinstance(prop.get("value"), dict) else None
        if name == "focused" and val is True:
            states.append("focused")
        elif name == "disabled" and val is True:
            states.append("disabled")
        elif name == "checked" and val in (True, "true", "mixed"):
            states.append("checked" if val != "mixed" else "mixed")
        elif name == "selected" and val is True:
            states.append("selected")
        elif name == "expanded" and isinstance(val, bool):
            states.append("expanded" if val else "collapsed")
        elif name == "required" and val is True:
            states.append("required")
    return tuple(states)


def _compute_regions(by_id: dict[str, dict[str, Any]]) -> tuple[dict[str, str], dict[str, str]]:
    parent_of = {str(child): nid for nid, node in by_id.items() for child in node.get("childIds") or ()}

    regions: dict[str, str] = {}
    for nid in by_id:
        cur = parent_of.get(nid)
        hops = 0
        while cur and hops < 40:
            pnode = by_id.get(cur)
            if pnode is not None:
                role = _ax_str(pnode.get("role")).lower()
                if role in {"listitem", "row", "region"} and (name := _ax_str(pnode.get("name")).strip()):
                    regions[nid] = f"{role}: {name}"
                    break
                if role in _LANDMARK_ROLES:
                    regions[nid] = _LANDMARK_ROLES[role]
                    break
            cur = parent_of.get(cur)
            hops += 1
    return regions, parent_of


def _option_parent_public(
    node_id: str,
    by_id: dict[str, dict[str, Any]],
    parent_of: dict[str, str],
    *,
    snapshot_ok: bool,
    tags: dict[int, str],
    password_ids: set[int],
) -> bool:
    """Allow rendering an AX ``option`` only when its owning select/combobox/listbox is verified non-sensitive."""
    if not snapshot_ok:
        return False
    cur = parent_of.get(node_id)
    for _ in range(16):
        if not cur:
            return False
        if (pnode := by_id.get(cur)) is not None:
            pbid = pnode.get("backendDOMNodeId")
            if (
                isinstance(pbid, int)
                and pbid > 0
                and (_ax_str(pnode.get("role")).lower() in {"combobox", "listbox"} or tags.get(pbid) == "select")
            ):
                return pbid in tags and pbid not in password_ids
        cur = parent_of.get(cur)
    return False


def _ax_descendants(by_id: dict[str, dict[str, Any]], node: dict[str, Any]) -> Iterator[dict[str, Any]]:
    pending = list(reversed(node.get("childIds") or ()))
    while pending:
        child = by_id.get(str(pending.pop()))
        if child is not None:
            yield child
            pending.extend(reversed(child.get("childIds") or ()))


def _status_text(by_id: dict[str, dict[str, Any]], node: dict[str, Any]) -> str:
    parts: list[str] = []
    length = 0
    for child in itertools.islice(_ax_descendants(by_id, node), 48):
        if child.get("ignored") or _ax_str(child.get("role")).lower() != "statictext":
            continue
        if text := _ax_str(child.get("name")).strip():
            parts.append(text[: 120 - length])
            length += len(text) + 1
            if length >= 120:
                break
    return " ".join(parts)


_SENSITIVE_VALUE_ROLES = frozenset({"textbox", "searchbox", "combobox", "spinbutton", "listbox"})


def _is_sensitive_autocomplete(raw: str) -> bool:
    """Match sensitive HTML Autofill field-name tokens regardless of leading section/billing/shipping hints."""
    return any(tok == "one-time-code" or tok.startswith("cc-") or "password" in tok for tok in raw.lower().split())


def _snapshot_layout(
    snapshot: dict[str, Any],
) -> tuple[dict[int, tuple[float, float, float, float]], dict[int, str], set[int]]:
    """Return layout bounds, DOM control types, and sensitive-control backend node IDs."""
    strings = snapshot.get("strings") or []
    bounds_map: dict[int, tuple[float, float, float, float]] = {}
    tags: dict[int, str] = {}
    password_ids: set[int] = set()
    for doc in snapshot.get("documents") or ():
        if not isinstance(doc, dict):
            continue
        nodes = doc.get("nodes") or {}
        layout = doc.get("layout") or {}
        backend_ids = nodes.get("backendNodeId") or []
        names = nodes.get("nodeName") or []
        attrs = nodes.get("attributes") or []
        for index, (backend_id, name_index) in enumerate(zip(backend_ids, names, strict=False)):
            name = strings[name_index].lower()
            if name in {"input", "select", "textarea"} and index < len(attrs):
                raw = attrs[index]
                for key, value in zip(raw[::2], raw[1::2], strict=False):
                    attr_name = strings[key].lower()
                    attr_val = strings[value].lower()
                    if name == "input" and attr_name == "type":
                        if attr_val == "password":
                            password_ids.add(backend_id)
                        elif attr_val in _HTML_PICKERS or attr_val == "range":
                            name = f"input:{attr_val}"
                    elif attr_name == "autocomplete" and _is_sensitive_autocomplete(attr_val):
                        password_ids.add(backend_id)
            tags[backend_id] = name
        node_indices = layout.get("nodeIndex") or []
        bounds_list = layout.get("bounds") or []
        for idx_pos, node_idx in enumerate(node_indices):
            if idx_pos >= len(bounds_list) or not isinstance(node_idx, int):
                continue
            if 0 <= node_idx < len(backend_ids):
                rect = bounds_list[idx_pos]
                if isinstance(rect, list) and len(rect) >= 4:
                    backend_id = backend_ids[node_idx]
                    if isinstance(backend_id, int):
                        bounds_map[backend_id] = (float(rect[0]), float(rect[1]), float(rect[2]), float(rect[3]))
    return bounds_map, tags, password_ids


_MAX_CHILD_FRAMES = 8


def _valid_security_origin(raw: Any) -> str:
    origin = str(raw or "").strip().lower()
    return origin if origin.startswith(("http://", "https://")) and origin not in {"null", "://"} else ""


def _collect_child_frames(tree: dict[str, Any]) -> tuple[list[str], int]:
    """Return same-origin child frame IDs via CDP ``securityOrigin``; opaque/missing main origin skips all children."""
    same_origin: list[str] = []
    uninspected = 0
    if not isinstance(root := tree.get("frameTree"), dict):
        return same_origin, uninspected
    main_origin = _valid_security_origin((root.get("frame") or {}).get("securityOrigin"))

    def _walk(node: dict[str, Any], *, is_root: bool) -> None:
        nonlocal uninspected
        frame = node.get("frame") or {}
        if not is_root and isinstance(frame, dict) and (fid := str(frame.get("id") or "")):
            if main_origin and _valid_security_origin(frame.get("securityOrigin")) == main_origin:
                same_origin.append(fid)
            else:
                uninspected += 1
                return
        for child in node.get("childFrames") or ():
            if isinstance(child, dict):
                _walk(child, is_root=False)

    _walk(root, is_root=True)
    return same_origin, uninspected


def _prefix_ax_nodes(nodes: list[dict[str, Any]], prefix: str) -> list[dict[str, Any]]:
    """Namespace AX nodeIds per frame so child-frame nodeIds never collide with the main frame."""
    out: list[dict[str, Any]] = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        cloned = dict(node)
        if nid := cloned.get("nodeId"):
            cloned["nodeId"] = f"{prefix}:{nid}"
        if cids := cloned.get("childIds"):
            cloned["childIds"] = [f"{prefix}:{c}" for c in cids]
        out.append(cloned)
    return out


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
    # Chrome exposes private picker fields as AX descendants of the native input.
    picker_children = {
        str(child.get("nodeId"))
        for node in ax_nodes
        if tags.get(node.get("backendDOMNodeId"), "").removeprefix("input:") in _HTML_PICKERS
        for child in itertools.islice(_ax_descendants(ax_by_id, node), 64)
    }
    headings: list[str] = []
    statuses: list[ViewElement] = []
    tables: list[ViewElement] = []
    in_viewport: list[ViewElement] = []
    off_viewport: list[ViewElement] = []

    for node in ax_nodes:
        node_id = str(node.get("nodeId") or "")
        if node.get("ignored") or node_id in picker_children:
            continue
        role = _ax_str(node.get("role")).lower()
        name = _ax_str(node.get("name")).strip()
        if role == "heading" and name:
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
                and (message := _status_text(ax_by_id, node))
            ):
                statuses.append(ViewElement(refs.ref_for(tab_id, doc_epoch, backend_id), role, message))
            continue
        if tag == "table" and role in {"table", "grid", "treegrid"} and len(tables) < 3 and rect is not None:
            if rect[2] > 0 and rect[3] > 0:
                tables.append(ViewElement(refs.ref_for(tab_id, doc_epoch, backend_id), "table", name, region=region))
            continue
        if role not in _INTERACTIVE_ROLES and not tag.startswith("input:"):
            continue
        if role == "option" and not _option_parent_public(
            node_id, ax_by_id, parent_of, snapshot_ok=snapshot_ok, tags=tags, password_ids=password_ids
        ):
            continue
        control = ""
        if tag == "select" or tag.startswith("input:"):
            control = tag
        elif role == "combobox" and tag:
            control = "custom"
        value = _ax_str(node.get("value")).strip()
        if value:
            if backend_id in password_ids:
                value = "[REDACTED]"
            elif not (snapshot_ok and backend_id in tags) and role in _SENSITIVE_VALUE_ROLES:
                value = ""
        states = _ax_states(node)
        elem = ViewElement(
            ref=refs.ref_for(tab_id, doc_epoch, backend_id),
            role=role,
            name=name,
            value=value,
            states=states,
            region=region,
            control=control,
        )
        if rect is None:
            in_viewport.append(elem)
            continue
        _x, y, w, h = rect
        if w <= 0 and h <= 0:
            off_viewport.append(elem)
        elif y + h >= scroll_y - 40 and y <= scroll_y + viewport_h + 40:
            in_viewport.append(elem)
        else:
            off_viewport.append(elem)

    # Keep viewport elements first, then append offscreen tail so landmarks/footer buttons remain discoverable.
    combined = tuple(statuses + tables + in_viewport + off_viewport)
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
