# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure AX-tree, DOMSnapshot, frame-origin, and bounded ``RefTable`` helpers for ``driver.observe``."""

from __future__ import annotations

import itertools
from collections.abc import Iterator
from typing import Any

from ..protocol import BrowserError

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
_SENSITIVE_VALUE_ROLES = frozenset({"textbox", "searchbox", "combobox", "spinbutton", "listbox"})
_REF_COUNTER = itertools.count(1)
_DEFAULT_MAX_REFS_PER_TAB = 2000


class RefTable:
    """Instance-wide opaque ``eN`` table scoped by ``(tab_id, doc_epoch, backend_node_id)``.

    Process-monotonic numbering guarantees a ref minted on one instance, tab, or document can never
    resolve on another. Per-tab LRU bounding prevents unbounded memory growth on long-lived SPAs.
    """

    def __init__(self, *, max_per_tab: int = _DEFAULT_MAX_REFS_PER_TAB) -> None:
        self._max_per_tab = max(1, max_per_tab)
        self._key_to_ref: dict[tuple[str, int, int], str] = {}
        self._ref_to_key: dict[str, tuple[str, int, int]] = {}
        self._tab_lru: dict[str, dict[str, None]] = {}

    @property
    def max_per_tab(self) -> int:
        return self._max_per_tab

    def ref_for(self, tab_id: str, doc_epoch: int, backend_node_id: int) -> str:
        key = (tab_id, doc_epoch, backend_node_id)
        tab_lru = self._tab_lru.setdefault(tab_id, {})
        existing = self._key_to_ref.get(key)
        if existing is not None:
            tab_lru.pop(existing, None)
            tab_lru[existing] = None
            return existing
        ref = f"e{next(_REF_COUNTER)}"
        self._key_to_ref[key] = ref
        self._ref_to_key[ref] = key
        tab_lru[ref] = None
        while len(tab_lru) > self._max_per_tab:
            oldest = next(iter(tab_lru))
            tab_lru.pop(oldest, None)
            old_key = self._ref_to_key.pop(oldest, None)
            if old_key is not None:
                self._key_to_ref.pop(old_key, None)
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
        tab_lru = self._tab_lru.get(tab_id)
        if tab_lru is None:
            return
        if keep_epoch is None:
            self._tab_lru.pop(tab_id, None)
            for ref in tab_lru:
                key = self._ref_to_key.pop(ref, None)
                if key is not None:
                    self._key_to_ref.pop(key, None)
            return
        stale = [ref for ref in tab_lru if (entry := self._ref_to_key.get(ref)) is None or entry[1] != keep_epoch]
        for ref in stale:
            tab_lru.pop(ref, None)
            key = self._ref_to_key.pop(ref, None)
            if key is not None:
                self._key_to_ref.pop(key, None)
        if not tab_lru:
            self._tab_lru.pop(tab_id, None)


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


def _status_text(
    by_id: dict[str, dict[str, Any]],
    node: dict[str, Any],
    *,
    tags: dict[int, str] | None = None,
    password_ids: set[int] | None = None,
) -> str:
    """Collect status/alert summary text without descending into editable or sensitive form controls."""
    parts: list[str] = []
    length = 0
    seen = 0
    pending = list(reversed(node.get("childIds") or ()))
    while pending and seen < 48:
        child = by_id.get(str(pending.pop()))
        if child is None:
            continue
        seen += 1
        role = _ax_str(child.get("role")).lower()
        bid = child.get("backendDOMNodeId")
        if role in _SENSITIVE_VALUE_ROLES or role == "option":
            continue
        if isinstance(bid, int) and (
            (password_ids and bid in password_ids) or (tags and tags.get(bid) in {"input", "textarea", "select"})
        ):
            continue
        if not child.get("ignored") and role == "statictext" and (text := _ax_str(child.get("name")).strip()):
            parts.append(text[: 120 - length])
            length += len(text) + 1
            if length >= 120:
                break
        pending.extend(reversed(child.get("childIds") or ()))
    return " ".join(parts)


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
