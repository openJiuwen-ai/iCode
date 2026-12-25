# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""G3 controlled-write, single-owner release, and fault-injection gates (B03/B04/B06/B10/B11/J06/T05/L6)."""

from __future__ import annotations

import asyncio
import sys
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use.broker import PROTOCOL_VERSION, RunBroker
from icode_browser_use.cdp import CDPTimeout
from icode_browser_use.driver.dispatch import InputDispatcher, WriteDispatchError
from icode_browser_use.policy import BrowserConfig, resolve_owner, validate_run_code
from icode_browser_use.protocol import ActionRecord, BrowserError, BrowserStateCache, ScreenshotOutcome, TabSummary
from icode_browser_use.runner import run_query_script, run_write_script
from icode_browser_use.runtime import BrowserRegistry

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Real Chrome + AppContainer G3 gate requires win32")


def _start_server(routes: dict[str, bytes]) -> tuple[ThreadingHTTPServer, threading.Thread, str]:
    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            body = routes.get(path)
            if body is None:
                self.send_response(HTTPStatus.NOT_FOUND)
                self.end_headers()
                return
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = int(srv.server_address[1])
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
    thread.start()
    return srv, thread, f"http://127.0.0.1:{port}"


def _stop_server(srv: ThreadingHTTPServer, thread: threading.Thread) -> None:
    srv.shutdown()
    srv.server_close()
    thread.join(timeout=3.0)


def _cfg(shot_dir: Path, *, write_origins: frozenset[str] = frozenset()) -> BrowserConfig:
    return BrowserConfig(
        headless=True,
        allow_private_origins=True,
        write_allowed_origins=write_origins,
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(shot_dir),
        op_timeout=15.0,
        start_timeout=20.0,
        close_timeout=5.0,
    )


def test_l6_validate_run_code_locks_and_write_scan() -> None:
    cfg = BrowserConfig()
    # Size hard cap (<= 4 KiB).
    with pytest.raises(BrowserError) as exc:
        validate_run_code(" " + "a" * 4096, cfg)
    assert exc.value.code == "invalid_input"

    # Forbidden dynamic constructs.
    for bad in (
        'eval("1")',
        'Function("return 1")',
        'new Function("return 1")',
        "Reflect.get(tab, 'one')",
        "new Proxy({}, {})",
        "tab['one']('#x')",
        "node[m]()",
        "globalThis['eval']",
    ):
        with pytest.raises(BrowserError) as exc:
            validate_run_code(bad, cfg)
        assert exc.value.code == "policy_denied", bad

    # Normal array indexing and property access remain valid and scan writes accurately.
    _, writes = validate_run_code(
        """
        const rows = (await tab.queryAll('.r')).items;
        await rows[0].fill('Ada');
        await rows[0].click();
        return await rows[0].text();
        """,
        cfg,
    )
    assert writes == ("click", "fill")


@pytest.mark.asyncio
async def test_b03_b04_single_release_on_cancel_and_timeout_after_press() -> None:
    from icode_browser_use.driver.tabs import TabRecord

    events: list[str] = []

    class _FakeClient:
        closed = False

        def __init__(
            self, *, fail_press: bool = False, cancel_press: bool = False, cancel_release: bool = False
        ) -> None:
            self._fail_press = fail_press
            self._cancel_press = cancel_press
            self._cancel_release = cancel_release

        async def send(
            self,
            method: str,
            params: dict[str, Any] | None = None,
            *,
            session_id: str | None = None,
            timeout: float = 15.0,
            on_before_wire: Any = None,
        ) -> dict[str, Any]:
            if method == "Runtime.evaluate":
                exp = str((params or {}).get("expression") or "")
                if "verifyClickAfterPress" in exp:
                    return {"result": {"value": {"ok": True, "value": {"intact": True, "namedTargets": []}}}}
                return {"result": {"value": {"ok": True, "value": {"x": 50.0, "y": 50.0, "namedTargets": []}}}}
            if method == "Input.dispatchMouseEvent":
                ev_type = str((params or {}).get("type"))
                if on_before_wire is not None:
                    on_before_wire()
                events.append(ev_type)
                if ev_type == "mousePressed":
                    if self._cancel_press:
                        raise asyncio.CancelledError("cancelled mid-press")
                    if self._fail_press:
                        raise CDPTimeout(method, timeout)
                if ev_type == "mouseReleased" and self._cancel_release:
                    raise asyncio.CancelledError("cancelled mid-release")
                return {}
            return {}

    tab = TabRecord("tab-1", "t1", "s1", url="http://127.0.0.1/", isolated_context_id=1, runtime_sha256="abc")

    # Timeout while mousePressed is unverified: ZERO mouseReleased, enter destroy_only, unknown record.
    events.clear()
    disp = InputDispatcher()
    fake = _FakeClient(fail_press=True)
    with pytest.raises(WriteDispatchError) as exc:
        await disp.click(
            fake,  # type: ignore[arg-type]
            tab,
            runtime_source="",
            runtime_sha256="abc",
            run_id="r1",
            doc_epoch=1,
            handle=1,
            seq=1,
        )
    assert (exc.value.record.seq, exc.value.record.op, exc.value.record.dispatch) == (1, "node.click", "unknown")
    assert (exc.value.record.run_id, exc.value.record.tab_id, exc.value.record.phase) == ("r1", "tab-1", "mousePressed")
    assert disp.tainted is True
    assert await disp.release_if_pressed(fake) is False  # type: ignore[arg-type]
    assert events == ["mouseMoved", "mousePressed"]

    # Cancellation while mousePressed is unverified: ZERO mouseReleased, enter destroy_only, unknown callback invoked.
    events.clear()
    unknowns: list[ActionRecord] = []
    disp2 = InputDispatcher()
    fake2 = _FakeClient(cancel_press=True)
    with pytest.raises(asyncio.CancelledError):
        await disp2.click(
            fake2,  # type: ignore[arg-type]
            tab,
            runtime_source="",
            runtime_sha256="abc",
            run_id="r2",
            doc_epoch=1,
            handle=1,
            seq=2,
            on_unknown=unknowns.append,
        )
    assert [(u.seq, u.op, u.dispatch, u.run_id, u.tab_id) for u in unknowns] == [
        (2, "node.click", "unknown", "r2", "tab-1")
    ]
    assert disp2.tainted is True
    assert await disp2.release_if_pressed(fake2) is False  # type: ignore[arg-type]
    assert events == ["mouseMoved", "mousePressed"]

    # Cancellation after verifyClickAfterPress authorized release: exactly 1 mouseReleased attempted, no double release.
    events.clear()
    unknowns3: list[ActionRecord] = []
    disp3 = InputDispatcher()
    fake3 = _FakeClient(cancel_release=True)
    with pytest.raises(asyncio.CancelledError):
        await disp3.click(
            fake3,  # type: ignore[arg-type]
            tab,
            runtime_source="",
            runtime_sha256="abc",
            run_id="r3",
            doc_epoch=1,
            handle=1,
            seq=3,
            on_unknown=unknowns3.append,
        )
    assert [(u.seq, u.op, u.dispatch, u.phase) for u in unknowns3] == [(3, "node.click", "unknown", "mouseReleased")]
    assert disp3.tainted is True
    assert await disp3.release_if_pressed(fake3) is False  # type: ignore[arg-type]
    assert events == ["mouseMoved", "mousePressed", "mouseReleased"]


@pytest.mark.asyncio
async def test_broker_halts_subsequent_writes_on_unknown_and_enforces_max_writes() -> None:
    calls: list[str] = []

    class _FakeDriver:
        is_open = True
        is_tainted = False
        exit_confirmed = False

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache()

        async def list_tabs(self) -> list[TabSummary]:
            return [TabSummary("tab-1", "http://127.0.0.1:8000/a", "A", True, 1)]

        async def tab_info(self, tab_id: str) -> TabSummary:
            return TabSummary(tab_id, "http://127.0.0.1:8000/a", "A", True, 1)

        async def read_tab_title(self, tab_id: str) -> str:
            return "A"

        async def get_dialog(self, tab_id: str) -> dict[str, Any] | None:
            return None

        async def eval_dom_op(self, tab_id: str, **kwargs: Any) -> dict[str, Any]:
            return {"ok": True, "value": {"handle": 1}}

        async def click_node(self, tab_id: str, *, seq: int, **kwargs: Any) -> tuple[ActionRecord, dict[str, Any]]:
            calls.append(f"click-{seq}")
            if seq == 2:
                raise WriteDispatchError(ActionRecord(seq, "node.click", "unknown"), "timeout", "wire lost")
            return ActionRecord(seq, "node.click", "acknowledged"), {"clicked": True}

        async def screenshot(self, tab_id: str) -> ScreenshotOutcome:
            return ScreenshotOutcome("", b"", 0, 0)

    broker = RunBroker(
        driver=_FakeDriver(),  # type: ignore[arg-type]
        owner_key=("s", "b"),
        run_id="r",
        tab_id="tab-1",
        doc_epoch=1,
        readonly=False,
        max_writes=16,
        initial_origin="http://127.0.0.1:8000",
        initial_tab_ids=frozenset({"tab-1"}),
    )
    await broker.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r", "seq": 1, "method": "tab.one", "handle": None, "args": {"css": "#b"}}
    )
    with pytest.raises(WriteDispatchError):
        await broker.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r", "seq": 2, "method": "node.click", "handle": 1, "args": {}}
        )
    # Subsequent write MUST be blocked before reaching driver!
    with pytest.raises(BrowserError) as exc:
        await broker.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r", "seq": 3, "method": "node.click", "handle": 1, "args": {}}
        )
    assert exc.value.code == "write_halted"
    assert calls == ["click-2"]
    assert broker.actions == [ActionRecord(2, "node.click", "unknown")]


@WIN32_ONLY
@pytest.mark.asyncio
async def test_b11_b10_select_and_microtask_readback_real_chrome(tmp_path: Path) -> None:
    page = b"""<!doctype html><title>Write Semantics</title><body>
      <input id="normal" type="text" value="">
      <input id="pw" type="password" value="">
      <input id="rollback" type="text" value="init">
      <div id="ce" contenteditable="true">old</div>
      <input id="nested" type="text" value="keep">
      <select id="sel-normal"><option value="a">Alpha</option><option value="b">Beta</option></select>
      <select id="sel-rollback"><option value="10">Ten</option><option value="200">TwoHundred</option></select>
      <select id="sel-label"><option value="1" label="200">One</option><option value="200">TwoHundred</option></select>
      <select id="sel-dup"><option value="x">X1</option><option value="x">X2</option></select>
      <script>
        document.getElementById("rollback").addEventListener("input", (e) => {
          queueMicrotask(() => { queueMicrotask(() => { e.target.value = "200"; }); });
        });
        document.getElementById("sel-rollback").addEventListener("change", (e) => {
          queueMicrotask(() => { queueMicrotask(() => { e.target.value = "200"; }); });
        });
        document.getElementById("ce").addEventListener("focus", () => {
          document.getElementById("nested").focus();
        });
      </script>
    </body>"""
    srv, thread, origin = _start_server({"/w": page})
    cfg = _cfg(tmp_path / "b11", write_origins=frozenset({origin}))
    owner = resolve_owner("g3-b11", "turn", "inv-b11", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/w"), lazy_start=True)
        script = """
        const rNormal = await (await tab.one("#normal")).fill("hello");
        const rPw = await (await tab.one("#pw")).fill("secret-pw");
        const rRoll = await (await tab.one("#rollback")).fill("10");
        const rSelOk = await (await tab.one("#sel-normal")).selectValue("b");
        const rSelRoll = await (await tab.one("#sel-rollback")).selectValue("10");
        const rSelLabel = await (await tab.one("#sel-label")).selectValue("200");
        return { rNormal, rPw, rRoll, rSelOk, rSelRoll, rSelLabel };
        """
        res = await reg.run(owner, lambda d: run_write_script(d, owner, cfg, tab_id=tab.tab_id, code=script))
        assert res.status == "ok", res
        out = res.script_result
        assert out["rNormal"]["readback"] == "matched"
        assert out["rPw"]["readback"] == "unavailable"
        assert out["rRoll"]["readback"] == "mismatched"
        assert out["rSelOk"]["readback"] == "matched"
        assert out["rSelRoll"]["readback"] == "mismatched"
        assert out["rSelLabel"]["readback"] == "matched"
        # A09: negative selectValue rejections halt subsequent writes; run each in its own script.
        res_dup = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=tab.tab_id, code='return await (await tab.one("#sel-dup")).selectValue("x");'
            ),
        )
        assert res_dup.status == "error" and "ambiguous" in res_dup.stop_reason
        assert [(a.op, a.dispatch) for a in res_dup.actions] == [("node.selectValue", "not_sent")]
        res_miss = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code='return await (await tab.one("#sel-normal")).selectValue("Alpha");',
            ),
        )
        assert res_miss.status == "error" and "not_found" in res_miss.stop_reason
        assert [(a.op, a.dispatch) for a in res_miss.actions] == [("node.selectValue", "not_sent")]
        by_op = [(a.op, a.dispatch, a.readback) for a in res.actions]
        assert ("node.fill", "acknowledged", "matched") in by_op
        assert ("node.fill", "acknowledged", "unavailable") in by_op
        assert ("node.fill", "acknowledged", "mismatched") in by_op
        assert ("node.selectValue", "acknowledged", "mismatched") in by_op

        res_ce = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code='await (await tab.one("#ce")).fill("DESTROY"); return true;',
            ),
        )
        assert res_ce.status == "error", res_ce
        assert "Focus did not land" in res_ce.stop_reason
        assert [(a.op, a.dispatch) for a in res_ce.actions] == [("node.fill", "not_sent")]
        nested = await reg.run(
            owner,
            lambda d: run_query_script(
                d, owner, cfg, tab_id=tab.tab_id, code='return await (await tab.one("#nested")).value();'
            ),
        )
        assert nested.script_result == "keep"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_b06_chained_dialogs_and_j06_authoritative_actions_real_chrome(tmp_path: Path) -> None:
    page = b"""<!doctype html><title>Dialog & Receipt</title><body>
      <button id="dlg-btn" type="button">Open Chain</button>
      <div id="dlg-out"></div>
      <button id="act-btn" type="button">Count</button>
      <div id="act-cnt">0</div>
      <script>
        document.getElementById("dlg-btn").addEventListener("click", () => {
          alert("step-1");
          const ok = confirm("step-2");
          const txt = prompt("step-3", "def");
          document.getElementById("dlg-out").textContent = `${ok}:${txt}`;
        });
        let n = 0;
        document.getElementById("act-btn").addEventListener("click", () => {
          n += 1;
          document.getElementById("act-cnt").textContent = String(n);
        });
      </script>
    </body>"""
    srv, thread, origin = _start_server({"/d": page})
    cfg = _cfg(tmp_path / "b06", write_origins=frozenset({origin}))
    owner = resolve_owner("g3-b06", "turn", "inv-b06", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/d"), lazy_start=True)

        # J06 / T05: Script throws after click; receipt STILL preserves acknowledged action!
        r_throw = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code='await (await tab.one("#act-btn")).click(); throw new Error("boom");',
            ),
        )
        assert r_throw.status == "error"
        assert r_throw.partial is True
        assert any(a.op == "node.click" and a.dispatch == "acknowledged" for a in r_throw.actions)
        r_cnt = await reg.run(
            owner,
            lambda d: run_query_script(
                d, owner, cfg, tab_id=tab.tab_id, code='return await (await tab.one("#act-cnt")).text();'
            ),
        )
        assert r_cnt.script_result == "1"

        # B06: Chained alert -> confirm -> prompt handled cleanly without hanging.
        r_open_dlg = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code='return await (await tab.one("#dlg-btn")).click();',
            ),
        )
        assert r_open_dlg.status == "ok" and r_open_dlg.script_result["dialogOpened"] is True
        r_chain = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                const d1 = await tab.dialog();
                await tab.respondDialog(true);
                const d2 = await tab.dialog();
                await tab.respondDialog(true);
                const d3 = await tab.dialog();
                await tab.respondDialog(true, "OK-42");
                const out = await (await tab.one("#dlg-out")).text();
                return { d1: d1.message, d2: d2.message, d3: d3.message, out };
                """,
            ),
        )
        assert r_chain.status == "ok", r_chain
        assert r_chain.script_result == {"d1": "step-1", "d2": "step-2", "d3": "step-3", "out": "true:OK-42"}
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@pytest.mark.asyncio
async def test_broker_enforces_max_writes_16_and_origin_change_halt() -> None:
    calls: list[int] = []
    cur_url = "http://127.0.0.1:8000/a"

    class _FakeDriver:
        is_open = True
        is_tainted = False
        exit_confirmed = False

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache()

        async def list_tabs(self) -> list[TabSummary]:
            return [TabSummary("tab-1", cur_url, "T", True, 1)]

        async def tab_info(self, tab_id: str) -> TabSummary:
            return TabSummary(tab_id, cur_url, "T", True, 1)

        async def read_tab_title(self, tab_id: str) -> str:
            return "T"

        async def get_dialog(self, tab_id: str) -> dict[str, Any] | None:
            return None

        async def eval_dom_op(self, tab_id: str, **kwargs: Any) -> dict[str, Any]:
            return {"ok": True, "value": {"handle": 1}}

        async def click_node(self, tab_id: str, *, seq: int, **kwargs: Any) -> tuple[ActionRecord, dict[str, Any]]:
            calls.append(seq)
            return ActionRecord(seq, "node.click", "acknowledged"), {"clicked": True}

        async def screenshot(self, tab_id: str) -> ScreenshotOutcome:
            return ScreenshotOutcome("", b"", 0, 0)

    # 16 writes succeed; 17th is blocked with call_limit_exceeded and zero driver call.
    broker = RunBroker(
        driver=_FakeDriver(),  # type: ignore[arg-type]
        owner_key=("s", "b"),
        run_id="r-cap",
        tab_id="tab-1",
        doc_epoch=1,
        readonly=False,
        max_writes=16,
        initial_origin="http://127.0.0.1:8000",
        initial_tab_ids=frozenset({"tab-1"}),
    )
    await broker.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r-cap", "seq": 1, "method": "tab.one", "handle": None, "args": {"css": "#b"}}
    )
    for seq in range(2, 18):
        await broker.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r-cap", "seq": seq, "method": "node.click", "handle": 1, "args": {}}
        )
    assert len(calls) == 16
    with pytest.raises(BrowserError) as cap_exc:
        await broker.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r-cap", "seq": 18, "method": "node.click", "handle": 1, "args": {}}
        )
    assert cap_exc.value.code == "call_limit_exceeded"
    assert len(calls) == 16

    # Origin change halts next write with policy_denied and zero driver call.
    calls.clear()
    cur_url = "http://127.0.0.1:8000/a"
    broker2 = RunBroker(
        driver=_FakeDriver(),  # type: ignore[arg-type]
        owner_key=("s", "b"),
        run_id="r-orig",
        tab_id="tab-1",
        doc_epoch=1,
        readonly=False,
        max_writes=16,
        initial_origin="http://127.0.0.1:8000",
        initial_tab_ids=frozenset({"tab-1"}),
    )
    await broker2.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r-orig", "seq": 1, "method": "tab.one", "handle": None, "args": {"css": "#b"}}
    )
    await broker2.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r-orig", "seq": 2, "method": "node.click", "handle": 1, "args": {}}
    )
    cur_url = "http://127.0.0.1:9999/evil"
    with pytest.raises(BrowserError) as orig_exc:
        await broker2.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r-orig", "seq": 3, "method": "node.click", "handle": 1, "args": {}}
        )
    assert orig_exc.value.code == "policy_denied"
    assert calls == [2]


@WIN32_ONLY
@pytest.mark.asyncio
async def test_t05_server_drop_single_post_zero_replay_real_chrome(tmp_path: Path) -> None:
    scripts_root = PLUGIN_ROOT / "scripts"
    if str(scripts_root) not in sys.path:
        sys.path.insert(0, str(scripts_root))
    import testbed as tb_mod

    with tb_mod.TestbedServer(seed=1, run_token="T05DROP") as tb:
        cfg = _cfg(tmp_path / "t05", write_origins=frozenset({tb.origin}))
        owner = resolve_owner("g3-t05", "turn", "inv-t05", cfg)
        reg = BrowserRegistry(config=cfg)
        try:
            tab = await reg.run(owner, lambda d: d.open_tab(tb.url("/l1-form?mode=drop")), lazy_start=True)
            res = await reg.run(
                owner,
                lambda d: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tab.tab_id,
                    code="""
                    await (await tab.one("#full-name")).fill("Ada Lovelace");
                    await (await tab.one("#start-date")).fill("2026-12-01");
                    await (await tab.one("#priority")).fill("4");
                    await (await tab.one("#department")).selectValue("Research");
                    await (await tab.one("input[name='region'][value='Europe']")).click();
                    await (await tab.one("#notes")).fill("Priority onboarding batch");
                    await (await tab.one("#submit-btn")).click();
                    await tab.respondDialog(true);
                    return true;
                    """,
                ),
            )
            assert res.status == "ok", res
            await asyncio.sleep(0.35)
            snap = tb.state.snapshot()
            assert len(snap["l1_drop_submissions"]) == 1
            assert len(snap["l1_submissions"]) == 0
        finally:
            await reg.close(owner.key)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_new_tab_opened_halts_subsequent_write_real_chrome(tmp_path: Path) -> None:
    page = b"""<!doctype html><title>Opener</title><body>
      <a id="pop" href="/p2" target="_blank">Open Popup</a>
      <button id="after" type="button">After</button>
      <div id="cnt">0</div>
      <script>
        let n = 0;
        document.getElementById("after").addEventListener("click", () => {
          n += 1; document.getElementById("cnt").textContent = String(n);
        });
      </script>
    </body>"""
    p2 = b"<!doctype html><title>Popup</title><h1>Second Tab</h1>"
    srv, thread, origin = _start_server({"/opener": page, "/p2": p2})
    cfg = _cfg(tmp_path / "newtab", write_origins=frozenset({origin}))
    owner = resolve_owner("g3-newtab", "turn", "inv-newtab", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/opener"), lazy_start=True)
        res = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                await (await tab.one("#pop")).click();
                for (let i = 0; i < 40; i++) {
                  const tabs = await browser.tabs();
                  if (tabs.length >= 2) break;
                }
                await (await tab.one("#after")).click();
                return "should_not_reach";
                """,
            ),
        )
        assert res.status == "error"
        assert "New tab(s) opened" in res.stop_reason or "write_halted" in res.stop_reason
        cnt = await reg.run(
            owner,
            lambda d: run_query_script(
                d, owner, cfg, tab_id=tab.tab_id, code='return await (await tab.one("#cnt")).text();'
            ),
        )
        assert cnt.script_result == "0"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_write_gibberish_invariance_real_chrome(tmp_path: Path) -> None:
    en = b"""<!doctype html><title>Form</title><body>
      <input id="f" type="text">
      <select id="s"><option value="a">Alpha</option><option value="b">Beta</option></select>
      <button id="go" type="button">Submit Order</button>
    </body>"""
    gib = b"""<!doctype html><title>Q9Z2</title><body>
      <input id="f" type="text">
      <select id="s"><option value="a">K1X</option><option value="b">M7R</option></select>
      <button id="go" type="button">Z8P</button>
    </body>"""
    srv, thread, origin = _start_server({"/en": en, "/gib": gib})
    cfg = _cfg(tmp_path / "wgib", write_origins=frozenset({origin}))
    owner = resolve_owner("g3-wgib", "turn", "inv-wgib", cfg)
    reg = BrowserRegistry(config=cfg)
    script = """
    await (await tab.one("#f")).fill("val-123");
    await (await tab.one("#s")).selectValue("b");
    await (await tab.one("#go")).click();
    return true;
    """
    try:
        t_en = await reg.run(owner, lambda d: d.open_tab(f"{origin}/en"), lazy_start=True)
        r_en = await reg.run(owner, lambda d: run_write_script(d, owner, cfg, tab_id=t_en.tab_id, code=script))
        t_gib = await reg.run(owner, lambda d: d.open_tab(f"{origin}/gib"), lazy_start=True)
        r_gib = await reg.run(owner, lambda d: run_write_script(d, owner, cfg, tab_id=t_gib.tab_id, code=script))
        assert r_en.status == "ok" and r_gib.status == "ok", (r_en, r_gib)
        assert [(a.op, a.dispatch, a.readback) for a in r_en.actions] == [
            (a.op, a.dispatch, a.readback) for a in r_gib.actions
        ]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_mousedown_sync_alert_returns_without_2s_stall_real_chrome(tmp_path: Path) -> None:
    import time

    page = b"""<!doctype html><title>Early Alert</title><body>
      <button id="early" type="button">Press Me</button>
      <script>
        document.getElementById("early").addEventListener("mousedown", () => {
          alert("early-mousedown");
        });
      </script>
    </body>"""
    srv, thread, origin = _start_server({"/early": page})
    cfg = _cfg(tmp_path / "early", write_origins=frozenset({origin}))
    owner = resolve_owner("g3-early", "turn", "inv-early", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/early"), lazy_start=True)
        t0 = time.monotonic()
        r_click = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=tab.tab_id, code='return await (await tab.one("#early")).click();'
            ),
        )
        elapsed = time.monotonic() - t0
        assert r_click.status == "error", r_click
        assert "dialog_open" in r_click.stop_reason
        assert any(a.dispatch == "unknown" for a in r_click.actions), r_click.actions
        assert elapsed < 1.5, f"mousedown alert stalled for {elapsed:.2f}s (expected < 1.5s)"
        st_after = reg.peek_state(owner.key)
        assert st_after is not None and st_after.open_tabs == ()
        assert st_after.unknown_actions
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
