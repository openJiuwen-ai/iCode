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

        # 3. Page-triggered target="_blank" popup with immediate alert() captures dialog via pipelined attach.
        await adapter.browser_tabs(ctx, action="switch", tab_id="t1")
        await adapter.browser_act(ctx, [{"op": "click", "selector": "#pop"}])
        t1 = time.monotonic()
        popup_out = await adapter.browser_tabs(ctx, action="switch", tab_id="t4")
        assert time.monotonic() - t1 < 6.0
        assert 'dialog=alert:"instant-dialog"' in popup_out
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
