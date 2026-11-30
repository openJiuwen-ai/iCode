# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure AX-tree, DOMSnapshot, frame-origin, and bounded ``RefTable`` helpers for ``driver.observe``."""

from __future__ import annotations

import itertools
from collections.abc import Iterator
from dataclasses import dataclass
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


@dataclass(frozen=True)
class AxRedaction:
    """Single-source AX subtree redaction policy computed once per snapshot (fail-closed, unbounded depth)."""

    redacted_roots: frozenset[str]
    unverified_roots: frozenset[str]
    redacted_subtrees: frozenset[str]
    control_subtrees: frozenset[str]
    public_option_ids: frozenset[str]


def _classify_ax_subtrees(
    by_id: dict[str, dict[str, Any]],
    parent_of: dict[str, str],
    *,
    snapshot_ok: bool,
    tags: dict[int, str],
    password_ids: set[int],
) -> AxRedaction:
    """Propagate sensitivity, control boundaries, and verified-public select ownership in one top-down AX pass."""
    redacted_roots: set[str] = set()
    unverified_roots: set[str] = set()
    redacted_subtrees: set[str] = set()
    control_subtrees: set[str] = set()
    public_option_ids: set[str] = set()
    visited: set[str] = set()

    roots = [nid for nid in by_id if nid not in parent_of]
    # Also seed any disconnected cycle nodes so every node in by_id is visited exactly once.
    stack: list[tuple[str, bool, bool, bool]] = [(nid, False, False, False) for nid in reversed(roots)]

    def _drain() -> None:
        while stack:
            nid, in_redacted, in_control, owner_select_public = stack.pop()
            if nid in visited:
                continue
            visited.add(nid)
            node = by_id.get(nid)
            if node is None:
                continue
            role = _ax_str(node.get("role")).lower()
            raw_bid = node.get("backendDOMNodeId")
            bid = raw_bid if isinstance(raw_bid, int) and raw_bid > 0 else None
            tag = tags.get(bid, "") if bid is not None else ""
            verified_public = bool(snapshot_ok and bid is not None and bid in tags and bid not in password_ids)

            is_redacted_root = bool(bid is not None and bid in password_ids)
            is_unverified_root = bool(not is_redacted_root and role in _SENSITIVE_VALUE_ROLES and not verified_public)
            is_control = bool(
                is_redacted_root
                or is_unverified_root
                or role in _SENSITIVE_VALUE_ROLES
                or role == "option"
                or tag in {"input", "textarea", "select"}
            )
            node_redacted = in_redacted or is_redacted_root or is_unverified_root
            node_control = in_control or is_control

            if is_redacted_root:
                redacted_roots.add(nid)
            elif is_unverified_root:
                unverified_roots.add(nid)
            if node_redacted:
                redacted_subtrees.add(nid)
            if node_control:
                control_subtrees.add(nid)
            if role == "option" and owner_select_public and not node_redacted:
                public_option_ids.add(nid)

            if role in {"combobox", "listbox"} or tag == "select":
                child_select_public = (not node_redacted) and verified_public
            else:
                child_select_public = owner_select_public and not node_redacted

            for child_id in reversed(node.get("childIds") or ()):
                cid = str(child_id)
                if cid not in visited:
                    stack.append((cid, node_redacted, node_control, child_select_public))

    _drain()
    for nid in by_id:
        if nid not in visited:
            stack.append((nid, False, False, False))
            _drain()

    return AxRedaction(
        redacted_roots=frozenset(redacted_roots),
        unverified_roots=frozenset(unverified_roots),
        redacted_subtrees=frozenset(redacted_subtrees),
        control_subtrees=frozenset(control_subtrees),
        public_option_ids=frozenset(public_option_ids),
    )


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
    skip_ids: frozenset[str] = frozenset(),
) -> str:
    """Collect status/alert summary text while skipping all control subtrees flagged by ``_classify_ax_subtrees``."""
    parts: list[str] = []
    length = 0
    seen = 0
    pending = list(reversed(node.get("childIds") or ()))
    while pending and seen < 48:
        cid = str(pending.pop())
        if cid in skip_ids:
            continue
        child = by_id.get(cid)
        if child is None:
            continue
        seen += 1
        role = _ax_str(child.get("role")).lower()
        if role in _SENSITIVE_VALUE_ROLES or role == "option":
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
