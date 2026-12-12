# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Regression tests pinning GLM-5.4 & Codex review findings (unit + real Chrome)."""

from __future__ import annotations

import asyncio
import http.server
import io
import socketserver
import threading
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

import pytest
from PIL import Image

from icode_browser_use.cdp import discover_chrome
from icode_browser_use.driver import ChromeDriver
from icode_browser_use.driver.observe import query_dom_outcome, read_text_outcome
from icode_browser_use.driver.pipeline import execute_batch, url_route_key
from icode_browser_use.policy import BrowserConfig, Owner
from icode_browser_use.protocol import (
    BrowserError,
    DialogInfo,
    NormalizedStep,
    PageState,
    QueryRequest,
    ReadRequest,
)
from icode_browser_use.runtime import BrowserRegistry

_HAS_CHROME = discover_chrome() is not None


@contextmanager
def _local_pages(pages: dict[str, str]) -> Generator[str]:
    class _Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            body = pages.get(path, "<h1>Not Found</h1>").encode("utf-8")
            self.send_response(200 if path in pages else 404)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    srv = _Server(("127.0.0.1", 0), _Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=2)


# --- 1. P1: CancelledError leak vs true outer cancellation -----------------------------------------------


class _CancellingStartDriver:
    """Driver whose ``close()`` cancels its in-flight ``start()`` task, mirroring ChromeDriver."""

    def __init__(self) -> None:
        self._open = False
        self._start_task: asyncio.Task[Any] | None = None
        self.started_entered = asyncio.Event()

    @property
    def is_open(self) -> bool:
        return self._open

    def peek_state(self) -> PageState | None:
        return None

    async def start(self, *, on_disconnect: Any = None) -> None:
        self._start_task = asyncio.current_task()
        self.started_entered.set()
        await asyncio.Event().wait()

    async def close(self) -> None:
        self._open = False
        if self._start_task is not None and not self._start_task.done():
            self._start_task.cancel()

    def terminate_sync(self) -> None:
        self._open = False


async def test_concurrent_close_cancelling_start_raises_browser_error_not_cancelled() -> None:
    for timeout_val in (10.0, 0.0):  # bounded AND unbounded (_limit is None)
        drv = _CancellingStartDriver()
        owner = Owner((f"cancel-{timeout_val}", "session", ""), "session", 0.0)
        cfg = BrowserConfig(start_timeout=timeout_val, op_timeout=timeout_val, session_idle_seconds=0.0)
        reg = BrowserRegistry(factory=lambda _o, _c, d=drv: d, config=cfg)

        run_task = asyncio.create_task(reg.run(owner, lambda _d: asyncio.sleep(0), lazy_start=True))
        await drv.started_entered.wait()
        closed = await reg.close(owner.key)
        assert closed is True
        with pytest.raises(BrowserError) as exc_info:
            await run_task
        assert exc_info.value.code == "unavailable"


async def test_true_external_cancellation_still_propagates_cancelled_error() -> None:
    drv = _CancellingStartDriver()
    owner = Owner(("ext-cancel", "session", ""), "session", 0.0)
    reg = BrowserRegistry(factory=lambda _o, _c: drv, config=BrowserConfig(session_idle_seconds=0.0))

    run_task = asyncio.create_task(reg.run(owner, lambda _d: asyncio.sleep(0), lazy_start=True))
    await drv.started_entered.wait()
    run_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await run_task
    await asyncio.sleep(0.02)
    assert drv._start_task is not None and drv._start_task.cancelled()


# --- 2 & 3. Recording-host unit tests: navigation stop gate + unified ref dispatch ------------------------


@dataclass
class _FakeTab:
    session_id: str = "sid-1"
    url: str = "https://example.com/app#/one"
    doc_epoch: int = 1
    dialog: DialogInfo | None = None


class _RecordingHost:
    def __init__(self, tab: _FakeTab) -> None:
        self.tab = tab
        self.calls: list[tuple[str, str, tuple[Any, ...]]] = []
        self.on_click: Any = None
        self.wait_ref_exc: BrowserError | None = None

    @property
    def is_open(self) -> bool:
        return True

    def require_cdp(self) -> Any:
        return None

    async def send_dialog_interruptible(
        self, tab: Any, method: str, params: dict[str, Any] | None = None, *, timeout: float = 5.0
    ) -> dict[str, Any] | None:
        if method == "Input.dispatchMouseEvent" and (params or {}).get("type") == "mouseReleased" and self.on_click:
            self.on_click(tab)
        return {}

    async def ensure_active_focus(self, tab: Any) -> None:
        return None

    async def refresh_tab_meta(self, tab: Any) -> None:
        return None

    async def capture_state(self, tab: Any) -> PageState:
        return PageState(url=tab.url)

    def dialog_state(self, tab: Any) -> PageState:
        return PageState(url=tab.url, dialog=tab.dialog)

    def has_open_dialog(self) -> bool:
        return self.tab.dialog is not None

    async def call_runtime(self, tab: Any, fn: str, *args: Any, timeout: float = 10.0) -> Any:
        self.calls.append(("runtime", fn, args))
        if fn in {"bindSelector", "inspectSelector", "reinspectBound"}:
            return {
                "found": True,
                "visible": True,
                "disabled": False,
                "occluded": False,
                "x": 10,
                "y": 10,
                "token": "t1",
            }
        if fn == "releaseBound":
            return True
        if fn == "scrollTarget":
            return {"ok": True}
        return True

    async def call_on_ref(self, tab: Any, ref: str, fn: str, *args: Any) -> Any:
        self.calls.append(("ref", f"{ref}:{fn}", args))
        if fn == "checkWaitOn":
            if self.wait_ref_exc is not None:
                raise self.wait_ref_exc
            return True
        if fn == "scrollElement":
            return {"ok": True}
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


@pytest.mark.parametrize("change", ["metadata", "body", "ref", "dialog", "continual"])
async def test_text_read_never_pairs_different_documents(monkeypatch: pytest.MonkeyPatch, change: str) -> None:
    from icode_browser_use.driver import reading
    from icode_browser_use.driver.tabs import TabState

    tab = TabState("t1", "target", "session")
    tab.url = "https://example.test/old"
    dialog = asyncio.Event()
    new_url = "https://example.test/new"

    async def read(_cdp: Any, current: TabState, fn: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
        url = current.url
        if fn == "pageMeta":
            if change == "metadata" and url != new_url:
                current.apply_main_frame_nav({"url": new_url})
            return {"url": url, "title": url}
        if change == "dialog":
            dialog.set()
        elif change == "continual" or (change == "body" and url != new_url):
            current.apply_main_frame_nav({"url": new_url})
        return {"ok": True, "text": url}

    async def read_ref(*args: Any, **kwargs: Any) -> dict[str, Any]:
        tab.apply_main_frame_nav({"url": new_url})
        return {"ok": True, "text": "old"}

    monkeypatch.setattr(reading, "call_runtime", read)
    monkeypatch.setattr(reading, "call_on_ref", read_ref)
    request = ReadRequest(mode="text", ref="e1" if change == "ref" else "")
    result = reading.read_tab_text(None, tab, None, request, tuple, dialog)
    expected = {"ref": "stale_ref", "dialog": "dialog_open", "continual": "unavailable"}
    if change in expected:
        with pytest.raises(BrowserError) as failure:
            await result
        assert failure.value.code == expected[change]
    else:
        outcome = await result
        assert outcome.text == outcome.state.url == outcome.state.title == new_url


async def test_lost_click_ack_preserves_popup_and_stops_subsequent_input() -> None:
    class PopupHost(_RecordingHost):
        opened = False

        def popup_opened(self) -> bool:
            return self.opened

    tab = _FakeTab()
    host = PopupHost(tab)
    submissions = []

    def open_then_timeout(current: _FakeTab) -> None:
        submissions.append(current.url)
        host.opened = True
        raise BrowserError("timeout", "Input acknowledgement timed out")

    host.on_click = open_then_timeout
    outcome = await execute_batch(host, tab, [NormalizedStep("click", ref="e1"), NormalizedStep("click", ref="e2")])
    assert submissions == [tab.url]
    assert outcome.stop_reason == "popup_opened" and len(outcome.steps) == 1
    assert outcome.steps[0].status == "uncertain" and outcome.steps[0].error_code == "timeout"


async def test_navigation_stop_gate_handles_hash_routes_doc_epoch_and_query_passthrough() -> None:
    assert url_route_key("https://a.test/p?x=1#/a") == url_route_key("https://a.test/p?x=2#/a")
    assert url_route_key("https://a.test/p#/a") != url_route_key("https://a.test/p#/b")

    # Hash route change stops batch before step 2.
    tab1 = _FakeTab(url="https://example.com/app#/one")
    host1 = _RecordingHost(tab1)
    host1.on_click = lambda t: setattr(t, "url", "https://example.com/app#/two")
    out1 = await execute_batch(host1, tab1, [NormalizedStep("click", ref="e1"), NormalizedStep("scroll")])
    assert out1.stop_reason == "navigation_changed" and len(out1.steps) == 1 and out1.total_steps == 2

    # Same-URL cross-document navigation (doc_epoch increments) stops batch before step 2.
    tab2 = _FakeTab(url="https://example.com/form", doc_epoch=1)
    host2 = _RecordingHost(tab2)
    host2.on_click = lambda t: setattr(t, "doc_epoch", t.doc_epoch + 1)
    out2 = await execute_batch(host2, tab2, [NormalizedStep("click", ref="e1"), NormalizedStep("scroll")])
    assert out2.stop_reason == "navigation_changed" and len(out2.steps) == 1 and out2.total_steps == 2

    # Pure same-document query change continues batch cleanly.
    tab3 = _FakeTab(url="https://example.com/list?sort=a", doc_epoch=1)
    host3 = _RecordingHost(tab3)
    host3.on_click = lambda t: setattr(t, "url", "https://example.com/list?sort=b")
    out3 = await execute_batch(host3, tab3, [NormalizedStep("click", ref="e1"), NormalizedStep("scroll")])
    assert out3.stop_reason == "" and len(out3.steps) == 2


async def test_unified_ref_dispatch_for_wait_scroll_read_and_query_root() -> None:
    tab = _FakeTab()
    host = _RecordingHost(tab)

    out = await execute_batch(
        host,
        tab,
        [
            NormalizedStep("wait", ref="e1", until="visible", timeout_ms=500),
            NormalizedStep("scroll", ref="e2"),
        ],
    )
    assert out.stop_reason == ""
    assert ("ref", "e1:checkWaitOn", ("visible", "")) in host.calls
    assert ("ref", "e2:scrollElement", ()) in host.calls

    # wait(until="gone", ref=...) treats stale_ref as element gone (succeeds).
    host.wait_ref_exc = BrowserError("stale_ref", "detached")
    gone_out = await execute_batch(host, tab, [NormalizedStep("wait", ref="e3", until="gone", timeout_ms=500)])
    assert gone_out.stop_reason == "" and gone_out.steps[0].status == "ok"

    # read_text_outcome and query_dom_outcome route ref / root=eN through call_on_ref.
    recorded: list[tuple[str, Any]] = []

    async def _runtime(fn: str, *args: Any) -> Any:
        recorded.append(("runtime", fn))
        return {"ok": True, "text": "whole-page", "totalChars": 10, "items": [], "totalMatched": 0}

    async def _on_ref(ref: str, fn: str, *args: Any) -> Any:
        recorded.append(("ref", (ref, fn)))
        return {"ok": True, "text": "scoped-only", "totalChars": 11, "items": [{"text": "inside"}], "totalMatched": 1}

    r_out = await read_text_outcome(PageState(url=tab.url), ReadRequest(mode="text", ref="e4"), _runtime, _on_ref)
    assert r_out.text == "scoped-only"
    q_out = await query_dom_outcome(tab.url, QueryRequest(selector="li", root="e5"), _runtime, _on_ref)
    assert q_out.items == ({"text": "inside"},)
    assert recorded == [("ref", ("e4", "readTextOn")), ("ref", ("e5", "queryDomOn"))]


# --- 4. Real Chrome verification for hash/cross-doc nav, scoped refs, and tall-page screenshot clip -------


@pytest.mark.skipif(not _HAS_CHROME, reason="No local Chrome/Chromium/Edge executable found")
async def test_real_chrome_hash_nav_cross_doc_ref_scoping_and_tall_screenshot() -> None:
    pages = {
        "/hash": """<!doctype html><html><body>
            <a id="go-hash" href="#/second">Go Second</a>
            <button id="after-btn" onclick="document.getElementById('h-out').textContent='SECOND_CLICKED'">After</button>
            <div id="h-out">IDLE</div>
        </body></html>""",
        "/reload-same": """<!doctype html><html><body>
            <button id="reload-btn" onclick="location.href='/reload-same'">Reload Same URL</button>
            <button id="second-btn" onclick="document.getElementById('r-out').textContent='RAN_ON_NEW_DOC'">Second</button>
            <div id="r-out">FRESH</div>
        </body></html>""",
        "/refs-and-tall": """<!doctype html><html><body style="margin:0;background:#ffffff">
            <div id="outside">OUTSIDE_TEXT <span>outside-span</span></div>
            <button id="scoped-btn">SCOPED_BTN_ONLY</button>
            <div id="box" role="listbox" aria-label="Target Box">
              <div role="option">Alpha Option</div>
              <span class="tag">inside-span</span>
            </div>
            <div style="height:2500px;background:#ffffff"></div>
            <button id="red-bottom" style="display:block;margin-left:80px;width:200px;height:100px;background:#ff0000;color:#ff0000;border:0">Red Target</button>
            <div style="height:400px;background:#ffffff"></div>
        </body></html>""",
    }
    with _local_pages(pages) as origin:
        owner = Owner(("rev-real", "session", ""), "session", 0.0)
        cfg = BrowserConfig(allowed_origins=frozenset({origin}), session_idle_seconds=0.0)
        driver = ChromeDriver(owner, cfg)
        await driver.start()
        try:
            # Hash route navigation stops batch before clicking #after-btn.
            await driver.goto(url=f"{origin}/hash")
            h_out = await driver.act(
                [
                    NormalizedStep("click", selector="#go-hash"),
                    NormalizedStep("click", selector="#after-btn"),
                ]
            )
            assert h_out.stop_reason == "navigation_changed" and len(h_out.steps) == 1
            assert "IDLE" in (await driver.read(ReadRequest(mode="text"))).text

            # Same-URL cross-document navigation stops batch before clicking #second-btn.
            await driver.goto(url=f"{origin}/reload-same")
            r_out = await driver.act(
                [
                    NormalizedStep("click", selector="#reload-btn"),
                    NormalizedStep("click", selector="#second-btn"),
                ]
            )
            assert r_out.stop_reason == "navigation_changed" and len(r_out.steps) == 1
            assert "FRESH" in (await driver.read(ReadRequest(mode="text"))).text

            # Scoped ref wait, scroll, read(ref), query(root=eN), and tall-page element screenshot clip.
            g = await driver.goto(url=f"{origin}/refs-and-tall")
            scoped_btn_ref = next(el.ref for el in g.state.elements if el.name == "SCOPED_BTN_ONLY")
            box_ref = next(el.ref for el in g.state.elements if el.name == "Target Box")
            red_ref = next(el.ref for el in g.state.elements if el.name == "Red Target")

            # wait(ref, visible) succeeds promptly.
            w_out = await driver.act([NormalizedStep("wait", ref=scoped_btn_ref, until="visible", timeout_ms=2000)])
            assert w_out.stop_reason == "" and w_out.steps[0].status == "ok"

            # read(mode="text", ref=...) reads ONLY the scoped element text (no OUTSIDE_TEXT).
            rd = await driver.read(ReadRequest(mode="text", ref=scoped_btn_ref))
            assert "SCOPED_BTN_ONLY" in rd.text and "OUTSIDE_TEXT" not in rd.text

            # query(root=box_ref) finds ONLY inside-span (never outside-span).
            qr = await driver.query(QueryRequest(selector="span", root=box_ref))
            assert qr.total_matched == 1 and qr.items[0]["text"] == "inside-span"

            # scroll(ref=red_ref) scrolls page down to the bottom element.
            sc = await driver.act([NormalizedStep("scroll", ref=red_ref)])
            assert sc.stop_reason == ""
            scroll_y = await driver.call_runtime(driver._require_active_tab(), "inspectSelector", "#red-bottom")
            assert float(scroll_y["docY"]) > 2000.0

            # screenshot(ref=red_ref) captures the RED bottom button (not white blank area).
            shot = await driver.screenshot(ref=red_ref)
            img = Image.open(io.BytesIO(shot.data)).convert("RGB")
            r, g_ch, b = img.getpixel((img.width // 2, img.height // 2))
            assert r > 200 and g_ch < 30 and b < 30, f"expected red pixel, got {(r, g_ch, b)}"
        finally:
            await driver.close()


@pytest.mark.skipif(not _HAS_CHROME, reason="No local Chrome/Chromium/Edge executable found")
async def test_observation_exposes_native_controls_item_context_and_queryable_table() -> None:
    page = """<!doctype html><body>
        <label>Arrival Date <input id="arrival" type="date"
          oninput="document.getElementById('picked').textContent = this.value"></label>
        <output id="picked"></output>
        <label>Passengers <input type="range" min="1" max="5"
          oninput="document.getElementById('count').textContent = this.value"></label>
        <output id="count"></output>
        <label>Cabin <select id="cabin"><option>Coach</option><option>Business</option></select></label>
        <input readonly role="combobox" aria-label="Airport">
        <div id="notice" role="status">Ready <strong>for booking</strong></div>
        <section aria-label="Available Trips">
          <div role="list">
            <article role="listitem" aria-label="Westbound trip"><button>Reserve</button></article>
            <article role="listitem" aria-label="Eastbound trip"><button>Reserve</button></article>
          </div>
          <table aria-label="Timetable">
            <thead><tr><th scope="col">Departure</th><th scope="col">Duration</th></tr></thead>
            <tbody><tr><td>08:00</td><td>1 hour</td></tr></tbody>
          </table>
        </section>
        <div id="other">A matching phrase</div><div id="scope">Waiting for arrival</div>
        </body>"""
    with _local_pages({"/trip": page}) as origin:
        driver = ChromeDriver(
            Owner(("review-observation", "session", ""), "session", 0.0),
            BrowserConfig(allowed_origins=frozenset({origin})),
        )
        try:
            await driver.start()
            view = (await driver.goto(url=f"{origin}/trip")).state
            by_name = {el.name: el for el in view.elements}
            assert by_name["Arrival Date"].control == "input:date"
            assert by_name["Cabin"].control == "select"
            assert by_name["Passengers"].control == "input:range"
            assert by_name["Airport"].control == "custom"
            assert by_name["Ready for booking"].role == "status"
            assert {el.region for el in view.elements if el.name == "Reserve"} == {
                "listitem: Westbound trip",
                "listitem: Eastbound trip",
            }
            table = by_name["Timetable"]
            assert table.role == "table"
            rows = await driver.query(QueryRequest(selector="tbody tr", root=table.ref))
            assert rows.total_matched == 1
            out = await driver.act(
                [
                    NormalizedStep("fill", ref=by_name["Arrival Date"].ref, value="2026-12-01"),
                    NormalizedStep("select", ref=by_name["Cabin"].ref, value="Business"),
                    NormalizedStep("fill", ref=by_name["Passengers"].ref, value="4"),
                ]
            )
            assert [step.status for step in out.steps] == ["ok", "ok", "ok"]
            assert (await driver.read(ReadRequest(mode="text", selector="#picked"))).text == "2026-12-01"
            assert (await driver.read(ReadRequest(mode="text", selector="#count"))).text == "4"
            wait = await driver.act(
                [NormalizedStep("wait", selector="#scope", until="text", value="A matching phrase", timeout_ms=100)]
            )
            assert wait.stop_reason == "step_failed"
            assert wait.steps[0].error_code == "timeout"
            wait = await driver.act(
                [NormalizedStep("wait", selector="#scope", until="text", value="Waiting for arrival", timeout_ms=100)]
            )
            assert wait.steps[0].status == "ok"
        finally:
            await driver.close()


# --- 5. Codex Milestone-4 review regressions: press/fill/select, HTTP 403/429, step error_code, query hint ---


def test_codex_press_rejects_target_and_query_allowlist_hints_and_step_error_code_rendering() -> None:
    from icode_browser_use.egress import render_action_outcome
    from icode_browser_use.protocol import ActionOutcome, StepReport, validate_query_request, validate_steps

    # press must reject ref or selector (it always sends keys to the focused element).
    for bad in ({"op": "press", "ref": "e2", "value": "Enter"}, {"op": "press", "selector": "#b", "value": "Tab"}):
        with pytest.raises(BrowserError) as exc_info:
            validate_steps([bad])  # type: ignore[list-item]
        assert exc_info.value.code == "bad_request" and "focused element" in exc_info.value.message
    assert validate_steps([{"op": "press", "value": "Enter"}])[0].op == "press"

    # browser_query allows benign read-only structural attrs (class, rel, tabindex) and hints allowed set on rejection.
    req = validate_query_request(".item", {"cls": "@class", "r": "a@rel", "ti": "@tabindex"}, "", True, 0, 10, 2000)
    assert [f.attr for f in req.fields] == ["class", "rel", "tabindex"]
    with pytest.raises(BrowserError) as q_exc:
        validate_query_request(".item", {"s": "@style"}, "", True, 0, 10, 2000)
    assert q_exc.value.code == "bad_request" and "Allowed:" in q_exc.value.message

    # StepReport.error_code is rendered in [STEPS] and HTTP >= 400 is rendered in [STATE].
    rendered = render_action_outcome(
        ActionOutcome(
            state=PageState(url="https://site.test/blocked", title="Access Denied", http_status=403),
            steps=(
                StepReport(1, "fill", "ok", "e1"),
                StepReport(2, "click", "error", "e2", "Target 'e2' is occluded", error_code="occluded"),
            ),
            stop_reason="step_failed",
            total_steps=3,
        ),
        max_tokens=1500,
    )
    assert "http=403" in rendered
    assert "2/3 error click e2 [occluded]" in rendered


@pytest.mark.skipif(not _HAS_CHROME, reason="No local Chrome/Chromium/Edge executable found")
async def test_real_chrome_codex_fill_select_validation_and_http_403_429_classification() -> None:
    routes: dict[str, tuple[int, str]] = {
        "/403": (
            403,
            "<!doctype html><html><head><title>Access Denied</title></head><body><h1>Forbidden</h1></body></html>",
        ),
        "/429": (
            429,
            "<!doctype html><html><head><title>Too Many Requests</title></head><body><h1>Rate Limited</h1></body></html>",
        ),
        "/controls": (
            200,
            """<!doctype html><html><body>
              <input id="dt" type="date" value="2026-01-01"
                oninput="window.__events.push('dt:input:' + this.value)"
                onchange="window.__events.push('dt:change:' + this.value)" />
              <input id="rng" type="range" min="1" max="5" value="3"
                oninput="window.__events.push('rng:input:' + this.value)"
                onchange="window.__events.push('rng:change:' + this.value)" />
              <select id="sel-dis" disabled onchange="window.__events.push('sel-dis:change:' + this.value)">
                <option value="a" selected>Alpha</option>
                <option value="b">Beta</option>
              </select>
              <select id="sel-opt" onchange="window.__events.push('sel-opt:change:' + this.value)">
                <option value="a" selected>Alpha</option>
                <option value="b" disabled>Beta Disabled</option>
              </select>
              <div id="log"></div>
              <script>window.__events = [];</script>
            </body></html>""",
        ),
    }

    class _StatusHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            status, html = routes.get(self.path.split("?", 1)[0], (404, "<h1>Not Found</h1>"))
            body = html.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class _StatusServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    srv = _StatusServer(("127.0.0.1", 0), _StatusHandler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{port}"
    try:
        driver = ChromeDriver(
            Owner(("codex-real", "session", ""), "session", 0.0),
            BrowserConfig(allowed_origins=frozenset({origin}), session_idle_seconds=0.0),
        )
        await driver.start()
        try:
            g403 = await driver.goto(url=f"{origin}/403")
            assert g403.state.http_status == 403
            assert "403" in g403.warning

            g429 = await driver.goto(url=f"{origin}/429")
            assert g429.state.http_status == 429
            assert "429" in g429.warning

            g200 = await driver.goto(url=f"{origin}/controls")
            assert g200.state.http_status == 200 and g200.warning == ""

            # Invalid date must fail with bad_request, preserve original value, and fire 0 events.
            bad_date = await driver.act([NormalizedStep("fill", selector="#dt", value="not-a-date")])
            assert bad_date.stop_reason == "step_failed"
            assert bad_date.steps[0].error_code == "bad_request"

            # Clamped range value (99 > max 5) must fail with bad_request and restore original value 3.
            bad_rng = await driver.act([NormalizedStep("fill", selector="#rng", value="99")])
            assert bad_rng.stop_reason == "step_failed"
            assert bad_rng.steps[0].error_code == "bad_request"

            # Disabled <select> and disabled <option> must both fail with bad_request.
            bad_dis = await driver.act([NormalizedStep("select", selector="#sel-dis", value="Beta")])
            assert bad_dis.stop_reason == "step_failed"
            assert bad_dis.steps[0].error_code == "bad_request"

            bad_opt = await driver.act([NormalizedStep("select", selector="#sel-opt", value="Beta Disabled")])
            assert bad_opt.stop_reason == "step_failed"
            assert bad_opt.steps[0].error_code == "bad_request"

            # Verify zero values were mutated and zero input/change events fired!
            q = await driver.query(
                QueryRequest(
                    selector="body",
                    fields=(
                        # Read values via @value
                    ),
                )
            )
            assert q.total_matched == 1
            tab = driver._require_active_tab()
            cdp = driver.require_cdp()
            check = await cdp.send(
                "Runtime.evaluate",
                {
                    "expression": (
                        "({dt: document.querySelector('#dt').value, "
                        "rng: document.querySelector('#rng').value, "
                        "selDis: document.querySelector('#sel-dis').value, "
                        "selOpt: document.querySelector('#sel-opt').value, "
                        "events: window.__events})"
                    ),
                    "returnByValue": True,
                },
                session_id=tab.session_id,
            )
            vals = check["result"]["value"]
            assert vals == {"dt": "2026-01-01", "rng": "3", "selDis": "a", "selOpt": "a", "events": []}
        finally:
            await driver.close()
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=2)


def test_codex_challenge_warning_avoids_article_false_positive_and_keeps_occlusion_detail() -> None:
    from icode_browser_use.driver.security import classify_navigation_warning
    from icode_browser_use.egress import render_action_outcome
    from icode_browser_use.protocol import ActionOutcome, StepReport, ViewElement

    # Ordinary article mentioning CAPTCHA with HTTP 200 must NOT trigger challenge warning.
    article = PageState(
        url="https://blog.example/how-captcha-works",
        title="How CAPTCHA Works in Modern Browsers",
        headings=("How CAPTCHA Works", "Security Check Architecture"),
        http_status=200,
    )
    assert classify_navigation_warning(article) == ""

    # Even a page with many interactive elements mentioning "Access Denied" in a heading is not a sparse interstitial.
    rich_page = PageState(
        url="https://docs.example/errors",
        title="Troubleshooting Access Denied Errors",
        elements=tuple(ViewElement(f"e{i}", "link", f"Link {i}") for i in range(1, 30)),
        http_status=200,
    )
    assert classify_navigation_warning(rich_page) == ""

    # Sparse interstitial challenge gate on HTTP 200 DOES trigger the warning.
    challenge = PageState(
        url="https://shop.example/blocked",
        title="Robot or human?",
        elements=(ViewElement("e1", "button", "Press & Hold"),),
        http_status=200,
    )
    assert "human-verification challenge" in classify_navigation_warning(challenge)

    # Occlusion detail must preserve the full blocker description without 48-char mid-tag truncation.
    blocker = 'div.cookie-banner[role=dialog] "Accept Cookies"'
    detail = f"Target 'e24' is occluded by {blocker}; inspect [VIEW] for the covering overlay instead of repeating this click."
    rendered = render_action_outcome(
        ActionOutcome(
            state=PageState(url="https://shop.example/"),
            steps=(StepReport(1, "click", "error", "e24", detail, error_code="occluded"),),
            stop_reason="step_failed",
            total_steps=1,
        ),
        max_tokens=1500,
    )
    assert blocker in rendered


@pytest.mark.skipif(not _HAS_CHROME, reason="No local Chrome/Chromium/Edge executable found")
async def test_real_chrome_act_link_click_to_403_matches_goto_warning_and_rich_blocker_desc() -> None:
    routes: dict[str, tuple[int, str]] = {
        "/start": (
            200,
            """<!doctype html><html><head><title>Start</title></head><body style="margin:0">
              <a id="go403" href="/denied">Go Denied</a>
              <button id="under" style="position:fixed;left:40px;top:80px;width:160px;height:40px">Underlying</button>
              <div class="cookie-banner" role="dialog" aria-label="Cookie Consent"
                style="position:fixed;left:40px;top:80px;width:160px;height:40px;z-index:10">Accept Cookies</div>
            </body></html>""",
        ),
        "/denied": (
            403,
            "<!doctype html><html><head><title>Access Denied</title></head><body><h1>403 Forbidden</h1></body></html>",
        ),
        "/article": (
            200,
            "<!doctype html><html><head><title>How CAPTCHA Works</title></head><body><h1>Understanding CAPTCHA</h1><p>Guide text.</p></body></html>",
        ),
    }

    class _Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            status, html = routes.get(self.path.split("?", 1)[0], (404, "<h1>Not Found</h1>"))
            body = html.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    srv = _Server(("127.0.0.1", 0), _Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{port}"
    try:
        driver = ChromeDriver(
            Owner(("codex-p2-nav", "session", ""), "session", 0.0),
            BrowserConfig(allowed_origins=frozenset({origin}), session_idle_seconds=0.0),
        )
        await driver.start()
        try:
            # Article mentioning CAPTCHA must NOT warn.
            art = await driver.goto(url=f"{origin}/article")
            assert art.state.http_status == 200 and art.warning == ""

            # Occlusion reports full class + role + aria-label of covering element.
            await driver.goto(url=f"{origin}/start")
            occ = await driver.act([NormalizedStep("click", selector="#under")])
            assert occ.stop_reason == "step_failed" and occ.steps[0].error_code == "occluded"
            assert "cookie-banner" in occ.steps[0].detail and "Cookie Consent" in occ.steps[0].detail

            # Clicking link to /denied via browser_act must produce the exact same HTTP 403 warning as goto.
            via_act = await driver.act([NormalizedStep("click", selector="#go403")])
            via_goto = await driver.goto(url=f"{origin}/denied")
            assert via_act.stop_reason == "navigation_changed"
            assert via_act.state.http_status == 403
            assert via_act.warning == via_goto.warning and "403" in via_act.warning

            # Invalid CSS selector in browser_query must surface the real selector error instead of bare 'Uncaught'.
            await driver.goto(url=f"{origin}/start")
            with pytest.raises(BrowserError) as sel_exc:
                await driver.query(QueryRequest(selector='a[href*=\\"/denied\\"]'))
            assert sel_exc.value.code == "bad_request"
            assert "Invalid CSS selector" in sel_exc.value.message
            assert sel_exc.value.message != "Uncaught"
        finally:
            await driver.close()
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=2)


# --- 6. Codex d8dac72c review regressions: targetId binding, releaseObject, partial AX, password/iframe/shadow/fieldset/emoji ---


async def test_p1_create_target_binds_exact_target_id_when_extra_popup_attaches() -> None:
    from icode_browser_use.driver.tabs import TabState

    owner = Owner(("p1-tab-id", "session", ""), "session", 0.0)
    driver = ChromeDriver(owner, BrowserConfig(session_idle_seconds=0.0))

    class _TabCDP:
        closed = False

        async def send(
            self,
            method: str,
            params: dict[str, Any] | None = None,
            *,
            session_id: str | None = None,
            timeout: float = 5.0,
        ) -> dict[str, Any]:
            if method == "Target.createTarget":
                # Simulate /wanted attaching first AND an unrelated /extra popup attaching immediately after.
                t_wanted = TabState("t2", "target-wanted", "sid-wanted", url="https://a.test/wanted")
                t_extra = TabState("t3", "target-extra", "sid-extra", url="https://a.test/extra")
                driver._tabs["t2"] = t_wanted
                driver._tabs["t3"] = t_extra
                driver._tab_order.extend(["t2", "t3"])
                return {"targetId": "target-wanted"}
            return {}

    driver._cdp = _TabCDP()  # type: ignore[assignment]
    t1 = TabState("t1", "target-1", "sid-1", url="https://a.test/home")
    driver._tabs["t1"] = t1
    driver._tab_order = ["t1"]
    driver._active_tab_id = "t1"
    driver._launch = None
    driver._closed = False
    driver._closing = False

    async def _fake_capture(tab: TabState) -> PageState:
        return PageState(url=tab.url)

    driver.capture_state = _fake_capture  # type: ignore[method-assign]
    out = await driver.tabs(action="new")
    assert driver._active_tab_id == "t2"
    assert out.state.url == "https://a.test/wanted"


async def test_p2_call_on_ref_releases_cdp_object_on_success_error_and_cancel() -> None:
    from icode_browser_use.driver.observe import RefTable
    from icode_browser_use.driver.tabs import TabState, call_on_ref

    released: list[str] = []
    call_gate = asyncio.Event()
    mode = "ok"

    class _ObjCDP:
        closed = False

        async def send(
            self,
            method: str,
            params: dict[str, Any] | None = None,
            *,
            session_id: str | None = None,
            timeout: float = 5.0,
        ) -> dict[str, Any]:
            if method == "DOM.resolveNode":
                return {"object": {"objectId": f"obj-{mode}"}}
            if method == "Runtime.releaseObject":
                released.append(str((params or {}).get("objectId") or ""))
                return {}
            if method == "Runtime.callFunctionOn":
                if mode == "error":
                    return {"exceptionDetails": {"text": "boom"}}
                if mode == "cancel":
                    call_gate.set()
                    await asyncio.Event().wait()
                return {"result": {"value": {"ok": True}}}
            return {}

    cdp = _ObjCDP()
    tab = TabState("t1", "tid-1", "sid-1", isolated_context_id=7)
    refs = RefTable()
    ref = refs.ref_for("t1", 1, 99)

    mode = "ok"
    assert await call_on_ref(cdp, tab, refs, ref, "inspectElement") == {"ok": True}  # type: ignore[arg-type]

    mode = "error"
    with pytest.raises(BrowserError):
        await call_on_ref(cdp, tab, refs, ref, "inspectElement")  # type: ignore[arg-type]

    mode = "cancel"
    task = asyncio.create_task(call_on_ref(cdp, tab, refs, ref, "inspectElement"))  # type: ignore[arg-type]
    await call_gate.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await asyncio.sleep(0.02)
    assert released == ["obj-ok", "obj-error", "obj-cancel"]


async def test_p2_observe_surfaces_ax_failure_as_incomplete_view() -> None:
    from icode_browser_use.driver.observe import RefTable, capture_page_state
    from icode_browser_use.egress import render_view_section

    class _FailAxCDP:
        async def send(
            self,
            method: str,
            params: dict[str, Any] | None = None,
            *,
            session_id: str | None = None,
            timeout: float = 5.0,
        ) -> dict[str, Any]:
            if method == "Accessibility.getFullAXTree":
                raise BrowserError("timeout", "AX timed out")
            return {}

    state = await capture_page_state(
        _FailAxCDP(),  # type: ignore[arg-type]
        "sid-1",
        RefTable(),
        tab_id="t1",
        doc_epoch=1,
        url="https://site.test/",
        title="Test",
        tabs=(),
        dialog=None,
    )
    assert any("accessibility tree capture failed" in n for n in state.observation_notes)
    rendered = render_view_section(state)
    assert "incomplete: accessibility tree capture failed" in rendered


async def test_p1_snapshot_failure_omits_editable_values_and_frame_tree_failure_and_sandbox_origin() -> None:
    from icode_browser_use.driver.observe import RefTable, _collect_child_frames, capture_page_state
    from icode_browser_use.egress import render_view_section

    class _FailSnapAndFrameTreeCDP:
        async def send(
            self,
            method: str,
            params: dict[str, Any] | None = None,
            *,
            session_id: str | None = None,
            timeout: float = 5.0,
        ) -> dict[str, Any]:
            if method == "Accessibility.getFullAXTree":
                return {
                    "nodes": [
                        {
                            "nodeId": "1",
                            "role": {"value": "textbox"},
                            "name": {"value": "One-Time Code"},
                            "value": {"value": "SYNTH-OTP-999111"},
                            "backendDOMNodeId": 42,
                        },
                        {
                            "nodeId": "2",
                            "role": {"value": "button"},
                            "name": {"value": "Verify"},
                            "backendDOMNodeId": 43,
                        },
                    ]
                }
            if method == "Page.getFrameTree":
                raise BrowserError("timeout", "getFrameTree timed out")
            if method == "DOMSnapshot.captureSnapshot":
                raise BrowserError("timeout", "DOMSnapshot timed out")
            return {}

    state = await capture_page_state(
        _FailSnapAndFrameTreeCDP(),  # type: ignore[arg-type]
        "sid-1",
        RefTable(),
        tab_id="t1",
        doc_epoch=1,
        url="https://site.test/login",
        title="Verify",
        tabs=(),
        dialog=None,
    )
    rendered = render_view_section(state)
    assert "One-Time Code" in rendered and "Verify" in rendered
    assert "SYNTH-OTP-999111" not in rendered
    assert "editable values omitted" in rendered
    assert "unable to enumerate child frames" in rendered

    # Sandboxed/opaque child frame (securityOrigin='null') and data: URL must NOT be treated as same-origin.
    same, skipped = _collect_child_frames(
        {
            "frameTree": {
                "frame": {"id": "main", "url": "https://a.test/", "securityOrigin": "https://a.test"},
                "childFrames": [
                    {"frame": {"id": "f-same", "url": "https://a.test/sub", "securityOrigin": "https://a.test"}},
                    {"frame": {"id": "f-sandbox", "url": "https://a.test/sand", "securityOrigin": "null"}},
                    {"frame": {"id": "f-data", "url": "data:text/html,hi", "securityOrigin": "null"}},
                ],
            }
        }
    )
    assert same == ["f-same"] and skipped == 2

    # Opaque/missing main securityOrigin must NOT fall back to URL spelling; all child frames stay uninspected.
    same_opaque, skipped_opaque = _collect_child_frames(
        {
            "frameTree": {
                "frame": {"id": "main", "url": "https://a.test/", "securityOrigin": "null"},
                "childFrames": [
                    {"frame": {"id": "f-child", "url": "https://a.test/sub", "securityOrigin": "https://a.test"}},
                ],
            }
        }
    )
    assert same_opaque == [] and skipped_opaque == 1

    # Snapshot succeeds globally, but an AX textbox replaced between captures lacks DOMSnapshot metadata -> omit value!
    class _PartialNodeMetaCDP:
        async def send(
            self,
            method: str,
            params: dict[str, Any] | None = None,
            *,
            session_id: str | None = None,
            timeout: float = 5.0,
        ) -> dict[str, Any]:
            if method == "Accessibility.getFullAXTree":
                return {
                    "nodes": [
                        {
                            "nodeId": "1",
                            "role": {"value": "textbox"},
                            "name": {"value": "Replaced Field"},
                            "value": {"value": "SYNTH-RACE-SECRET"},
                            "backendDOMNodeId": 999,
                        },
                        {
                            "nodeId": "2",
                            "role": {"value": "textbox"},
                            "name": {"value": "Known Plain Field"},
                            "value": {"value": "plain-ok"},
                            "backendDOMNodeId": 100,
                        },
                    ]
                }
            if method == "DOMSnapshot.captureSnapshot":
                # Only backendNodeId 100 is present; 999 was replaced between AX and snapshot.
                return {
                    "strings": ["INPUT", "type", "text"],
                    "documents": [
                        {
                            "nodes": {"backendNodeId": [100], "nodeName": [0], "attributes": [[1, 2]]},
                            "layout": {"nodeIndex": [0], "bounds": [[0, 0, 100, 20]]},
                        }
                    ],
                }
            return {}

    race_state = await capture_page_state(
        _PartialNodeMetaCDP(),  # type: ignore[arg-type]
        "sid-1",
        RefTable(),
        tab_id="t1",
        doc_epoch=1,
        url="https://site.test/form",
        title="Form",
        tabs=(),
        dialog=None,
    )
    race_view = render_view_section(race_state)
    assert "Replaced Field" in race_view and "SYNTH-RACE-SECRET" not in race_view
    assert "Known Plain Field" in race_view and "plain-ok" in race_view

    # Dropdown options: >150 options under sensitive <select> AND options under a parent lacking snapshot metadata
    # must BOTH be omitted, while options under a confirmed non-sensitive <select> stay visible.
    many_opt_nodes: list[dict[str, Any]] = [
        {
            "nodeId": "sel-sens",
            "role": {"value": "combobox"},
            "name": {"value": "Sensitive Select"},
            "value": {"value": "OPT-140"},
            "backendDOMNodeId": 200,
            "childIds": [f"opt-{i}" for i in range(150)],
        },
        *[
            {
                "nodeId": f"opt-{i}",
                "role": {"value": "option"},
                "name": {"value": f"OPT-{i:03d}"},
                "properties": [{"name": "selected", "value": {"value": i == 140}}],
                "backendDOMNodeId": 1000 + i,
            }
            for i in range(150)
        ],
        {
            "nodeId": "sel-unmapped",
            "role": {"value": "combobox"},
            "name": {"value": "Unmapped Select"},
            "value": {"value": "UNMAPPED-SECRET"},
            "backendDOMNodeId": 201,
            "childIds": ["opt-unmapped"],
        },
        {
            "nodeId": "opt-unmapped",
            "role": {"value": "option"},
            "name": {"value": "UNMAPPED-OPT-SECRET"},
            "properties": [{"name": "selected", "value": {"value": True}}],
            "backendDOMNodeId": 2001,
        },
        {
            "nodeId": "sel-public",
            "role": {"value": "combobox"},
            "name": {"value": "Public Select"},
            "value": {"value": "PublicChoice"},
            "backendDOMNodeId": 202,
            "childIds": ["opt-public"],
        },
        {
            "nodeId": "opt-public",
            "role": {"value": "option"},
            "name": {"value": "PublicChoice"},
            "properties": [{"name": "selected", "value": {"value": True}}],
            "backendDOMNodeId": 2002,
        },
        {
            "nodeId": "opt-orphan",
            "role": {"value": "option"},
            "name": {"value": "ORPHAN-OPT-SECRET"},
            "properties": [{"name": "selected", "value": {"value": True}}],
            "backendDOMNodeId": 2003,
        },
        *[
            {
                "nodeId": f"wrap-{i}",
                "role": {"value": "generic"},
                "childIds": [f"wrap-{i + 1}" if i < 17 else "opt-deep"],
            }
            for i in range(18)
        ],
        {
            "nodeId": "opt-deep",
            "role": {"value": "option"},
            "name": {"value": "DEEP-OPT-SECRET"},
            "properties": [{"name": "selected", "value": {"value": True}}],
            "backendDOMNodeId": 2004,
        },
    ]

    class _SelectOptsCDP:
        async def send(
            self,
            method: str,
            params: dict[str, Any] | None = None,
            *,
            session_id: str | None = None,
            timeout: float = 5.0,
        ) -> dict[str, Any]:
            if method == "Accessibility.getFullAXTree":
                return {"nodes": many_opt_nodes}
            if method == "DOMSnapshot.captureSnapshot":
                return {
                    "strings": ["SELECT", "autocomplete", "billing cc-exp-year", "name"],
                    "documents": [
                        {
                            "nodes": {
                                "backendNodeId": [200, 202],
                                "nodeName": [0, 0],
                                "attributes": [[1, 2], [1, 3]],
                            },
                            "layout": {"nodeIndex": [0, 1], "bounds": [[0, 0, 100, 20], [0, 30, 100, 20]]},
                        }
                    ],
                }
            return {}

    opts_state = await capture_page_state(
        _SelectOptsCDP(),  # type: ignore[arg-type]
        "sid-1",
        RefTable(),
        tab_id="t1",
        doc_epoch=1,
        url="https://site.test/pay",
        title="Pay",
        tabs=(),
        dialog=None,
    )
    opts_view = render_view_section(opts_state)
    assert "OPT-140" not in opts_view and "OPT-000" not in opts_view
    assert "UNMAPPED-SECRET" not in opts_view and "UNMAPPED-OPT-SECRET" not in opts_view
    assert "ORPHAN-OPT-SECRET" not in opts_view and "DEEP-OPT-SECRET" not in opts_view
    assert "PublicChoice" in opts_view


@pytest.mark.skipif(not _HAS_CHROME, reason="No local Chrome/Chromium/Edge executable found")
async def test_real_chrome_codex_password_iframe_shadow_fieldset_and_emoji_pagination() -> None:
    from icode_browser_use.egress import render_read_outcome
    from icode_browser_use.protocol import QueryFieldSpec

    emoji_text = "😀" * 100 + "END"
    pages = {
        "/frame-child": """<!doctype html><html><body>
            <button id="iframe-btn" onclick="document.getElementById('if-out').textContent='IFRAME_CLICKED'">Frame Action</button>
            <div id="if-out">IDLE</div>
        </body></html>""",
        "/suite": f"""<!doctype html><html><body>
            <input id="pw" type="password" aria-label="Password" value="super-secret-123" />
            <input id="card" type="text" aria-label="Card Number" autocomplete="billing cc-number" value="SYNTH-CARD-4111" />
            <input id="csc" type="text" aria-label="Security Code" autocomplete="section-pay shipping cc-csc" value="SYNTH-CSC-777" />
            <input id="otp" type="text" aria-label="OTP Code" autocomplete="section-auth one-time-code" value="SYNTH-OTP-987654" />
            <input id="curpw" type="text" aria-label="Current Pass" autocomplete="section-login current-password" value="SYNTH-CURPW-XYZ" />
            <div id="pay-container">
              <p>Public payment notice</p>
              <select id="cc-exp" aria-label="Expiry Month" autocomplete="billing cc-exp-month">
                <option value="09" selected>09-SYNTH-MONTH</option>
                <option value="12">12</option>
              </select>
              <textarea id="cc-note" aria-label="Cardholder Notes" autocomplete="section-pay cc-name">SYNTH-CC-HOLDER</textarea>
              <textarea id="plain-note" aria-label="Public Notes">public-textarea-text</textarea>
            </div>
            <input id="plain" type="text" aria-label="Full Name" autocomplete="name" value="public-value" />
            <fieldset disabled>
              <input id="fs-in" type="text" value="original" />
              <select id="fs-sel"><option value="a" selected>Alpha</option><option value="b">Beta</option></select>
            </fieldset>
            <iframe id="child" src="/frame-child" width="240" height="80"></iframe>
            <div id="emoji">{emoji_text}</div>
        </body></html>""",
        "/many-shadows": """<!doctype html><html><body>
            <div id="hosts"></div>
            <script>
              const container = document.getElementById('hosts');
              for (let i = 0; i < 257; i++) {
                const h = document.createElement('div');
                const sr = h.attachShadow({ mode: 'open' });
                sr.innerHTML = i === 256 ? '<span class="tail-needle">FOUND_TAIL</span>' : '<span>x</span>';
                container.appendChild(h);
              }
            </script>
        </body></html>""",
    }
    with _local_pages(pages) as origin:
        driver = ChromeDriver(
            Owner(("codex-d8-real", "session", ""), "session", 0.0),
            BrowserConfig(allowed_origins=frozenset({origin}), session_idle_seconds=0.0),
        )
        await driver.start()
        try:
            # 1. Password redaction + same-origin iframe in [VIEW] + <fieldset disabled> rejection.
            out = await driver.goto(url=f"{origin}/suite")
            names = {el.name for el in out.state.elements}
            assert "Frame Action" in names, f"Same-origin iframe button missing from [VIEW]: {names}"

            q_vals = await driver.query(
                QueryRequest(
                    selector="input, select, textarea",
                    fields=(QueryFieldSpec("id", "", "attr", "id"), QueryFieldSpec("val", "", "attr", "value")),
                )
            )
            by_id = {row["id"]: row["val"] for row in q_vals.items}
            for sensitive_id, sentinel in (
                ("pw", "super-secret-123"),
                ("card", "SYNTH-CARD-4111"),
                ("csc", "SYNTH-CSC-777"),
                ("otp", "SYNTH-OTP-987654"),
                ("curpw", "SYNTH-CURPW-XYZ"),
                ("cc-exp", "09"),
                ("cc-note", "SYNTH-CC-HOLDER"),
            ):
                assert by_id[sensitive_id] == "[REDACTED]"
                # A random test-server port may itself contain a short value such as "09".
                assert sentinel not in str(q_vals.items)
                if sensitive_id != "cc-exp":
                    assert sentinel not in str(out.state.elements)
            assert "09-SYNTH-MONTH" not in str(out.state.elements)
            assert by_id["plain"] == "public-value"
            by_name = {el.name: el for el in out.state.elements}
            for label in (
                "Card Number",
                "Security Code",
                "OTP Code",
                "Current Pass",
                "Expiry Month",
                "Cardholder Notes",
            ):
                assert by_name[label].value == "[REDACTED]"
            assert by_name["Full Name"].value == "public-value"

            # browser_query default text AND @exact on sensitive textarea/select must also redact (normal stays plain).
            q_default = await driver.query(QueryRequest(selector="#cc-note"))
            assert q_default.items[0]["text"] == "[REDACTED]" and "SYNTH-CC-HOLDER" not in str(q_default)
            q_exact = await driver.query(
                QueryRequest(
                    selector="body",
                    fields=(
                        QueryFieldSpec("cc_txt", "#cc-note", "text"),
                        QueryFieldSpec("cc_ex", "#cc-note", "exact"),
                        QueryFieldSpec("sel_txt", "#cc-exp", "text"),
                        QueryFieldSpec("sel_opt", "#cc-exp option", "exact"),
                        QueryFieldSpec("plain_txt", "#plain-note", "text"),
                        QueryFieldSpec("plain_ex", "#plain-note", "exact"),
                    ),
                )
            )
            row0 = q_exact.items[0]
            assert row0["cc_txt"] == "[REDACTED]" and row0["cc_ex"] == "[REDACTED]"
            assert row0["sel_txt"] == "[REDACTED]" and row0["sel_opt"] == "[REDACTED]"
            assert row0["plain_txt"] == "public-textarea-text" and row0["plain_ex"] == "public-textarea-text"
            assert "SYNTH-CC-HOLDER" not in str(q_exact) and "09-SYNTH-MONTH" not in str(q_exact)

            # Aggregate container queries (default text + @exact) must keep public prose while stripping sensitive subtrees.
            q_container_def = await driver.query(QueryRequest(selector="#pay-container"))
            c_def = q_container_def.items[0]["text"]
            assert "Public payment notice" in c_def and "public-textarea-text" in c_def
            assert "SYNTH-CC-HOLDER" not in c_def and "09-SYNTH-MONTH" not in c_def
            q_container_ex = await driver.query(
                QueryRequest(selector="#pay-container", fields=(QueryFieldSpec("raw", "", "exact"),))
            )
            c_raw = q_container_ex.items[0]["raw"]
            assert "Public payment notice" in c_raw and "public-textarea-text" in c_raw
            assert "SYNTH-CC-HOLDER" not in c_raw and "09-SYNTH-MONTH" not in c_raw

            fs_fill = await driver.act([NormalizedStep("fill", selector="#fs-in", value="changed")])
            assert fs_fill.stop_reason == "step_failed" and fs_fill.steps[0].error_code == "bad_request"
            fs_sel = await driver.act([NormalizedStep("select", selector="#fs-sel", value="Beta")])
            assert fs_sel.stop_reason == "step_failed" and fs_sel.steps[0].error_code == "bad_request"
            q_fs = await driver.query(
                QueryRequest(
                    selector="#fs-in",
                    fields=(QueryFieldSpec("val", "", "attr", "value"), QueryFieldSpec("dis", "", "attr", "disabled")),
                )
            )
            assert q_fs.items[0]["val"] == "original" and q_fs.items[0]["dis"] is True

            # 2. Emoji pagination: following rendered next_offset must stitch back exact original text.
            stitched: list[str] = []
            offset = 0
            for _ in range(10):
                ro = await driver.read(ReadRequest(mode="text", selector="#emoji", offset=offset, max_chars=220))
                rendered = render_read_outcome(ro, max_tokens=2000)
                lines = rendered.splitlines()
                meta_line = lines[1]
                stitched.append("\n".join(lines[2:]))
                if "next_offset=" not in meta_line:
                    break
                offset = int(meta_line.split("next_offset=", 1)[1].split(")", 1)[0])
            assert "".join(stitched) == emoji_text

            # 3. 257 open Shadow Roots: tail element missed by 256-root cap MUST report scan_capped=True.
            await driver.goto(url=f"{origin}/many-shadows")
            q_sh = await driver.query(QueryRequest(selector=".tail-needle"))
            assert q_sh.total_matched == 0 and q_sh.scan_capped is True
        finally:
            await driver.close()
