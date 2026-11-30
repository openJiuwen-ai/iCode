# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Regression tests for PR #383 dual-review findings (OOPIF Fetch guard, tab init race, read redaction, slotted Shadow clicks, RefTable >2000 self-eviction)."""

from __future__ import annotations

import asyncio
import http.server
import re
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from chrys.extensions import ToolContext

from icode_browser_use import adapter
from icode_browser_use import runtime as runtime_mod
from icode_browser_use.cdp import discover_chrome
from icode_browser_use.driver.observe import RefTable, capture_page_state
from icode_browser_use.driver.observe_ax import _classify_ax_subtrees, _compute_regions, _status_text
from icode_browser_use.policy import BrowserConfig
from icode_browser_use.protocol import TabInfo


def _ctx(tmp_path: Path, session_id: str) -> ToolContext:
    return ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        agent_name="Code",
        session_id=session_id,
        invocation_type="turn",
        invocation_id="turn-1",
    )


def _start_http_server(
    handler_fn: Callable[[http.server.BaseHTTPRequestHandler], None],
) -> tuple[http.server.ThreadingHTTPServer, threading.Thread, int]:
    class _Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            handler_fn(self)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, port


def _send_html(req: http.server.BaseHTTPRequestHandler, body: str, *, status: int = 200) -> None:
    raw = body.encode("utf-8")
    req.send_response(status)
    req.send_header("Content-Type", "text/html; charset=utf-8")
    req.send_header("Content-Length", str(len(raw)))
    req.end_headers()
    req.wfile.write(raw)


async def test_review5_large_page_over_2000_elements_never_evicts_view_refs() -> None:
    """Finding #5: Pages with >2000 interactive elements cap before minting refs so VIEW never emits stale refs."""
    total_nodes = 2500
    ax_nodes = [
        {
            "nodeId": f"n{i}",
            "role": {"value": "button"},
            "name": {"value": f"Btn {i}"},
            "backendDOMNodeId": i,
        }
        for i in range(1, total_nodes + 1)
    ]
    # First 50 buttons are inside the viewport; the remaining 2,450 are offscreen.
    bounds = [[10, i * 10 if i <= 50 else 5000 + i * 10, 80, 20] for i in range(1, total_nodes + 1)]
    snapshot = {
        "strings": ["BUTTON"],
        "documents": [
            {
                "nodes": {
                    "backendNodeId": list(range(1, total_nodes + 1)),
                    "nodeName": [0] * total_nodes,
                    "attributes": [[]] * total_nodes,
                },
                "layout": {
                    "nodeIndex": list(range(total_nodes)),
                    "bounds": bounds,
                },
            }
        ],
    }

    class _LargePageCdp:
        async def send(self, method: str, _params: dict[str, Any] | None = None, **_kwargs: Any) -> dict[str, Any]:
            if method == "Accessibility.getFullAXTree":
                return {"nodes": ax_nodes}
            if method == "Page.getFrameTree":
                return {"frameTree": {"frame": {"id": "main", "securityOrigin": "https://big.example"}}}
            if method == "DOMSnapshot.captureSnapshot":
                return snapshot
            if method == "Page.getLayoutMetrics":
                return {"cssVisualViewport": {"clientHeight": 900.0, "pageY": 0.0}}
            return {}

    refs = RefTable(max_per_tab=2000)
    tabs = (TabInfo("t1", "Big", "https://big.example", active=True),)
    for _ in range(2):
        state = await capture_page_state(
            _LargePageCdp(),  # type: ignore[arg-type]
            "sid-1",
            refs,
            tab_id="t1",
            doc_epoch=1,
            url="https://big.example",
            title="Big",
            tabs=tabs,
            dialog=None,
        )
        assert len(state.elements) == 2000
        assert state.offscreen_count == 2450
        # Every single element emitted in [VIEW] (especially top-of-viewport e1..e50) MUST still resolve!
        assert refs.resolve(state.elements[0].ref, tab_id="t1", doc_epoch=1) == 1
        for el in state.elements:
            assert refs.resolve(el.ref, tab_id="t1", doc_epoch=1) > 0


@pytest.mark.skipif(discover_chrome() is None, reason="No local Chrome/Chromium/Edge installed")
async def test_review1_real_chrome_oopif_subsequent_navigation_blocked(tmp_path: Path) -> None:
    """Finding #1: Cross-origin OOPIF subsequent navigation to an unallowed local server must be blocked."""
    blocked_hits: list[str] = []
    iframe_hits: list[str] = []

    srv_blocked, th_blocked, port_blocked = _start_http_server(
        lambda req: (blocked_hits.append(req.path), _send_html(req, "<h1>LOCAL SECRET</h1>"))[1]
    )
    srv_iframe, th_iframe, port_iframe = _start_http_server(
        lambda req: (
            iframe_hits.append(req.path),
            _send_html(
                req,
                f"<!doctype html><html><body><p>OOPIF</p>"
                f"<script>setTimeout(() => {{ window.location.href = 'http://127.0.0.1:{port_blocked}/secret'; }}, 40);</script>"
                f"</body></html>",
            ),
        )[1]
    )
    srv_parent, th_parent, port_parent = _start_http_server(
        lambda req: _send_html(
            req,
            f"<!doctype html><html><body><h1>Parent</h1>"
            f"<iframe src='http://localhost:{port_iframe}/frame' width='400' height='200'></iframe>"
            f"</body></html>",
        )
    )

    origin_parent = f"http://127.0.0.1:{port_parent}"
    origin_iframe = f"http://localhost:{port_iframe}"
    adapter.reset_runtime_for_testing()
    runtime_mod.registry.configure(
        config=BrowserConfig(
            headless=True,
            allowed_origins=frozenset({origin_parent, origin_iframe}),
            session_idle_seconds=0.0,
        )
    )
    ctx = _ctx(tmp_path, "oopif-ssrf")
    try:
        out = await adapter.browser_goto(ctx, url=f"{origin_parent}/")
        assert "Parent" in out
        # Wait long enough for the OOPIF's timer-triggered navigation to fire and be blocked.
        await asyncio.sleep(0.8)
        assert iframe_hits, "Cross-origin OOPIF did not load as expected"
        assert blocked_hits == [], f"OOPIF bypassed Fetch guard and reached unallowed local server: {blocked_hits}"
        # Confirm OOPIF attachment did not pollute tab list.
        assert "tabs=1" in out or "t2" not in out
    finally:
        adapter.reset_runtime_for_testing()
        for srv, th in ((srv_parent, th_parent), (srv_iframe, th_iframe), (srv_blocked, th_blocked)):
            srv.shutdown()
            srv.server_close()
            th.join(timeout=2.0)


@pytest.mark.skipif(discover_chrome() is None, reason="No local Chrome/Chromium/Edge installed")
async def test_review2_real_chrome_new_tab_immediate_alert_and_fast_403(tmp_path: Path) -> None:
    """Finding #2: New tab running alert() immediately returns promptly with [DIALOG]; fast 403 preserves status warning."""

    def _route(req: http.server.BaseHTTPRequestHandler) -> None:
        if req.path == "/alert":
            _send_html(
                req,
                "<!doctype html><html><head><title>AlertPage</title></head>"
                "<body><script>alert('instant-dialog');</script><p>AfterAlert</p></body></html>",
            )
        elif req.path == "/forbidden":
            _send_html(req, "<!doctype html><html><body><h1>Forbidden</h1></body></html>", status=403)
        else:
            _send_html(
                req,
                "<!doctype html><html><body><h1>Home</h1>"
                '<a id="pop" target="_blank" href="/alert">Open Popup Alert</a></body></html>',
            )

    srv, th, port = _start_http_server(_route)
    origin = f"http://127.0.0.1:{port}"
    adapter.reset_runtime_for_testing()
    runtime_mod.registry.configure(
        config=BrowserConfig(headless=True, allowed_origins=frozenset({origin}), session_idle_seconds=0.0)
    )
    ctx = _ctx(tmp_path, "tab-init-race")
    try:
        await adapter.browser_goto(ctx, url=f"{origin}/")

        # 1. Explicit browser_tabs(new, url=...) to a page with immediate alert().
        t0 = time.monotonic()
        alert_out = await adapter.browser_tabs(ctx, action="new", url=f"{origin}/alert")
        elapsed = time.monotonic() - t0
        assert elapsed < 6.0, f"Immediate alert tab stalled for {elapsed:.2f}s"
        assert 'dialog=alert:"instant-dialog"' in alert_out

        after_dialog = await adapter.browser_dialog(ctx, accept=True)
        assert "dialog=none" in after_dialog

        # 2. Explicit browser_tabs(new, url=...) to a fast HTTP 403 preserves the status warning.
        forbidden_out = await adapter.browser_tabs(ctx, action="new", url=f"{origin}/forbidden")
        assert "HTTP 403 Forbidden" in forbidden_out

        # 3. Page-triggered target="_blank" popup with immediate alert() surfaces dialog immediately and dismisses cleanly.
        await adapter.browser_tabs(ctx, action="switch", tab_id="t1")
        t1 = time.monotonic()
        popup_click = await adapter.browser_act(ctx, [{"op": "click", "selector": "#pop"}])
        assert time.monotonic() - t1 < 6.0
        assert 'dialog=alert:"instant-dialog"' in popup_click
        after_popup_dialog = await adapter.browser_dialog(ctx, accept=True)
        assert "dialog=none" in after_popup_dialog
    finally:
        adapter.reset_runtime_for_testing()
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2.0)


@pytest.mark.skipif(discover_chrome() is None, reason="No local Chrome/Chromium/Edge installed")
async def test_review3_and_4_real_chrome_read_redaction_and_slotted_shadow_buttons(tmp_path: Path) -> None:
    """Findings #3 & #4: browser_read(text) redacts sensitive textarea/select; open & closed slotted Shadow buttons click cleanly."""
    html = """<!doctype html>
<html><body>
  <h1>Public Header</h1>
  <form id="sec-form">
    <p>Visible instructions</p>
    <textarea id="otp" autocomplete="section-auth one-time-code">SECRET-OTP-TEXTAREA</textarea>
    <select id="cc-month" autocomplete="billing cc-exp-month">
      <option value="09" selected>09-SECRET-MONTH</option>
      <option value="10">10-SECRET-MONTH</option>
    </select>
    <textarea id="note">PUBLIC-NOTE-VALUE</textarea>
  </form>
  <p>Public Footer</p>

  <div id="open-count">open=0</div>
  <div id="closed-count">closed=0</div>
  <open-slot-btn id="open-host"><span class="lbl">Open Slotted Click</span></open-slot-btn>
  <closed-slot-btn id="closed-host"><span class="lbl"><b>Closed Slotted Click</b></span></closed-slot-btn>
  <div style="position:relative; width:200px; height:40px; margin-top:8px;">
    <open-slot-btn id="blocked-host"><span>Blocked Slotted</span></open-slot-btn>
    <div id="blocker" style="position:absolute; inset:0; background:rgba(0,0,0,0.4);">Overlay</div>
  </div>

  <script>
    let oc = 0, cc = 0;
    class OpenBtn extends HTMLElement {
      connectedCallback() {
        const sr = this.attachShadow({ mode: "open" });
        sr.innerHTML = '<button style="padding:8px 16px"><slot></slot></button>';
        sr.querySelector("button").addEventListener("click", () => {
          oc += 1;
          document.getElementById("open-count").textContent = "open=" + oc;
        });
      }
    }
    class ClosedBtn extends HTMLElement {
      connectedCallback() {
        const sr = this.attachShadow({ mode: "closed" });
        sr.innerHTML = '<button style="padding:8px 16px"><slot></slot></button>';
        sr.querySelector("button").addEventListener("click", () => {
          cc += 1;
          document.getElementById("closed-count").textContent = "closed=" + cc;
        });
      }
    }
    customElements.define("open-slot-btn", OpenBtn);
    customElements.define("closed-slot-btn", ClosedBtn);
  </script>
</body></html>"""

    srv, th, port = _start_http_server(lambda req: _send_html(req, html))
    origin = f"http://127.0.0.1:{port}"
    adapter.reset_runtime_for_testing()
    runtime_mod.registry.configure(
        config=BrowserConfig(headless=True, allowed_origins=frozenset({origin}), session_idle_seconds=0.0)
    )
    ctx = _ctx(tmp_path, "read-and-shadow")
    try:
        view = await adapter.browser_goto(ctx, url=f"{origin}/")

        # Finding #3: browser_read(text) on whole page and directly on sensitive controls must redact secrets.
        full_text = await adapter.browser_read(ctx, mode="text")
        assert "Public Header" in full_text and "Public Footer" in full_text and "PUBLIC-NOTE-VALUE" in full_text
        assert "SECRET-OTP-TEXTAREA" not in full_text
        assert "09-SECRET-MONTH" not in full_text and "10-SECRET-MONTH" not in full_text
        assert "[REDACTED]" in full_text

        otp_text = await adapter.browser_read(ctx, mode="text", selector="#otp")
        assert "SECRET-OTP-TEXTAREA" not in otp_text and "[REDACTED]" in otp_text

        sel_text = await adapter.browser_read(ctx, mode="text", selector="#cc-month")
        assert "09-SECRET-MONTH" not in sel_text and "[REDACTED]" in sel_text

        # Finding #4: Clicking open & closed slotted Shadow DOM buttons by [VIEW] ref must succeed (not occluded).
        open_match = re.search(r"\[(e\d+)\]\s+button\s+\"Open Slotted Click\"", view)
        closed_match = re.search(r"\[(e\d+)\]\s+button\s+\"Closed Slotted Click\"", view)
        blocked_match = re.search(r"\[(e\d+)\]\s+button\s+\"Blocked Slotted\"", view)
        assert open_match and closed_match and blocked_match, f"Missing expected shadow button refs in:\n{view}"

        act_out = await adapter.browser_act(
            ctx,
            [{"op": "click", "ref": open_match.group(1)}, {"op": "click", "ref": closed_match.group(1)}],
        )
        assert "occluded" not in act_out
        after_text = await adapter.browser_read(ctx, mode="text")
        assert "open=1" in after_text and "closed=1" in after_text

        # Genuine overlay covering a slotted button must still be reported as occluded.
        blocked_out = await adapter.browser_act(ctx, [{"op": "click", "ref": blocked_match.group(1)}])
        assert "[occluded]" in blocked_out
    finally:
        adapter.reset_runtime_for_testing()
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2.0)


def test_followup2_ax_subtree_redaction_policy_unbounded_depth_and_status() -> None:
    """Unified _classify_ax_subtrees protects options at >20 depth, nested sensitive controls, and status summaries."""
    by_id: dict[str, dict[str, Any]] = {
        "root": {
            "nodeId": "root",
            "role": {"value": "RootWebArea"},
            "childIds": ["st", "pub_lb", "sens_sel", "orphan_opt"],
        },
        "st": {"nodeId": "st", "role": {"value": "status"}, "childIds": ["txt1", "ta"]},
        "txt1": {"nodeId": "txt1", "role": {"value": "StaticText"}, "name": {"value": "Verification sent"}},
        "ta": {"nodeId": "ta", "role": {"value": "textbox"}, "backendDOMNodeId": 42, "childIds": ["ta_txt"]},
        "ta_txt": {"nodeId": "ta_txt", "role": {"value": "StaticText"}, "name": {"value": "SECRET-OTP-888"}},
        # Public listbox containing a public option AND a nested sensitive select.
        "pub_lb": {
            "nodeId": "pub_lb",
            "role": {"value": "listbox"},
            "backendDOMNodeId": 100,
            "childIds": ["pub_w0", "nested_sens"],
        },
        "nested_sens": {
            "nodeId": "nested_sens",
            "role": {"value": "combobox"},
            "backendDOMNodeId": 200,
            "childIds": ["nested_opt"],
        },
        "nested_opt": {"nodeId": "nested_opt", "role": {"value": "option"}, "backendDOMNodeId": 201},
        # Sensitive select with an option nested 20 levels deep (exceeding old 16-hop limit).
        "sens_sel": {
            "nodeId": "sens_sel",
            "role": {"value": "combobox"},
            "backendDOMNodeId": 300,
            "childIds": ["sens_w0"],
        },
        # Orphan option with no owning select/listbox.
        "orphan_opt": {"nodeId": "orphan_opt", "role": {"value": "option"}, "backendDOMNodeId": 400},
    }
    for i in range(20):
        by_id[f"pub_w{i}"] = {
            "nodeId": f"pub_w{i}",
            "role": {"value": "generic"},
            "childIds": [f"pub_w{i + 1}" if i < 19 else "pub_deep_opt"],
        }
        by_id[f"sens_w{i}"] = {
            "nodeId": f"sens_w{i}",
            "role": {"value": "generic"},
            "childIds": [f"sens_w{i + 1}" if i < 19 else "sens_deep_opt"],
        }
    by_id["pub_deep_opt"] = {"nodeId": "pub_deep_opt", "role": {"value": "option"}, "backendDOMNodeId": 101}
    by_id["sens_deep_opt"] = {"nodeId": "sens_deep_opt", "role": {"value": "option"}, "backendDOMNodeId": 301}

    _, parent_of = _compute_regions(by_id)
    tags = {
        42: "textarea",
        100: "div",
        101: "div",
        200: "select",
        201: "option",
        300: "select",
        301: "option",
        400: "option",
    }
    policy = _classify_ax_subtrees(by_id, parent_of, snapshot_ok=True, tags=tags, password_ids={200, 300})

    assert "pub_deep_opt" in policy.public_option_ids
    assert "sens_deep_opt" not in policy.public_option_ids
    assert "nested_opt" not in policy.public_option_ids
    assert "orphan_opt" not in policy.public_option_ids
    assert "sens_deep_opt" in policy.redacted_subtrees and "nested_opt" in policy.redacted_subtrees

    summary = _status_text(by_id, by_id["st"], skip_ids=policy.control_subtrees)
    assert "Verification sent" in summary and "SECRET-OTP-888" not in summary

    # Fail-closed when DOMSnapshot fails: zero public options and all editable controls redacted/omitted.
    fail_policy = _classify_ax_subtrees(by_id, parent_of, snapshot_ok=False, tags={}, password_ids=set())
    assert fail_policy.public_option_ids == frozenset()
    assert "ta" in fail_policy.unverified_roots and "ta" in fail_policy.redacted_subtrees


@pytest.mark.skipif(discover_chrome() is None, reason="No local Chrome/Chromium/Edge installed")
async def test_followup_real_chrome_hidden_text_optgroup_status_and_window_open_alert(tmp_path: Path) -> None:
    """Follow-up #1/#2/#3: Hidden text/JS/CSS stay hidden on password pages; optgroup & status textarea redact; window.open() alert returns fast."""
    main_html = """<!doctype html>
<html><body>
  <h1>Visible Heading</h1>
  <input id="pwd" type="password" value="SECRET-PWD-555">
  <div style="display:none">
    HIDDEN-DIV-TEXT
    <script>const hiddenJsMarker = "SECRET_JS_CODE";</script>
    <style>.hidden-css-marker { color: red; }</style>
  </div>
  <div style="visibility:hidden">VISIBILITY-HIDDEN-TEXT</div>
  <details><summary>Details Summary</summary>CLOSED-DETAILS-TEXT<input type="password" value="DETAIL-PWD"></details>
  <div hidden>HIDDEN-ATTR-TEXT</div>
  <div style="display:none">
    HIDDEN-SENSITIVE-WRAP
    <textarea autocomplete="one-time-code">HIDDEN-OTP-999</textarea>
  </div>
  <select id="cc-year" autocomplete="billing cc-exp-year">
    <optgroup id="cc-og" label="SECRET-OPTGROUP-LABEL">
      <option value="2029" selected>2029-SECRET-OPT</option>
    </optgroup>
  </select>
  <div role="status" style="display:block; padding:4px;">
    <span>Status Ready</span>
    <textarea autocomplete="section-otp one-time-code">STATUS-SECRET-TEXTAREA-777</textarea>
  </div>
  <button id="open-popup-btn" onclick="window.open('/popup-alert')">Open Popup Alert</button>
</body></html>"""

    def _route(req: http.server.BaseHTTPRequestHandler) -> None:
        if req.path == "/popup-alert":
            _send_html(
                req,
                "<!doctype html><html><head><title>WinOpenAlert</title></head>"
                "<body><script>alert('win-open-boom');</script><p>PopupDone</p></body></html>",
            )
        else:
            _send_html(req, main_html)

    srv, th, port = _start_http_server(_route)
    origin = f"http://127.0.0.1:{port}"
    adapter.reset_runtime_for_testing()
    runtime_mod.registry.configure(
        config=BrowserConfig(headless=True, allowed_origins=frozenset({origin}), session_idle_seconds=0.0)
    )
    ctx = _ctx(tmp_path, "followup-review")
    try:
        view = await adapter.browser_goto(ctx, url=f"{origin}/")

        # Follow-up #2 (AX status): status region preserves public text and excludes sensitive textarea text.
        assert "Status Ready" in view
        assert "STATUS-SECRET-TEXTAREA-777" not in view

        # Follow-up #1: browser_read(text) on page with password box must NOT leak hidden text, JS, CSS, or closed <details>.
        page_text = await adapter.browser_read(ctx, mode="text")
        assert "Visible Heading" in page_text and "Status Ready" in page_text and "Details Summary" in page_text
        for forbidden in (
            "HIDDEN-DIV-TEXT",
            "hiddenJsMarker",
            "SECRET_JS_CODE",
            "hidden-css-marker",
            "VISIBILITY-HIDDEN-TEXT",
            "CLOSED-DETAILS-TEXT",
            "DETAIL-PWD",
            "HIDDEN-ATTR-TEXT",
            "HIDDEN-SENSITIVE-WRAP",
            "HIDDEN-OTP-999",
            "SECRET-PWD-555",
            "SECRET-OPTGROUP-LABEL",
            "2029-SECRET-OPT",
            "STATUS-SECRET-TEXTAREA-777",
        ):
            assert forbidden not in page_text, f"Leaked {forbidden!r} into browser_read(text):\n{page_text}"

        # Follow-up #2 (optgroup): reading and querying sensitive <optgroup> directly must redact label and option text.
        og_read = await adapter.browser_read(ctx, mode="text", selector="#cc-og")
        assert "SECRET-OPTGROUP-LABEL" not in og_read and "2029-SECRET-OPT" not in og_read
        assert "[REDACTED]" in og_read

        og_query_default = await adapter.browser_query(ctx, selector="#cc-og", visible_only=False)
        assert "SECRET-OPTGROUP-LABEL" not in og_query_default and "2029-SECRET-OPT" not in og_query_default
        assert "[REDACTED]" in og_query_default

        og_query_exact = await adapter.browser_query(
            ctx, selector="#cc-og", fields={"txt": "@exact"}, visible_only=False
        )
        assert "SECRET-OPTGROUP-LABEL" not in og_query_exact and "2029-SECRET-OPT" not in og_query_exact
        assert "[REDACTED]" in og_query_exact

        # Follow-up #3: window.open() popup executing alert() immediately must NOT stall ~25s or report dialog=none.
        t0 = time.monotonic()
        click_out = await adapter.browser_act(ctx, [{"op": "click", "selector": "#open-popup-btn"}])
        elapsed = time.monotonic() - t0
        assert elapsed < 6.0, f"window.open() immediate alert stalled click for {elapsed:.2f}s"
        assert 'dialog=alert:"win-open-boom"' in click_out, f"Expected popup dialog in output:\n{click_out}"
        assert "dialog=none" not in click_out

        # Dismissing via browser_dialog unfreezes the shared renderer and restores normal [VIEW].
        dismissed = await adapter.browser_dialog(ctx, accept=True)
        assert "dialog=none" in dismissed and "Open Popup Alert" in dismissed
    finally:
        adapter.reset_runtime_for_testing()
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2.0)
