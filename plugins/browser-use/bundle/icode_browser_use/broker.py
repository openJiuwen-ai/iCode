# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single unbypassable capability dispatcher for Browser Use v0.3.

Statically partitions ``READ_ONLY_METHODS`` and ``WRITE_METHODS``.
In PR-A (``readonly=True``), ``broker.py`` structurally cannot dispatch any write
method. All incoming helper frames are validated fail-closed: exact protocol
version, matching ``run_id``, strictly monotonic ``seq``, handle ownership,
serial ``in_flight <= 1``, call budget, and three-state result checking.
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Final, Literal

from .egress import redact_value, sanitize_url
from .policy import BrowserConfig, url_origin, validate_write_origin
from .protocol import ActionRecord, BrowserDriver, BrowserError, ScreenshotOutcome

PROTOCOL_VERSION: Final = 1

READ_ONLY_METHODS: Final[frozenset[str]] = frozenset(
    {
        "browser.tabs",
        "tab.url",
        "tab.title",
        "tab.snapshot",
        "tab.screenshot",
        "tab.waitFor",
        "tab.dialog",
        "tab.one",
        "tab.queryAll",
        "tab.queryFields",
        "node.one",
        "node.queryAll",
        "node.queryFields",
        "node.text",
        "node.attr",
        "node.value",
        "node.checked",
        "node.options",
    }
)

_URL_ATTRS: Final[frozenset[str]] = frozenset({"href", "src", "action", "formaction"})


def _split_top_level_field(raw: str) -> tuple[str, str]:
    quote = ""
    esc = False
    brackets = 0
    parens = 0
    for i, ch in enumerate(raw):
        if quote:
            if esc:
                esc = False
                continue
            if ch == "\\":
                esc = True
                continue
            if ch == quote:
                quote = ""
            continue
        if ch in {"'", '"'}:
            quote = ch
        elif ch == "[":
            brackets += 1
        elif ch == "]" and brackets > 0:
            brackets -= 1
        elif ch == "(":
            parens += 1
        elif ch == ")" and parens > 0:
            parens -= 1
        elif brackets == 0 and parens == 0 and ch == ":" and i + 1 < len(raw) and raw[i + 1] == ":":
            return raw[:i].strip(), raw[i + 2 :].strip()
    return raw, ""


def _spec_attr_name(expr: object) -> str:
    if not isinstance(expr, str):
        return ""
    raw = expr.strip()
    while raw:
        if raw.startswith("@"):
            return raw[1:].strip().lower()
        _, suffix = _split_top_level_field(raw)
        if not suffix:
            return ""
        raw = suffix
    return ""


# Disjoint from READ_ONLY_METHODS and unreachable when readonly=True.
WRITE_METHODS: Final[frozenset[str]] = frozenset(
    {
        "node.click",
        "node.fill",
        "node.selectValue",
        "node.press",
        "node.scroll",
        "tab.respondDialog",
        "tab.close",
    }
)

ResultPresence = Literal["present", "absent", "unknown"]


def classify_result_field(container: Any, key: str) -> tuple[ResultPresence, Any]:
    """Three-state lookup separating explicit ``null`` (``absent``) from missing/corrupt fields (``unknown``)."""
    if not isinstance(container, dict):
        return "unknown", None
    if key not in container:
        return "unknown", None
    val = container[key]
    if val is None:
        return "absent", None
    return "present", val


def parse_json_object_strict(raw: bytes, *, max_bytes: int) -> dict[str, Any]:
    """Parse one UTF-8 JSON object frame fail-closed, rejecting duplicate keys and oversize payloads."""
    if len(raw) > max_bytes:
        raise BrowserError("frame_too_large", f"Frame exceeds {max_bytes} bytes limit.")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise BrowserError("protocol_error", f"Frame is not valid UTF-8: {exc}") from exc

    def _no_dupes(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in pairs:
            if k in out:
                raise BrowserError("protocol_error", f"Duplicate JSON key: {k!r}")
            out[k] = v
        return out

    try:
        parsed = json.loads(text, object_pairs_hook=_no_dupes)
    except BrowserError:
        raise
    except json.JSONDecodeError as exc:
        raise BrowserError("protocol_error", f"Invalid JSON frame: {exc}") from exc
    if not isinstance(parsed, dict):
        raise BrowserError("protocol_error", "Protocol frame must be a JSON object.")
    return parsed


@dataclass
class RunBroker:
    """Per-run capability broker bound to one ``(owner, run_id, tab_id, doc_epoch)``."""

    driver: BrowserDriver
    owner_key: tuple[str, str]
    run_id: str
    tab_id: str
    doc_epoch: int
    readonly: bool = True
    max_calls: int = 128
    max_writes: int = 16
    initial_origin: str = ""
    initial_tab_ids: frozenset[str] = field(default_factory=frozenset)
    config: BrowserConfig | None = None
    ledger_is_full: Callable[[], bool] | None = None
    run_deadline: float | None = None
    _last_seq: int = 0
    _calls_used: int = 0
    _writes_used: int = 0
    _in_flight: int = 0
    _revoked: bool = False
    _halted_writes_reason: str = ""
    _issued_handles: set[int] = field(default_factory=set)
    actions: list[ActionRecord] = field(default_factory=list)
    screenshots: list[ScreenshotOutcome] = field(default_factory=list)

    @property
    def calls_used(self) -> int:
        return self._calls_used

    @property
    def writes_used(self) -> int:
        return self._writes_used

    @property
    def halted_writes_reason(self) -> str:
        return self._halted_writes_reason

    def revoke(self) -> None:
        self._revoked = True
        self._issued_handles.clear()

    def _require_live_handle(self, raw_handle: Any) -> int:
        if type(raw_handle) is not int or raw_handle <= 0:
            raise BrowserError("invalid_input", "Node handle must be a positive integer.")
        if raw_handle not in self._issued_handles:
            raise BrowserError("stale_node", f"Handle {raw_handle} does not belong to this run/document.")
        return raw_handle

    def _require_doc_unchanged(self, info_epoch: int) -> None:
        if info_epoch != self.doc_epoch:
            raise BrowserError("doc_changed", "Top-level document changed during query; rerun from scratch.")

    async def handle_call_frame(self, frame: dict[str, Any]) -> Any:
        if self._revoked:
            raise BrowserError("cancelled", "Run capability has been revoked.")
        if self._in_flight > 0:
            raise BrowserError("protocol_error", "Concurrent proxy calls are forbidden (serial in-flight <= 1).")

        v_state, v = classify_result_field(frame, "v")
        run_state, run = classify_result_field(frame, "run")
        seq_state, seq = classify_result_field(frame, "seq")
        method_state, method = classify_result_field(frame, "method")
        args_state, args = classify_result_field(frame, "args")
        handle_state, handle = classify_result_field(frame, "handle")

        if v_state != "present" or type(v) is not int or v != PROTOCOL_VERSION:
            raise BrowserError("protocol_error", "Unsupported or missing protocol version.")
        if run_state != "present" or run != self.run_id:
            raise BrowserError("protocol_error", "Frame run_id mismatch.")
        if seq_state != "present" or type(seq) is not int or seq <= self._last_seq:
            raise BrowserError("protocol_error", "Frame seq must be a strictly increasing integer.")
        if method_state != "present" or not isinstance(method, str):
            raise BrowserError("protocol_error", "Frame method must be a string.")
        if args_state != "present" or not isinstance(args, dict):
            raise BrowserError("protocol_error", "Frame args must be a JSON object.")
        if handle_state == "unknown":
            raise BrowserError("protocol_error", "Frame handle field must be explicitly null or integer.")

        is_write = method in WRITE_METHODS
        if is_write and self.readonly:
            raise BrowserError("policy_denied", f"Write method {method!r} is forbidden in browser_query.")
        if not is_write and method not in READ_ONLY_METHODS:
            raise BrowserError("policy_denied", f"Unknown or disallowed proxy method: {method!r}")

        if self._calls_used >= self.max_calls:
            raise BrowserError("call_limit_exceeded", f"Exceeded maximum {self.max_calls} proxy calls per run.")

        self._last_seq = seq
        self._calls_used += 1
        self._in_flight += 1
        try:
            handle_val = handle if handle_state == "present" else None
            if is_write:
                raw_result = await self._execute_write(method, handle_val, args, seq=seq)
            else:
                raw_result = await self._execute_readonly(method, handle_val, args)
            return redact_value(raw_result)
        finally:
            self._in_flight -= 1

    async def _execute_readonly(self, method: str, handle: Any, args: dict[str, Any]) -> Any:
        if method == "browser.tabs":
            tabs = await self.driver.list_tabs()
            out: list[dict[str, Any]] = []
            for t in tabs:
                try:
                    live_title = await self.driver.read_tab_title(t.tab_id)
                    title_val, title_src = live_title, "live"
                except BrowserError:
                    title_val, title_src = t.title, "cache"
                out.append(
                    {
                        "tabId": t.tab_id,
                        "url": sanitize_url(t.url),
                        "title": title_val,
                        "titleSource": title_src,
                        "active": t.active,
                    }
                )
            return out

        info = await self.driver.tab_info(self.tab_id)
        self._require_doc_unchanged(info.doc_epoch)

        if method == "tab.url":
            return sanitize_url(info.url)
        if method == "tab.title":
            return await self.driver.read_tab_title(self.tab_id)
        if method == "tab.snapshot":
            limit = args.get("limit", 80)
            root_css = args.get("rootCss")
            res = await self.driver.snapshot(
                self.tab_id,
                limit=int(limit) if isinstance(limit, int) and not isinstance(limit, bool) else 80,
                root_css=str(root_css) if isinstance(root_css, str) and root_css else None,
            )
            self._require_present_keys(res, ("url", "title", "complete", "hasFrames", "hasShadowRoots", "items"))
            res["url"] = sanitize_url(str(res["url"]))
            return res
        if method == "tab.screenshot":
            shot = await self.driver.screenshot(self.tab_id)
            self.screenshots.append(shot)
            return {"path": shot.path, "width": shot.width, "height": shot.height, "mimeType": shot.mime_type}
        if method == "tab.dialog":
            return await self.driver.get_dialog(self.tab_id)
        if method == "tab.waitFor":
            css = args.get("css")
            if not isinstance(css, str) or not css.strip():
                raise BrowserError("invalid_input", "css selector must be a non-empty string.")
            state = str(args.get("state") or "visible")
            raw_ms = args.get("timeoutMs", 5000)
            req_s = (
                max(0.0, min(float(raw_ms) / 1000.0, 15.0))
                if isinstance(raw_ms, (int, float)) and not isinstance(raw_ms, bool)
                else 5.0
            )
            clamped_by_deadline = False
            if self.run_deadline is not None:
                rem_s = self.run_deadline - time.monotonic()
                if rem_s <= 0:
                    raise BrowserError("timeout", "Run execution deadline exceeded before waitFor.")
                clamped_by_deadline = rem_s < req_s
                timeout_s = min(req_s, rem_s)
            else:
                timeout_s = max(0.05, req_s)
            ready = await self.driver.wait_for(
                self.tab_id, css=css, state=state, timeout_s=timeout_s, expected_doc_epoch=self.doc_epoch
            )
            if not ready and (
                clamped_by_deadline or (self.run_deadline is not None and time.monotonic() >= self.run_deadline)
            ):
                raise BrowserError("timeout", "Run execution deadline exceeded during waitFor.")
            return {"ready": ready}

        if method == "tab.one":
            return await self._dom_one(scope=None, args=args)
        if method == "tab.queryAll":
            return await self._dom_query_all(scope=None, args=args)
        if method == "tab.queryFields":
            return await self._dom_query_fields(scope=None, args=args)

        node_handle = self._require_live_handle(handle)
        if method == "node.one":
            return await self._dom_one(scope=node_handle, args=args)
        if method == "node.queryAll":
            return await self._dom_query_all(scope=node_handle, args=args)
        if method == "node.queryFields":
            return await self._dom_query_fields(scope=node_handle, args=args)
        if method in {"node.text", "node.attr", "node.value", "node.checked", "node.options"}:
            read_op = method.split(".", 1)[1]
            res = await self.driver.eval_dom_op(
                self.tab_id,
                run_id=self.run_id,
                doc_epoch=self.doc_epoch,
                op="nodeRead",
                payload={"handle": node_handle, "readOp": read_op, "arg": args},
            )
            state, val = classify_result_field(res, "value")
            if state == "unknown":
                raise BrowserError("protocol_error", f"DOM response missing required 'value' field for {method}.")
            if (
                method == "node.attr"
                and isinstance(val, str)
                and str(args.get("name") or "").strip().lower() in _URL_ATTRS
            ):
                val = sanitize_url(val)
            return val
        raise BrowserError("policy_denied", f"Method {method!r} is not routable in read-only broker.")

    async def _admit_write(self, method: str) -> None:
        """Single write admission gate covering ALL 7 write ops (incl. respondDialog and close)."""
        if not self.run_id:
            self._halted_writes_reason = "missing_run_id"
            raise BrowserError("protocol_error", "Write admission requires a non-empty run_id.")
        if self._halted_writes_reason:
            raise BrowserError("write_halted", f"Subsequent writes halted: {self._halted_writes_reason}")
        if self.ledger_is_full is not None and self.ledger_is_full():
            self._halted_writes_reason = "owner_ledger_full"
            raise BrowserError(
                "write_halted",
                "Owner unresolved unknown-action ledger is full; verify pending actions before writing.",
            )
        if self._writes_used >= self.max_writes:
            self._halted_writes_reason = "write_limit_exceeded"
            raise BrowserError("call_limit_exceeded", f"Exceeded maximum {self.max_writes} write calls per run.")

        info = await self.driver.tab_info(self.tab_id)
        self._require_doc_unchanged(info.doc_epoch)
        cur_origin = url_origin(info.url)
        if self.config is not None:
            validate_write_origin(info.url, self.config)
        if self.initial_origin and cur_origin and cur_origin != self.initial_origin:
            self._halted_writes_reason = f"origin_changed ({cur_origin})"
            raise BrowserError("policy_denied", f"Top-level origin changed to {cur_origin!r}; halting writes.")
        if method != "tab.respondDialog":
            tabs = await self.driver.list_tabs()
            new_tabs = {t.tab_id for t in tabs} - self.initial_tab_ids
            if self.initial_tab_ids and new_tabs:
                self._halted_writes_reason = f"new_tab_opened ({sorted(new_tabs)})"
                raise BrowserError(
                    "doc_changed",
                    f"New tab(s) opened ({sorted(new_tabs)}); inspect browser.tabs() and target explicitly.",
                )
            dlg = await self.driver.get_dialog(self.tab_id)
            if dlg is not None:
                self._halted_writes_reason = "dialog_open"
                raise BrowserError("dialog_open", "A JavaScript dialog is open; respond or inspect before writing.")

    async def _execute_write(self, method: str, handle: Any, args: dict[str, Any], *, seq: int) -> Any:
        from .driver.dispatch import WriteDispatchError

        try:
            await self._admit_write(method)
            self._writes_used += 1
            if method == "tab.respondDialog":
                accept = bool(args.get("accept", False))
                raw_prompt = args.get("promptText")
                prompt_text = str(raw_prompt) if raw_prompt is not None else None
                rec, res = await self.driver.respond_dialog(
                    self.tab_id, accept=accept, prompt_text=prompt_text, seq=seq, run_id=self.run_id
                )
            elif method == "tab.close":
                rec, res = await self.driver.close_tab(self.tab_id, seq=seq, run_id=self.run_id)
            else:
                node_handle = self._require_live_handle(handle)
                if method == "node.click":
                    rec, res = await self.driver.click_node(
                        self.tab_id, run_id=self.run_id, doc_epoch=self.doc_epoch, handle=node_handle, seq=seq
                    )
                elif method == "node.fill":
                    rec, res = await self.driver.fill_node(
                        self.tab_id,
                        run_id=self.run_id,
                        doc_epoch=self.doc_epoch,
                        handle=node_handle,
                        text=str(args.get("text", "")),
                        seq=seq,
                    )
                elif method == "node.selectValue":
                    rec, res = await self.driver.select_node_value(
                        self.tab_id,
                        run_id=self.run_id,
                        doc_epoch=self.doc_epoch,
                        handle=node_handle,
                        value=str(args.get("value", "")),
                        seq=seq,
                    )
                elif method == "node.press":
                    rec, res = await self.driver.press_node(
                        self.tab_id,
                        run_id=self.run_id,
                        doc_epoch=self.doc_epoch,
                        handle=node_handle,
                        key=str(args.get("key", "")),
                        seq=seq,
                    )
                elif method == "node.scroll":
                    rec, res = await self.driver.scroll_node(
                        self.tab_id, run_id=self.run_id, doc_epoch=self.doc_epoch, handle=node_handle, seq=seq
                    )
                else:
                    raise BrowserError("policy_denied", f"Unknown write method: {method!r}")
        except WriteDispatchError as exc:
            self.actions.append(exc.record)
            if exc.record.dispatch == "unknown":
                self._halted_writes_reason = f"unknown_dispatch (seq={seq}, op={method})"
            elif not self._halted_writes_reason:
                # A09: latch write halt on ANY rejected write call (no error-code whitelist).
                self._halted_writes_reason = f"write_blocked (seq={seq}, op={method}, code={exc.code})"
            raise
        except BrowserError as exc:
            if not self._halted_writes_reason:
                self._halted_writes_reason = f"write_blocked (seq={seq}, op={method}, code={exc.code})"
            raise
        self.actions.append(rec)
        if rec.dispatch == "unknown":
            self._halted_writes_reason = f"unknown_dispatch (seq={seq}, op={method})"
        return res

    @staticmethod
    def _require_present_keys(data: Any, keys: tuple[str, ...]) -> None:
        if not isinstance(data, dict):
            raise BrowserError("protocol_error", "Expected JSON object from DOM runtime.")
        for key in keys:
            state, _ = classify_result_field(data, key)
            if state == "unknown":
                raise BrowserError("protocol_error", f"DOM response missing required field {key!r}.")

    async def _dom_one(self, *, scope: int | None, args: dict[str, Any]) -> dict[str, Any]:
        css = args.get("css")
        if not isinstance(css, str) or not css.strip():
            raise BrowserError("invalid_input", "css selector must be a non-empty string.")
        res = await self.driver.eval_dom_op(
            self.tab_id,
            run_id=self.run_id,
            doc_epoch=self.doc_epoch,
            op="one",
            payload={"scope": scope, "css": css},
        )
        state, val = classify_result_field(res, "value")
        if state != "present" or not isinstance(val, dict):
            raise BrowserError("protocol_error", "DOM 'one' response missing handle object.")
        h_state, h_val = classify_result_field(val, "handle")
        if h_state != "present" or type(h_val) is not int or h_val <= 0:
            raise BrowserError("protocol_error", "DOM 'one' returned invalid handle.")
        if h_val in self._issued_handles:
            raise BrowserError("protocol_error", f"DOM 'one' reused previously issued handle {h_val}.")
        self._issued_handles.add(h_val)
        return {"handle": h_val}

    async def _dom_query_all(self, *, scope: int | None, args: dict[str, Any]) -> dict[str, Any]:
        css = args.get("css")
        if not isinstance(css, str) or not css.strip():
            raise BrowserError("invalid_input", "css selector must be a non-empty string.")
        limit = args.get("limit", 60)
        payload: dict[str, Any] = {"scope": scope, "css": css, "limit": limit}
        if "offset" in args:
            payload["offset"] = args["offset"]
        res = await self.driver.eval_dom_op(
            self.tab_id,
            run_id=self.run_id,
            doc_epoch=self.doc_epoch,
            op="queryAll",
            payload=payload,
        )
        state, val = classify_result_field(res, "value")
        if state != "present" or not isinstance(val, dict):
            raise BrowserError("protocol_error", "DOM 'queryAll' response missing value object.")
        self._require_present_keys(val, ("handles", "total", "complete"))
        handles = val["handles"]
        if not isinstance(handles, list) or not all(type(h) is int and h > 0 for h in handles):
            raise BrowserError("protocol_error", "DOM 'queryAll' returned invalid handles list.")
        if len(set(handles)) != len(handles) or any(h in self._issued_handles for h in handles):
            raise BrowserError("protocol_error", "DOM 'queryAll' returned duplicate or reused handle.")
        self._issued_handles.update(handles)
        return {"handles": handles, "total": val["total"], "complete": bool(val["complete"])}

    async def _dom_query_fields(self, *, scope: int | None, args: dict[str, Any]) -> dict[str, Any]:
        css = args.get("css")
        spec = args.get("spec")
        if not isinstance(css, str) or not css.strip():
            raise BrowserError("invalid_input", "css selector must be a non-empty string.")
        if not isinstance(spec, dict) or not spec:
            raise BrowserError("invalid_input", "spec must be a non-empty object.")
        limit = args.get("limit", 200)
        payload: dict[str, Any] = {"scope": scope, "css": css, "spec": spec, "limit": limit}
        if "offset" in args:
            payload["offset"] = args["offset"]
        res = await self.driver.eval_dom_op(
            self.tab_id,
            run_id=self.run_id,
            doc_epoch=self.doc_epoch,
            op="queryFields",
            payload=payload,
        )
        state, val = classify_result_field(res, "value")
        if state != "present" or not isinstance(val, dict):
            raise BrowserError("protocol_error", "DOM 'queryFields' response missing value object.")
        self._require_present_keys(val, ("rows", "total", "complete"))
        if not isinstance(val["rows"], list):
            raise BrowserError("protocol_error", "DOM 'queryFields' returned invalid rows list.")
        rows = val["rows"]
        url_keys = tuple(k for k, v in spec.items() if _spec_attr_name(v) in _URL_ATTRS)
        if url_keys:
            sanitized_rows: list[Any] = []
            for row in rows:
                if isinstance(row, dict):
                    copied = dict(row)
                    for key in url_keys:
                        if isinstance(copied.get(key), str):
                            copied[key] = sanitize_url(copied[key])
                    sanitized_rows.append(copied)
                else:
                    sanitized_rows.append(row)
            rows = sanitized_rows
        return {"rows": rows, "total": val["total"], "complete": bool(val["complete"])}
