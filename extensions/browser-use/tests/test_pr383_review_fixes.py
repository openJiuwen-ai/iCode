# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Regression tests for PR #383 dual-review findings (OOPIF Fetch guard, tab init race, read redaction, slotted Shadow clicks, RefTable >2000 self-eviction)."""

from __future__ import annotations

import asyncio
import http.server
import json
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
from icode_browser_use.driver.chrome import ChromeDriver
from icode_browser_use.driver.observe import RefTable, capture_page_state
from icode_browser_use.driver.observe_ax import _classify_ax_subtrees, _compute_regions, _status_text
from icode_browser_use.driver.pipeline import execute_batch
from icode_browser_use.driver.tabs import TabState
from icode_browser_use.policy import BrowserConfig, Owner
from icode_browser_use.protocol import DialogInfo, NormalizedStep, PageState, TabInfo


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


async def test_round3_unit_external_dialog_close_clears_stale_state_and_batch_stops_on_global_dialog() -> None:
    """Round 3 #3 & #4 unit: external popup/dialog close never leaves stale dialog; batch stops on global dialog."""
    drv = ChromeDriver(Owner(("dlg-close", "session", ""), "session", 0.0), BrowserConfig())
    t1 = TabState(tab_id="t1", target_id="tgt-1", session_id="sid-1", url="https://a.test", title="Main")
    t2 = TabState(
        tab_id="t2",
        target_id="tgt-2",
        session_id="sid-2",
        url="https://a.test/popup",
        title="Popup",
        dialog=DialogInfo("alert", "popup-boom"),
    )
    t2.dialog_event.set()
    drv._tabs = {"t1": t1, "t2": t2}
    drv._session_to_tab = {"sid-1": t1, "sid-2": t2}
    drv._tab_order = ["t1", "t2"]
    drv._active_tab_id = "t1"
    drv._any_dialog_event.set()
    drv._last_state = PageState(url=t1.url, title=t1.title, tabs=drv._tab_infos(), dialog=t2.dialog)

    class _FakeLaunchChild:
        alive = True
        pid = 1234

    class _FakeLaunch:
        child = _FakeLaunchChild()

    class _FakeCdp:
        closed = False

    drv._launch = _FakeLaunch()  # type: ignore[assignment]
    drv._cdp = _FakeCdp()  # type: ignore[assignment]

    # External popup detach clears stale dialog from both _last_state and peek_state().
    assert drv.peek_state() is not None and drv.peek_state().dialog == DialogInfo("alert", "popup-boom")  # type: ignore[union-attr]
    await drv._on_target_detached({"sessionId": "sid-2"}, None)
    assert not drv.has_open_dialog()
    assert not drv._any_dialog_event.is_set()
    assert drv._last_state is not None and drv._last_state.dialog is None
    peeked = drv.peek_state()
    assert peeked is not None and peeked.dialog is None

    # External Page.javascriptDialogClosed on active tab also clears stale dialog immediately.
    t1.dialog = DialogInfo("confirm", "external-confirm")
    t1.dialog_event.set()
    drv._any_dialog_event.set()
    drv._last_state = PageState(url=t1.url, title=t1.title, tabs=drv._tab_infos(), dialog=t1.dialog)
    await drv._on_dialog_closed({}, "sid-1")
    assert drv._last_state is not None and drv._last_state.dialog is None
    peeked2 = drv.peek_state()
    assert peeked2 is not None and peeked2.dialog is None

    # Batch stops with stop_reason='dialog_opened' when global dialog opens on another tab (tab.dialog stays None).
    class _CrossTabDialogHost:
        is_open = True

        def __init__(self) -> None:
            self.global_dialog: DialogInfo | None = None
            self.step_calls: list[str] = []

        def require_cdp(self) -> Any:
            return None

        async def send_dialog_interruptible(
            self, tab: Any, method: str, params: dict[str, Any] | None = None, *, timeout: float = 5.0
        ) -> dict[str, Any] | None:
            if method == "Input.dispatchMouseEvent" and (params or {}).get("type") == "mouseReleased":
                self.global_dialog = DialogInfo("alert", "other-tab-alert")
                return None
            return {}

        async def ensure_active_focus(self, tab: Any) -> None:
            return None

        async def refresh_tab_meta(self, tab: Any) -> None:
            return None

        async def capture_state(self, tab: Any) -> PageState:
            return PageState(url=tab.url)

        def dialog_state(self, tab: Any) -> PageState:
            return PageState(url=tab.url, dialog=self.global_dialog)

        def has_open_dialog(self) -> bool:
            return self.global_dialog is not None

        async def call_runtime(self, tab: Any, fn: str, *args: Any, timeout: float = 10.0) -> Any:
            self.step_calls.append(f"{fn}:{args}")
            if fn in {"bindSelector", "reinspectBound"}:
                return {
                    "found": True,
                    "visible": True,
                    "disabled": False,
                    "occluded": False,
                    "x": 10,
                    "y": 10,
                    "token": "tok",
                }
            return True

        async def call_on_ref(self, tab: Any, ref: str, fn: str, *args: Any) -> Any:
            self.step_calls.append(f"{ref}:{fn}")
            return {"found": True, "visible": True, "disabled": False, "occluded": False, "x": 10, "y": 10}

        async def sleep_interruptible(self, seconds: float) -> None:
            return None

        def begin_popup_tracking(self) -> None:
            return None

        def popup_opened(self) -> bool:
            return False

        async def wait_pending_attaches(self, *, timeout: float = 2.0) -> None:
            return None

        def end_popup_tracking(self) -> None:
            return None

    host = _CrossTabDialogHost()
    out = await execute_batch(
        host,
        t1,
        [NormalizedStep("click", selector="#btn1"), NormalizedStep("click", selector="#btn2")],
    )
    assert out.stop_reason == "dialog_opened"
    assert len(out.steps) == 1 and out.total_steps == 2
    assert out.state.dialog == DialogInfo("alert", "other-tab-alert")
    assert not any("#btn2" in c for c in host.step_calls)


@pytest.mark.skipif(discover_chrome() is None, reason="No local Chrome/Chromium/Edge installed")
async def test_round3_real_chrome_display_contents_focus_external_close_and_batch_popup_dialog(tmp_path: Path) -> None:
    """Round 3 #1-#4 real Chrome: display:contents text, post-dialog focus, external popup close, and batch global dialog."""
    main_html = """<!doctype html>
<html><body>
  <input id="pwd" type="password" value="PWD-ROUND3-SECRET">
  <div id="contents-wrap" style="display: contents">
    <p>CONTENTS-VISIBLE-TEXT</p>
    <span style="display:none">CONTENTS-HIDDEN-TEXT</span>
    <style>.contents-css-marker { display: block; }</style>
  </div>
  <div style="display:none">
    <div id="hidden-contents" style="display: contents"><p>NESTED-HIDDEN-CONTENTS</p></div>
  </div>
  <details>
    <summary>DetailsHeader</summary>
    <div id="details-contents" style="display: contents">CLOSED-DETAILS-CONTENTS</div>
  </details>
  <button id="open-popup-alert" onclick="window.__pop = window.open('/popup-stay')">Open Popup</button>
  <button id="main-counter" onclick="window.__cnt = (window.__cnt || 0) + 1; this.textContent = 'MainCount ' + window.__cnt;">MainCount 0</button>
  <button id="trigger-existing-popup" onclick="window.__pop && window.__pop.triggerPopupAlert()">Trigger Existing Popup Alert</button>
  <button id="second-step-btn" onclick="this.textContent = 'SECOND-RAN'">SecondStepIdle</button>
</body></html>"""

    popup_html = """<!doctype html>
<html><head><title>StayPopup</title></head><body>
  <p>Popup Alive</p>
  <script>
    window.triggerPopupAlert = function() { alert('existing-popup-alert'); };
    alert('initial-popup-alert');
  </script>
</body></html>"""

    def _route(req: http.server.BaseHTTPRequestHandler) -> None:
        _send_html(req, popup_html if req.path == "/popup-stay" else main_html)

    srv, th, port = _start_http_server(_route)
    origin = f"http://127.0.0.1:{port}"
    adapter.reset_runtime_for_testing()
    runtime_mod.registry.configure(
        config=BrowserConfig(headless=True, allowed_origins=frozenset({origin}), session_idle_seconds=0.0)
    )
    ctx = _ctx(tmp_path, "round3-review")
    try:
        await adapter.browser_goto(ctx, url=f"{origin}/")

        # #1: display: contents container reads visible text without leaking hidden children/CSS,
        # and whole-page read on a password page preserves display: contents text.
        wrap_text = await adapter.browser_read(ctx, mode="text", selector="#contents-wrap")
        assert "CONTENTS-VISIBLE-TEXT" in wrap_text
        assert "CONTENTS-HIDDEN-TEXT" not in wrap_text
        assert "contents-css-marker" not in wrap_text

        full_text = await adapter.browser_read(ctx, mode="text")
        assert "CONTENTS-VISIBLE-TEXT" in full_text and "DetailsHeader" in full_text
        for hidden_marker in (
            "CONTENTS-HIDDEN-TEXT",
            "contents-css-marker",
            "NESTED-HIDDEN-CONTENTS",
            "CLOSED-DETAILS-CONTENTS",
            "PWD-ROUND3-SECRET",
        ):
            assert hidden_marker not in full_text, f"Leaked {hidden_marker!r} into full page read:\n{full_text}"

        hidden_wrap_text = await adapter.browser_read(ctx, mode="text", selector="#hidden-contents")
        assert "NESTED-HIDDEN-CONTENTS" not in hidden_wrap_text
        details_wrap_text = await adapter.browser_read(ctx, mode="text", selector="#details-contents")
        assert "CLOSED-DETAILS-CONTENTS" not in details_wrap_text

        # #2: Open popup with alert, dismiss via browser_dialog (returns t1*), then click on t1 immediately without switching.
        pop_out = await adapter.browser_act(ctx, [{"op": "click", "selector": "#open-popup-alert"}])
        assert 'dialog=alert:"initial-popup-alert"' in pop_out
        after_dismiss = await adapter.browser_dialog(ctx, accept=True)
        assert "t1*" in after_dismiss and "dialog=none" in after_dismiss

        t0 = time.monotonic()
        click_main = await adapter.browser_act(ctx, [{"op": "click", "selector": "#main-counter"}])
        elapsed_focus = time.monotonic() - t0
        assert elapsed_focus < 3.0, f"Post-dialog click on t1* stalled {elapsed_focus:.2f}s (focus mismatch)"
        assert "MainCount 1" in click_main, f"Expected MainCount 1 after clicking t1*:\n{click_main}"

        # #4: Multi-step batch where step 1 triggers alert() on the ALREADY-OPEN popup t2 stops immediately with dialog_opened.
        t1_ts = time.monotonic()
        batch_out = await adapter.browser_act(
            ctx,
            [
                {"op": "click", "selector": "#trigger-existing-popup"},
                {"op": "click", "selector": "#second-step-btn"},
            ],
        )
        elapsed_batch = time.monotonic() - t1_ts
        assert elapsed_batch < 3.0, f"Batch stalled {elapsed_batch:.2f}s on existing-popup alert"
        assert "[stopped:dialog_opened]" in batch_out and "step_failed" not in batch_out, batch_out
        assert 'dialog=alert:"existing-popup-alert"' in batch_out, batch_out

        dismissed_batch = await adapter.browser_dialog(ctx, accept=True)
        assert "SecondStepIdle" in dismissed_batch and "SECOND-RAN" not in dismissed_batch

        # #3: Trigger dialog on popup t2 again, then close t2 externally (outside browser_dialog); normal tools must not deadlock.
        reopen = await adapter.browser_act(ctx, [{"op": "click", "selector": "#trigger-existing-popup"}])
        assert 'dialog=alert:"existing-popup-alert"' in reopen

        slot = next(iter(runtime_mod.registry._slots.values()))
        assert slot.current is not None
        drv = slot.current.driver
        assert isinstance(drv, ChromeDriver)
        popup_tab = drv._open_dialog_tab()
        assert popup_tab is not None and popup_tab.tab_id != "t1"
        await drv.require_cdp().send("Target.closeTarget", {"targetId": popup_tab.target_id}, timeout=5.0)
        for _ in range(30):
            if not drv.has_open_dialog():
                break
            await asyncio.sleep(0.05)
        assert not drv.has_open_dialog()

        # Normal tool must succeed immediately instead of deadlocking on stale dialog state.
        after_ext_close = await adapter.browser_act(ctx, [{"op": "click", "selector": "#main-counter"}])
        assert "MainCount 2" in after_ext_close and "dialog=none" in after_ext_close
    finally:
        adapter.reset_runtime_for_testing()
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2.0)


async def test_round4_unit_batch_syncs_focus_every_step_and_stops_on_focus_dialog() -> None:
    """Round 4 #1 unit: execute_batch syncs physical focus before every step + click press-release, and stops cleanly if a dialog opens during focus sync."""
    t1 = TabState(tab_id="t1", target_id="tgt-1", session_id="sid-1", url="https://a.test", title="Main")

    class _FocusTrackingHost:
        is_open = True

        def __init__(self, *, open_dialog_on_focus_call: int = 0) -> None:
            self.events: list[str] = []
            self.focus_calls = 0
            self.open_dialog_on_focus_call = open_dialog_on_focus_call
            self.global_dialog: DialogInfo | None = None

        def require_cdp(self) -> Any:
            return None

        async def ensure_active_focus(self, tab: Any) -> None:
            self.focus_calls += 1
            self.events.append(f"focus:{self.focus_calls}")
            if self.open_dialog_on_focus_call and self.focus_calls == self.open_dialog_on_focus_call:
                self.global_dialog = DialogInfo("alert", "dialog-during-focus")

        async def send_dialog_interruptible(
            self, tab: Any, method: str, params: dict[str, Any] | None = None, *, timeout: float = 5.0
        ) -> dict[str, Any] | None:
            self.events.append(f"{method}:{(params or {}).get('type', '')}")
            return {}

        async def refresh_tab_meta(self, tab: Any) -> None:
            return None

        async def capture_state(self, tab: Any) -> PageState:
            return PageState(url=tab.url)

        def dialog_state(self, tab: Any) -> PageState:
            return PageState(url=tab.url, dialog=self.global_dialog)

        def has_open_dialog(self) -> bool:
            return self.global_dialog is not None

        async def call_runtime(self, tab: Any, fn: str, *args: Any, timeout: float = 10.0) -> Any:
            if fn in {"bindSelector", "reinspectBound"}:
                return {
                    "found": True,
                    "visible": True,
                    "disabled": False,
                    "occluded": False,
                    "x": 10,
                    "y": 10,
                    "token": "tok",
                }
            return True

        async def call_on_ref(self, tab: Any, ref: str, fn: str, *args: Any) -> Any:
            return {"found": True, "visible": True, "disabled": False, "occluded": False, "x": 10, "y": 10}

        async def sleep_interruptible(self, seconds: float) -> None:
            return None

        def begin_popup_tracking(self) -> None:
            return None

        def popup_opened(self) -> bool:
            return False

        async def wait_pending_attaches(self, *, timeout: float = 2.0) -> None:
            return None

        def end_popup_tracking(self) -> None:
            return None

    # Two-step batch (click, click): each click syncs focus before step start AND before press/release.
    host = _FocusTrackingHost()
    out = await execute_batch(
        host,
        t1,
        [NormalizedStep("click", selector="#reuse"), NormalizedStep("click", selector="#counter")],
    )
    assert out.stop_reason == "" and len(out.steps) == 2
    assert host.focus_calls == 4
    assert host.events == [
        "focus:1",
        "Input.dispatchMouseEvent:mouseMoved",
        "focus:2",
        "Input.dispatchMouseEvent:mousePressed",
        "Input.dispatchMouseEvent:mouseReleased",
        "focus:3",
        "Input.dispatchMouseEvent:mouseMoved",
        "focus:4",
        "Input.dispatchMouseEvent:mousePressed",
        "Input.dispatchMouseEvent:mouseReleased",
    ]

    # Dialog opening during step 2's focus sync must stop cleanly with dialog_opened (never mark step 2 ok).
    host_dlg = _FocusTrackingHost(open_dialog_on_focus_call=3)
    out_dlg = await execute_batch(
        host_dlg,
        t1,
        [NormalizedStep("click", selector="#step1"), NormalizedStep("click", selector="#step2")],
    )
    assert out_dlg.stop_reason == "dialog_opened"
    assert len(out_dlg.steps) == 1 and out_dlg.total_steps == 2
    assert out_dlg.state.dialog == DialogInfo("alert", "dialog-during-focus")


@pytest.mark.skipif(discover_chrome() is None, reason="No local Chrome/Chromium/Edge installed")
async def test_round4_real_chrome_named_popup_reuse_grid_display_contents_query_and_hidden_shadow_slot(
    tmp_path: Path,
) -> None:
    """Round 4 #1-#3 real Chrome: named popup reuse & intra-batch focus transfer, display:contents grid query, and hidden Shadow slot direct text."""
    main_html = """<!doctype html>
<html><head><style>
  .grid { display: grid; grid-template-columns: 120px 80px; }
  .grid-row { display: contents; }
</style></head><body>
  <!-- #1: Named popup reuse (window.open, <a target=name>, popup.focus(), onmousemove focus steal) -->
  <button id="open-named" onclick="window.__namedPop = window.open('/named-pop?v=1', 'namedWin')">Open Named</button>
  <button id="reuse-open" onclick="window.__namedPop = window.open('/named-pop?v=2', 'namedWin')">Reuse Open</button>
  <a id="reuse-link" href="/named-pop?v=3" target="namedWin">Reuse Link</a>
  <button id="focus-pop" onclick="window.__namedPop && window.__namedPop.focus()">Focus Pop</button>
  <button id="hover-steal"
    onmousemove="if (!window.__stole) { window.__stole = true; window.__namedPop && window.__namedPop.focus(); }"
    onclick="window.__cnt = (window.__cnt || 0) + 1; document.getElementById('main-counter').textContent = 'MainCount ' + window.__cnt;">Hover Steal Click</button>
  <button id="main-counter"
    onclick="window.__cnt = (window.__cnt || 0) + 1; this.textContent = 'MainCount ' + window.__cnt;">MainCount 0</button>

  <!-- #2: CSS Grid with display: contents rows (visible + genuinely hidden variants) -->
  <div id="records-grid" class="grid">
    <div class="grid-row" data-id="r1"><div class="name">Alice</div><div class="score">100</div></div>
    <div class="grid-row" data-id="r2"><div class="name">Bob</div><div class="score">200</div><span style="display:none">SECRET_CELL</span></div>
    <div class="grid-row" data-id="r3">DirectTextRow</div>
    <div class="grid-row" data-id="h1" style="display:none"><div class="name">HiddenDirect</div><div class="score">0</div></div>
    <div style="display:none"><div class="grid-row" data-id="h2"><div class="name">HiddenAncestor</div><div class="score">0</div></div></div>
    <div class="grid-row" data-id="h3"><div class="name" style="display:none">AllChildrenHidden</div></div>
    <div style="visibility:hidden"><div class="grid-row" data-id="h4"><div class="name">VisHiddenRow</div></div></div>
    <div style="opacity:0"><div class="grid-row" data-id="h5"><div class="name">OpacityZeroRow</div></div></div>
    <div style="content-visibility:hidden; width:100px; height:40px;"><div class="grid-row" data-id="h6"><div class="name">CvHiddenRow</div></div></div>
    <details><summary>GridDetails</summary><div class="grid-row" data-id="h7"><div class="name">ClosedDetailsRow</div></div></details>
  </div>

  <!-- #3: Shadow DOM slot projection (open hidden, nested hidden, closed hidden, unslotted, visible) -->
  <input id="pwd" type="password" value="ROUND4-PWD-SECRET">
  <div id="open-hid-host"><div id="open-hid-dc" class="slot-dc" style="display:contents">OPEN-HIDDEN-SLOT-DIRECT-TEXT<p>OPEN-HIDDEN-SLOT-P</p></div></div>
  <div id="nested-hid-host"><div id="nested-hid-dc" class="slot-dc" style="display:contents">NESTED-HIDDEN-SLOT-DIRECT-TEXT</div></div>
  <div id="closed-hid-host"><div id="closed-hid-dc" class="slot-dc" style="display:contents">CLOSED-HIDDEN-SLOT-DIRECT-TEXT<p>CLOSED-HIDDEN-SLOT-P</p></div></div>
  <div id="unslotted-host"><div id="unslotted-dc" class="slot-dc" style="display:contents">UNSLOTTED-DIRECT-TEXT</div></div>
  <div id="open-vis-host"><div id="open-vis-dc" class="slot-dc" style="display:contents">OPEN-VISIBLE-SLOT-DIRECT-TEXT<span style="display:none">OPEN-VIS-HIDDEN-SPAN</span></div></div>

  <script>
    document.getElementById("open-hid-host").attachShadow({ mode: "open" }).innerHTML =
      '<div style="display:none"><slot></slot></div>';
    const nestedOuter = document.getElementById("nested-hid-host").attachShadow({ mode: "open" });
    nestedOuter.innerHTML = '<div id="inner-slot-host"><slot></slot></div>';
    nestedOuter.getElementById("inner-slot-host").attachShadow({ mode: "open" }).innerHTML =
      '<div style="display:none"><slot></slot></div>';
    document.getElementById("closed-hid-host").attachShadow({ mode: "closed" }).innerHTML =
      '<div style="display:none"><slot></slot></div>';
    document.getElementById("unslotted-host").attachShadow({ mode: "open" }).innerHTML =
      '<div>ShadowWithoutSlot</div>';
    document.getElementById("open-vis-host").attachShadow({ mode: "open" }).innerHTML =
      '<div><slot></slot></div>';
  </script>
</body></html>"""

    popup_html = "<!doctype html><html><head><title>NamedWin</title></head><body><h1>Named Popup</h1></body></html>"

    def _route(req: http.server.BaseHTTPRequestHandler) -> None:
        _send_html(req, popup_html if req.path.startswith("/named-pop") else main_html)

    srv, th, port = _start_http_server(_route)
    origin = f"http://127.0.0.1:{port}"
    adapter.reset_runtime_for_testing()
    runtime_mod.registry.configure(
        config=BrowserConfig(headless=True, allowed_origins=frozenset({origin}), session_idle_seconds=0.0)
    )
    ctx = _ctx(tmp_path, "round4-review")
    try:
        await adapter.browser_goto(ctx, url=f"{origin}/")

        # --- #1: Named popup open -> reuse via window.open / <a target=name> / focus() / intra-batch & hover steal ---
        open_out = await adapter.browser_act(ctx, [{"op": "click", "selector": "#open-named"}])
        assert "[stopped:popup_opened]" in open_out

        # Return to main interaction without switching tabs.
        c1 = await adapter.browser_act(ctx, [{"op": "click", "selector": "#main-counter"}])
        assert "MainCount 1" in c1

        # Cross-call reuse via window.open(url, name): next call clicking main must NOT time out 5s.
        await adapter.browser_act(ctx, [{"op": "click", "selector": "#reuse-open"}])
        t0 = time.monotonic()
        c2 = await adapter.browser_act(ctx, [{"op": "click", "selector": "#main-counter"}])
        assert time.monotonic() - t0 < 3.0, "Click after window.open(url, name) reuse stalled"
        assert "MainCount 2" in c2 and "step_failed" not in c2

        # Cross-call reuse via <a target="name">: next call clicking main must NOT time out 5s.
        await adapter.browser_act(ctx, [{"op": "click", "selector": "#reuse-link"}])
        t1 = time.monotonic()
        c3 = await adapter.browser_act(ctx, [{"op": "click", "selector": "#main-counter"}])
        assert time.monotonic() - t1 < 3.0, "Click after <a target=name> reuse stalled"
        assert "MainCount 3" in c3 and "step_failed" not in c3

        # Intra-batch focus transfers: window.open reuse + click, <a target=name> + click, popup.focus() + click.
        t2 = time.monotonic()
        batch_open = await adapter.browser_act(
            ctx,
            [{"op": "click", "selector": "#reuse-open"}, {"op": "click", "selector": "#main-counter"}],
        )
        assert time.monotonic() - t2 < 3.0 and "MainCount 4" in batch_open and "step_failed" not in batch_open

        t3 = time.monotonic()
        batch_link = await adapter.browser_act(
            ctx,
            [{"op": "click", "selector": "#reuse-link"}, {"op": "click", "selector": "#main-counter"}],
        )
        assert time.monotonic() - t3 < 3.0 and "MainCount 5" in batch_link and "step_failed" not in batch_link

        t4 = time.monotonic()
        batch_focus = await adapter.browser_act(
            ctx,
            [{"op": "click", "selector": "#focus-pop"}, {"op": "click", "selector": "#main-counter"}],
        )
        assert time.monotonic() - t4 < 3.0 and "MainCount 6" in batch_focus and "step_failed" not in batch_focus

        # Hover handler stealing focus between mouseMoved and mousePressed must still land the click cleanly.
        t5 = time.monotonic()
        hover_steal = await adapter.browser_act(ctx, [{"op": "click", "selector": "#hover-steal"}])
        assert time.monotonic() - t5 < 3.0 and "MainCount 7" in hover_steal and "step_failed" not in hover_steal

        # --- #2: browser_query default (visible_only=True) includes visible display:contents rows and excludes hidden ones ---
        q_vis = json.loads(
            await adapter.browser_query(
                ctx,
                selector=".grid-row",
                fields={"id": "@data-id", "name": ".name", "score": ".score"},
            )
        )
        assert q_vis["total_matched"] == 3, q_vis
        assert [row["id"] for row in q_vis["items"]] == ["r1", "r2", "r3"]
        assert q_vis["items"][0]["name"] == "Alice" and q_vis["items"][0]["score"] == "100"
        assert q_vis["items"][1]["name"] == "Bob" and q_vis["items"][1]["score"] == "200"

        # Default text mode (no fields) on visible display:contents rows excludes hidden cells inside row.
        q_vis_text = json.loads(await adapter.browser_query(ctx, selector=".grid-row"))
        assert q_vis_text["total_matched"] == 3, q_vis_text
        assert "Alice" in q_vis_text["items"][0]["text"]
        assert "Bob" in q_vis_text["items"][1]["text"] and "SECRET_CELL" not in q_vis_text["items"][1]["text"]
        assert q_vis_text["items"][2]["text"] == "DirectTextRow"

        # Disabling visible_only still surfaces all 10 rows (3 visible + 7 hidden).
        q_all = json.loads(
            await adapter.browser_query(ctx, selector=".grid-row", fields={"id": "@data-id"}, visible_only=False)
        )
        assert q_all["total_matched"] == 10, q_all

        # --- #3: Hidden Shadow slot direct text is never leaked by browser_read or browser_query ---
        for hid_sel, forbidden in (
            ("#open-hid-dc", "OPEN-HIDDEN-SLOT-DIRECT-TEXT"),
            ("#nested-hid-dc", "NESTED-HIDDEN-SLOT-DIRECT-TEXT"),
            ("#closed-hid-dc", "CLOSED-HIDDEN-SLOT-DIRECT-TEXT"),
            ("#unslotted-dc", "UNSLOTTED-DIRECT-TEXT"),
        ):
            scoped = await adapter.browser_read(ctx, mode="text", selector=hid_sel)
            assert forbidden not in scoped, f"Leaked {forbidden!r} on direct read of {hid_sel}:\n{scoped}"

        full_read = await adapter.browser_read(ctx, mode="text")
        assert "OPEN-VISIBLE-SLOT-DIRECT-TEXT" in full_read
        for forbidden in (
            "OPEN-HIDDEN-SLOT-DIRECT-TEXT",
            "OPEN-HIDDEN-SLOT-P",
            "NESTED-HIDDEN-SLOT-DIRECT-TEXT",
            "CLOSED-HIDDEN-SLOT-DIRECT-TEXT",
            "CLOSED-HIDDEN-SLOT-P",
            "UNSLOTTED-DIRECT-TEXT",
            "OPEN-VIS-HIDDEN-SPAN",
            "ROUND4-PWD-SECRET",
        ):
            assert forbidden not in full_read, f"Leaked {forbidden!r} into full browser_read:\n{full_read}"

        vis_slot_read = await adapter.browser_read(ctx, mode="text", selector="#open-vis-dc")
        assert "OPEN-VISIBLE-SLOT-DIRECT-TEXT" in vis_slot_read
        assert "OPEN-VIS-HIDDEN-SPAN" not in vis_slot_read

        q_slots = json.loads(await adapter.browser_query(ctx, selector=".slot-dc", fields={"id": "@id"}))
        assert [row["id"] for row in q_slots["items"]] == ["open-vis-dc"], q_slots
    finally:
        adapter.reset_runtime_for_testing()
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2.0)
