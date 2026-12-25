# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Three-control regression gates for Browser Use v0.3 handle, visibility, fill, label, close, and Escape invariants."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
import yaml

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from chrys.extensions import ToolContext, TurnContext
from icode_browser_use.adapter import BrowserSessionRuntime, browser_close, browser_state
from icode_browser_use.broker import PROTOCOL_VERSION, RunBroker
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import BrowserError, BrowserStateCache, TabSummary
from icode_browser_use.runner import run_query_script, run_write_script
from icode_browser_use.runtime import BrowserRegistry

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Real Chrome + AppContainer gate requires win32")


def _start_server() -> tuple[ThreadingHTTPServer, threading.Thread, str, dict[str, bytes]]:
    pages: dict[str, bytes] = {}

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            del format, args

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            data = pages.get(path, b"")
            self.send_response(HTTPStatus.OK if path in pages else HTTPStatus.NOT_FOUND)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, thread, f"http://127.0.0.1:{srv.server_port}", pages


def _stop_server(srv: ThreadingHTTPServer, thread: threading.Thread) -> None:
    srv.shutdown()
    srv.server_close()
    thread.join(timeout=3.0)


def _cfg(shot_dir: Path, *, origin: str) -> BrowserConfig:
    return BrowserConfig(
        headless=True,
        allow_private_origins=False,
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(shot_dir),
        op_timeout=20.0,
        start_timeout=20.0,
        close_timeout=6.0,
    )


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>Review-{name}</title><body>{body}</body>".encode()
    return path


# ---------------------------------------------------------------------------
# Item 1 (P1): Handle stability across readonly metadata queries & non-reuse
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_r1_broker_rejects_reused_handle_component() -> None:
    class _ReusingDriver:
        is_open = True
        is_tainted = False
        exit_confirmed = False

        async def tab_info(self, tab_id: str) -> TabSummary:
            return TabSummary(tab_id, "http://127.0.0.1/", "T", True, 1)

        async def eval_dom_op(
            self, tab_id: str, *, run_id: str, doc_epoch: int, op: str, payload: dict[str, Any]
        ) -> dict[str, Any]:
            del tab_id, run_id, doc_epoch, payload
            if op == "one":
                return {"ok": True, "value": {"handle": 1}}
            if op == "queryAll":
                return {"ok": True, "value": {"handles": [1, 2], "total": 2, "complete": True}}
            raise AssertionError(f"Unexpected op: {op}")

    broker = RunBroker(
        driver=_ReusingDriver(),  # type: ignore[arg-type]
        owner_key=("s", "b"),
        run_id="r-dup",
        tab_id="tab-1",
        doc_epoch=1,
        readonly=True,
    )
    first = await broker.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r-dup", "seq": 1, "method": "tab.one", "handle": None, "args": {"css": "#a"}}
    )
    assert first == {"handle": 1}
    with pytest.raises(BrowserError) as exc_one:
        await broker.handle_call_frame(
            {
                "v": PROTOCOL_VERSION,
                "run": "r-dup",
                "seq": 2,
                "method": "tab.one",
                "handle": None,
                "args": {"css": "#b"},
            }
        )
    assert exc_one.value.code == "protocol_error"
    with pytest.raises(BrowserError) as exc_all:
        await broker.handle_call_frame(
            {
                "v": PROTOCOL_VERSION,
                "run": "r-dup",
                "seq": 3,
                "method": "tab.queryAll",
                "handle": None,
                "args": {"css": "button"},
            }
        )
    assert exc_all.value.code == "protocol_error"


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r1_readonly_metadata_preserves_handles_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r1", origin=origin)
    owner = resolve_owner("rev-r1", "turn", "inv-r1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<button id="a" type="button">Save</button>'
            '<button id="b" type="button">Cancel</button>'
            '<div id="log"></div>'
            "<script>"
            "const log = document.getElementById('log');"
            "document.getElementById('a').addEventListener('click', () => { log.textContent += 'Save;'; });"
            "document.getElementById('b').addEventListener('click', () => { log.textContent += 'Cancel;'; });"
            "</script>"
        )
        path = _set_page(pages, "r1", html)
        for label, mid_call in [
            ("title", "await tab.title();"),
            ("snapshot", "await tab.snapshot({ limit: 20 });"),
            ("waitFor", "await tab.waitFor('#a', { state: 'visible', timeoutMs: 500 });"),
            ("tabs", "await browser.tabs();"),
            ("url_control", "await tab.url();"),
        ]:
            tab = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            res = await reg.run(
                owner,
                lambda d, tid=tab.tab_id, mid=mid_call: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        "const a = await tab.one('#a');"
                        f"{mid}"
                        "const b = await tab.one('#b');"
                        "const aText = await a.text();"
                        "const bText = await b.text();"
                        "const clickRes = await a.click();"
                        "const clicked = await (await tab.one('#log')).text();"
                        "return { aText, bText, clickRes, clicked };"
                    ),
                ),
            )
            assert res.status == "ok", f"{label}: {res}"
            assert res.script_result["aText"] == "Save", f"{label}: {res.script_result}"
            assert res.script_result["bText"] == "Cancel", f"{label}: {res.script_result}"
            assert res.script_result["clickRes"]["clicked"] is True, f"{label}: {res.script_result}"
            assert res.script_result["clicked"] == "Save;", f"{label}: wrong click target {res.script_result}"
            assert [(a.op, a.dispatch) for a in res.actions] == [("node.click", "acknowledged")]

        # Cross-run non-reuse: new run allocates strictly increasing handles; old handle fails stale_node.
        tab = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        op1 = await reg.run(
            owner,
            lambda d, tid=tab.tab_id, ep=tab.doc_epoch: d.eval_dom_op(
                tid, run_id="run-1", doc_epoch=ep, op="one", payload={"scope": None, "css": "#a"}
            ),
        )
        op2 = await reg.run(
            owner,
            lambda d, tid=tab.tab_id, ep=tab.doc_epoch: d.eval_dom_op(
                tid, run_id="run-2", doc_epoch=ep, op="one", payload={"scope": None, "css": "#b"}
            ),
        )
        h1 = op1["value"]["handle"]
        h2 = op2["value"]["handle"]
        assert h2 > h1
        with pytest.raises(BrowserError) as exc_stale:
            await reg.run(
                owner,
                lambda d, tid=tab.tab_id, ep=tab.doc_epoch, old_h=h1: d.eval_dom_op(
                    tid,
                    run_id="run-2",
                    doc_epoch=ep,
                    op="nodeRead",
                    payload={"handle": old_h, "readOp": "text", "arg": {}},
                ),
            )
        assert exc_stale.value.code == "stale_node"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Item 2 (P1): fill() re-checks form/name/type immediately before native setter
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r2_fill_ownership_guard_before_setter_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r2", origin=origin)
    owner = resolve_owner("rev-r2", "turn", "inv-r2", cfg)
    reg = BrowserRegistry(config=cfg)
    try:

        def _page(onfocus_js: str) -> str:
            return (
                '<form id="first"><input id="s" form="first" name="price" type="text" value="10"></form>'
                '<form id="second"></form>'
                '<div id="events"></div>'
                "<script>"
                "const s = document.getElementById('s');"
                "const ev = document.getElementById('events');"
                "s.addEventListener('input', () => { ev.textContent += 'input;'; });"
                "s.addEventListener('change', () => { ev.textContent += 'change;'; });"
                f"s.onfocus = () => {{ {onfocus_js} }};"
                "window.__dump = () => ({"
                "  f1: Object.fromEntries(new FormData(document.getElementById('first'))),"
                "  f2: Object.fromEntries(new FormData(document.getElementById('second'))),"
                "  val: s.value,"
                "  ev: ev.textContent"
                "});"
                "</script>"
            )

        # 1. Stable positive + 2. Benign perturbation (unrelated class/data-* mutation on focus timer).
        for name, js in [
            ("stable", ""),
            (
                "benign_attr",
                "queueMicrotask(() => setTimeout(() => { s.className = 'active'; s.dataset.k = '1'; }, 0));",
            ),
        ]:
            p = _set_page(pages, f"r2-{name}", _page(js))
            tab = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)
            res = await reg.run(
                owner,
                lambda d, tid=tab.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#s')).fill('11');"
                ),
            )
            assert res.status == "ok", f"{name}: {res}"
            assert res.script_result == {"filled": True, "readback": "matched"}
            assert [(a.op, a.dispatch, a.readback) for a in res.actions] == [("node.fill", "acknowledged", "matched")]
            ev_text = await reg.run(
                owner,
                lambda d, tid=tab.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#events')).text();"
                ),
            )
            assert ev_text.script_result == "input;change;"

        # 3. Target negatives: async onfocus mutating form, name, or type before applyFill.
        for name, mutate_js in [
            ("async_form", "s.setAttribute('form', 'second')"),
            ("async_name", "s.setAttribute('name', 'coupon')"),
            ("async_type", "s.setAttribute('type', 'number')"),
        ]:
            p = _set_page(
                pages,
                f"r2-{name}",
                _page(f"queueMicrotask(() => setTimeout(() => {{ {mutate_js}; }}, 0));"),
            )
            tab = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)
            res = await reg.run(
                owner,
                lambda d, tid=tab.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#s')).fill('11');"
                ),
            )
            assert res.status == "error", f"{name}: expected rejection, got {res}"
            assert [(a.op, a.dispatch) for a in res.actions] == [("node.fill", "not_sent")]
            q = await reg.run(
                owner,
                lambda d, tid=tab.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="return { val: await (await tab.one('#s')).value(), ev: await (await tab.one('#events')).text() };",
                ),
            )
            assert q.script_result == {"val": "10", "ev": ""}, f"{name}: leaked mutation {q.script_result}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Item 3 (P2): Reject direct <option>/<optgroup> click; selectValue() works
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r3_option_click_narrowing_and_select_value_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r3", origin=origin)
    owner = resolve_owner("rev-r3", "turn", "inv-r3", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<form id="f">'
            '<select id="sel" name="price" size="4">'
            '<option value="other" selected>Other</option>'
            '<option id="go" value="10">Buy</option>'
            '<optgroup id="grp" label="More"><option id="opt2" value="20">Twenty</option></optgroup>'
            "</select>"
            "</form>"
            '<div id="aria-opt" role="option" tabindex="0">CustomOption</div>'
            '<div id="ev"></div>'
            "<script>"
            "const go = document.getElementById('go');"
            "const sel = document.getElementById('sel');"
            "const ev = document.getElementById('ev');"
            "go.onmouseenter = () => { go.value = '200'; };"
            "sel.addEventListener('input', () => { ev.textContent += 'in:' + sel.value + ';'; });"
            "sel.addEventListener('change', () => { ev.textContent += 'ch:' + sel.value + ';'; });"
            "document.getElementById('aria-opt').addEventListener('click', () => { ev.textContent += 'aria;'; });"
            "</script>"
        )
        p = _set_page(pages, "r3", html)

        # Target negatives: direct click() on <option> and <optgroup> rejected pre-wire.
        for sel_css in ("#go", "#grp"):
            tab = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)
            res = await reg.run(
                owner,
                lambda d, tid=tab.tab_id, css=sel_css: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('{css}')).click();"
                ),
            )
            assert res.status == "error", f"{sel_css}: {res}"
            assert "unsupported_capability" in res.stop_reason and "selectValue" in res.stop_reason
            assert [(a.op, a.dispatch) for a in res.actions] == [("node.click", "not_sent")]
            chk = await reg.run(
                owner,
                lambda d, tid=tab.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="return { val: await (await tab.one('#sel')).value(), ev: await (await tab.one('#ev')).text() };",
                ),
            )
            assert chk.script_result == {"val": "other", "ev": ""}

        # Stable positive (selectValue) + benign perturbation control (custom ARIA role="option" click).
        tab = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)
        res_ok = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const s = await (await tab.one('#sel')).selectValue('10');"
                    "const a = await (await tab.one('#aria-opt')).click();"
                    "return { s, a, val: await (await tab.one('#sel')).value(), ev: await (await tab.one('#ev')).text() };"
                ),
            ),
        )
        assert res_ok.status == "ok", res_ok
        assert res_ok.script_result["s"] == {"selected": True, "readback": "matched"}
        assert res_ok.script_result["a"]["clicked"] is True
        assert res_ok.script_result["val"] == "10"
        assert res_ok.script_result["ev"] == "in:10;ch:10;aria;"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Items 4, 5, 6 (P2): Native visibility, inherited disabled, >2000 shadow DOM
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r4_r5_r6_visibility_disabled_and_shadow_boundary_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r456", origin=origin)
    owner = resolve_owner("rev-r456", "turn", "inv-r456", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # Item 4: content-visibility:hidden, display:none subtree, display:contents visible child, overflow:hidden & opacity:0 controls.
        hidden_btns = "".join(f"<button id='old-{i}'>Old {i}</button>" for i in range(85))
        html_r4 = (
            '<div style="content-visibility:hidden"><input id="cv-q" value="1"><button id="cv-b">CV</button></div>'
            f'<div style="display:none">{hidden_btns}</div>'
            '<div style="display:contents"><button id="dc-btn">ContentsChild</button></div>'
            '<div style="overflow:hidden;width:24px;height:18px"><button id="ov-btn">Clipped</button></div>'
            '<input id="op0" type="checkbox" style="opacity:0;width:20px;height:20px">'
            '<button id="cont">Continue</button>'
        )
        p4 = _set_page(pages, "r4", html_r4)
        t4 = await reg.run(owner, lambda d, path=p4: d.open_tab(origin + path), lazy_start=True)
        q4 = await reg.run(
            owner,
            lambda d, tid=t4.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "return {"
                    "  cvVis: (await tab.waitFor('#cv-q', { state: 'visible', timeoutMs: 150 })).ready,"
                    "  cvEn: (await tab.waitFor('#cv-q', { state: 'enabled', timeoutMs: 150 })).ready,"
                    "  cvEd: (await tab.waitFor('#cv-q', { state: 'editable', timeoutMs: 150 })).ready,"
                    "  cvBtn: (await tab.waitFor('#cv-b', { state: 'visible', timeoutMs: 150 })).ready,"
                    "  cvAtt: (await tab.waitFor('#cv-q', { state: 'attached', timeoutMs: 150 })).ready,"
                    "  dcVis: (await tab.waitFor('#dc-btn', { state: 'visible', timeoutMs: 200 })).ready,"
                    "  contVis: (await tab.waitFor('#cont', { state: 'visible', timeoutMs: 200 })).ready,"
                    "  snap: await tab.snapshot({ limit: 80 })"
                    "};"
                ),
            ),
        )
        assert q4.status == "ok", q4
        r4 = q4.script_result
        assert (r4["cvVis"], r4["cvEn"], r4["cvEd"], r4["cvBtn"]) == (False, False, False, False)
        assert (r4["cvAtt"], r4["dcVis"], r4["contVis"]) == (True, True, True)
        snap_ids = {item["id"] for item in r4["snap"]["items"] if item["id"]}
        assert r4["snap"]["complete"] is True
        assert {"cont", "dc-btn", "ov-btn", "op0"}.issubset(snap_ids)
        assert "cv-q" not in snap_ids and "cv-b" not in snap_ids and "old-0" not in snap_ids

        # Item 5: <fieldset disabled> + first <legend> exception vs second <legend> and direct disabled.
        html_r5 = (
            "<fieldset disabled>"
            '<legend><button id="first-legend">LegendOK</button></legend>'
            '<legend><button id="second-legend">SecondDisabled</button></legend>'
            '<button id="fs-btn">Pay</button>'
            "</fieldset>"
            '<button id="direct-dis" disabled>Direct</button>'
            '<button id="live-btn">Live</button>'
        )
        p5 = _set_page(pages, "r5", html_r5)
        t5 = await reg.run(owner, lambda d, path=p5: d.open_tab(origin + path, tab_id=t4.tab_id))
        q5 = await reg.run(
            owner,
            lambda d, tid=t5.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const snap = await tab.snapshot({ limit: 40 });"
                    "const byId = Object.fromEntries(snap.items.filter(x => x.id).map(x => [x.id, x.disabled]));"
                    "return {"
                    "  byId,"
                    "  fsEn: (await tab.waitFor('#fs-btn', { state: 'enabled', timeoutMs: 150 })).ready,"
                    "  firstEn: (await tab.waitFor('#first-legend', { state: 'enabled', timeoutMs: 150 })).ready,"
                    "  secondEn: (await tab.waitFor('#second-legend', { state: 'enabled', timeoutMs: 150 })).ready,"
                    "  liveEn: (await tab.waitFor('#live-btn', { state: 'enabled', timeoutMs: 150 })).ready"
                    "};"
                ),
            ),
        )
        assert q5.status == "ok", q5
        r5 = q5.script_result
        assert r5["byId"]["fs-btn"] is True and r5["fsEn"] is False
        assert r5["byId"]["second-legend"] is True and r5["secondEn"] is False
        assert r5["byId"]["direct-dis"] is True
        assert r5["byId"]["first-legend"] is False and r5["firstEn"] is True
        assert r5["byId"]["live-btn"] is False and r5["liveEn"] is True

        # Item 6: open Shadow DOM at 2,000 / 2,001 / 2,200 boundary + plain 2,200-div control.
        for count, attach_shadow in [(1997, True), (2000, True), (2001, True), (2200, True), (2200, False)]:
            divs = "<div></div>" * count
            shadow_js = (
                "const r = document.getElementById('host').attachShadow({mode:'open'});"
                "const b = document.createElement('button'); b.textContent = 'Pay'; r.appendChild(b);"
                if attach_shadow
                else ""
            )
            html_r6 = f'{divs}<div id="host"></div><button id="vis">Visible</button><script>{shadow_js}</script>'
            p6 = _set_page(pages, f"r6-{count}-{int(attach_shadow)}", html_r6)
            t6 = await reg.run(owner, lambda d, path=p6: d.open_tab(origin + path, tab_id=t4.tab_id))
            q6 = await reg.run(
                owner,
                lambda d, tid=t6.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await tab.snapshot({ limit: 40 });"
                ),
            )
            assert q6.status == "ok", f"{count}/{attach_shadow}: {q6}"
            assert q6.script_result["hasShadowRoots"] is attach_shadow, f"{count}/{attach_shadow}: {q6.script_result}"
            assert q6.script_result["complete"] is True
            assert any(item["id"] == "vis" for item in q6.script_result["items"])
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Item 7 (P2): <label> center hitting its associated control vs unrelated ctrl
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r7_label_center_hits_associated_control_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r7", origin=origin)
    owner = resolve_owner("rev-r7", "turn", "inv-r7", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<label id="go" style="position:absolute;left:100px;top:100px;width:200px;height:50px">'
            '<input id="c" type="checkbox" style="position:absolute;left:85px;top:10px;width:30px;height:30px;margin:0">'
            "Pick</label>"
            '<label id="bad-btn-lbl" style="position:absolute;left:100px;top:180px;width:200px;height:50px">'
            '<input id="c2" type="checkbox" style="position:absolute;left:4px;top:10px;width:20px;height:20px;margin:0">'
            '<button id="unrelated" type="button" style="position:absolute;left:85px;top:10px;width:30px;height:30px;margin:0">X</button>'
            "Bad</label>"
            '<label id="bad-for-lbl" for="other-c" style="position:absolute;left:100px;top:260px;width:200px;height:50px">'
            '<input id="wrong-c" type="checkbox" style="position:absolute;left:85px;top:10px;width:30px;height:30px;margin:0">'
            "Mismatch</label>"
            '<input id="other-c" type="checkbox" style="position:absolute;left:400px;top:260px">'
            '<label id="bad-overlay-lbl" style="position:absolute;left:100px;top:340px;width:200px;height:50px">'
            '<input id="c3" type="checkbox" style="position:absolute;left:4px;top:10px;width:20px;height:20px;margin:0">Overlay</label>'
            '<button id="overlay-btn" type="button" style="position:absolute;left:185px;top:350px;width:30px;height:30px;margin:0">O</button>'
            '<div id="unrel-cnt">0</div>'
            "<script>"
            "let u = 0;"
            "document.getElementById('unrelated').addEventListener('click', () => { u += 1; document.getElementById('unrel-cnt').textContent = String(u); });"
            "document.getElementById('overlay-btn').addEventListener('click', () => { u += 1; document.getElementById('unrel-cnt').textContent = String(u); });"
            "</script>"
        )
        p = _set_page(pages, "r7", html)
        tab = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)

        # Stable positive: label center hits its own associated checkbox -> allowed and checks #c.
        ok = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const r = await (await tab.one('#go')).click();"
                    "return { r, checked: await (await tab.one('#c')).checked() };"
                ),
            ),
        )
        assert ok.status == "ok", ok
        assert ok.script_result == {"r": {"clicked": True, "dialogOpened": False}, "checked": True}

        # Target negative 1: label center hits unrelated nested <button> -> obscured (not_sent).
        neg1 = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#bad-btn-lbl')).click();"
            ),
        )
        assert neg1.status == "error" and "obscured" in neg1.stop_reason
        assert [(a.op, a.dispatch) for a in neg1.actions] == [("node.click", "not_sent")]

        # Target negative 2: label with for="other-c" hits unassociated #wrong-c at center -> obscured (not_sent).
        neg2 = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#bad-for-lbl')).click();"
            ),
        )
        assert neg2.status == "error" and "obscured" in neg2.stop_reason
        assert [(a.op, a.dispatch) for a in neg2.actions] == [("node.click", "not_sent")]

        # Target negative 3: external unrelated button overlays label center -> obscured (not_sent).
        neg3 = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#bad-overlay-lbl')).click();"
            ),
        )
        assert neg3.status == "error" and "obscured" in neg3.stop_reason
        assert [(a.op, a.dispatch) for a in neg3.actions] == [("node.click", "not_sent")]

        q = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "return {"
                    "  u: await (await tab.one('#unrel-cnt')).text(),"
                    "  c2: await (await tab.one('#c2')).checked(),"
                    "  c3: await (await tab.one('#c3')).checked(),"
                    "  wrong: await (await tab.one('#wrong-c')).checked(),"
                    "  other: await (await tab.one('#other-c')).checked()"
                    "};"
                ),
            ),
        )
        assert q.script_result == {"u": "0", "c2": False, "c3": False, "wrong": False, "other": False}
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Item 8 (P2) & Item 9 (P3): Unconfirmed close reporting & dead setting removal
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_r8_unconfirmed_browser_close_and_state_cache_component(tmp_path: Path) -> None:
    class _StubbornDriver:
        def __init__(self, *, allow_exit_on_call: int) -> None:
            self._open = False
            self._close_calls = 0
            self._allow_exit_on_call = allow_exit_on_call

        @property
        def is_open(self) -> bool:
            return self._open

        @property
        def is_tainted(self) -> bool:
            return False

        @property
        def exit_confirmed(self) -> bool:
            return not self._open

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(open_tabs=(TabSummary("tab-1", "http://127.0.0.1/", "T", True, 1),))

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        async def start(self) -> None:
            self._open = True

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            self._close_calls += 1
            if self._close_calls >= self._allow_exit_on_call:
                self._open = False

        def terminate_sync(self) -> None:
            if self._close_calls >= self._allow_exit_on_call:
                self._open = False

    # 1. Target negative: exit remains unconfirmed -> closed=False, warning present, state cache never claims idle.
    rt = BrowserSessionRuntime(BrowserConfig())
    driver = _StubbornDriver(allow_exit_on_call=2)
    rt.registry.configure(factory=lambda owner, cfg: driver)  # type: ignore[arg-type,return-value]
    ctx = ToolContext.for_testing(
        tmp_path, session_id="s-r8", binding_id="b-r8", invocation_type="turn", invocation_id="inv-1", runtime=rt
    )
    tctx = TurnContext.for_testing(tmp_path, session_id="s-r8", binding_id="b-r8", runtime=rt)
    owner = resolve_owner("s-r8", "turn", "inv-1", BrowserConfig(), binding_id="b-r8")
    await rt.registry.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)

    res1 = json.loads(await browser_close(ctx))
    assert res1["closed"] is False
    assert res1["quota_active"] == 1
    assert "Unconfirmed browser exit" in res1["cleanup_warning"]

    state1 = await browser_state(tctx)
    assert "close unconfirmed" in state1
    assert "Unconfirmed browser exit" in state1
    assert "idle (no open browser)" not in state1

    # 2. Recovery / confirmed control: once exit confirms, closed=True, quota=0, state cleanly returns idle.
    res2 = json.loads(await browser_close(ctx))
    assert res2 == {"closed": True, "quota_active": 0}
    state2 = await browser_state(tctx)
    assert state2 == "Browser state (cached): idle (no open browser)."


def test_r9_manifest_no_dead_inline_screenshots_setting() -> None:
    manifest = yaml.safe_load((BUNDLE_ROOT / "icode.plugin.yaml").read_text(encoding="utf-8"))
    assert "inline_screenshots" not in (manifest.get("settings") or {})
    ext = manifest["components"]["extension/browser"]
    assert "inline_screenshots" not in (ext.get("settings") or [])


# ---------------------------------------------------------------------------
# Item 10 (Option A): Escape same-document focus restore on native <dialog>
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r10_escape_native_dialog_and_boundaries_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r10", origin=origin)
    owner = resolve_owner("rev-r10", "turn", "inv-r10", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Stable positive: Escape inside native <dialog> closes dialog, restores focus to opener in same doc,
        # delivers both keydown & keyup, keeps instance clean & reusable.
        html_dlg = (
            '<button id="opener" type="button">Open</button>'
            '<input id="plain" type="text" value="ok">'
            '<dialog id="dlg"><input id="dlg-in" type="text" value="hi"></dialog>'
            '<div id="ev"></div><div id="state"></div>'
            "<script>"
            "const ev = document.getElementById('ev');"
            "const st = document.getElementById('state');"
            "const opener = document.getElementById('opener');"
            "const dlg = document.getElementById('dlg');"
            "document.addEventListener('keydown', (e) => { if (e.key === 'Escape') ev.textContent += 'kd;'; }, true);"
            "document.addEventListener('keyup', (e) => {"
            "  if (e.key === 'Escape') {"
            "    ev.textContent += 'ku;';"
            "    st.textContent = String(dlg.open) + ':' + (document.activeElement ? document.activeElement.id : '');"
            "  }"
            "}, true);"
            "opener.focus();"
            "dlg.showModal();"
            "document.getElementById('dlg-in').focus();"
            "</script>"
        )
        p_dlg = _set_page(pages, "r10-dlg", html_dlg)
        t_dlg = await reg.run(owner, lambda d, path=p_dlg: d.open_tab(origin + path), lazy_start=True)
        r_dlg = await reg.run(
            owner,
            lambda d, tid=t_dlg.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const pr = await (await tab.one('#dlg-in')).press('Escape');"
                    "const evAfter = await (await tab.one('#ev')).text();"
                    "const stAfter = await (await tab.one('#state')).text();"
                    "const plainPr = await (await tab.one('#plain')).press('Escape');"
                    "return { pr, evAfter, stAfter, plainPr };"
                ),
            ),
        )
        assert r_dlg.status == "ok", r_dlg
        assert r_dlg.script_result["pr"] == {"pressed": "Escape", "dialogOpened": False}
        assert r_dlg.script_result["evAfter"] == "kd;ku;"
        assert r_dlg.script_result["stAfter"] == "false:opener"
        assert r_dlg.script_result["plainPr"] == {"pressed": "Escape", "dialogOpened": False}
        assert [(a.op, a.dispatch) for a in r_dlg.actions] == [
            ("node.press", "acknowledged"),
            ("node.press", "acknowledged"),
        ]
        # Instance remains clean and usable after Escape closes dialog.
        q_alive = await reg.run(
            owner,
            lambda d, tid=t_dlg.tab_id: run_query_script(d, owner, cfg, tab_id=tid, code="return await tab.title();"),
        )
        assert q_alive.status == "ok" and q_alive.script_result == "Review-r10-dlg"

        # 2. Target negative A: Escape keydown shifts focus into child <iframe> -> keyUp suppressed, unknown & quarantine.
        _set_page(pages, "r10-child", '<input id="ci" type="text">')
        html_iframe = (
            '<input id="esc-if" type="text">'
            '<iframe id="cf" src="/r10-child"></iframe>'
            '<div id="ev"></div>'
            "<script>"
            "const ev = document.getElementById('ev');"
            "document.addEventListener('keyup', (e) => { if (e.key === 'Escape') ev.textContent += 'ku;'; }, true);"
            "document.getElementById('esc-if').addEventListener('keydown', (e) => {"
            "  if (e.key === 'Escape') {"
            "    const ci = document.getElementById('cf').contentDocument.getElementById('ci');"
            "    if (ci) ci.focus();"
            "  }"
            "});"
            "</script>"
        )
        p_if = _set_page(pages, "r10-if", html_iframe)
        t_if = await reg.run(owner, lambda d, path=p_if: d.open_tab(origin + path), lazy_start=True)
        await asyncio.sleep(0.15)
        r_if = await reg.run(
            owner,
            lambda d, tid=t_if.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#esc-if')).press('Escape');"
            ),
        )
        assert r_if.status == "error", r_if
        assert [(a.op, a.dispatch) for a in r_if.actions] == [("node.press", "unknown")]

        # 3. Target negative B: Escape keydown detaches target node -> keyUp suppressed, unknown & quarantine.
        html_det = (
            '<input id="esc-det" type="text">'
            "<script>"
            "document.getElementById('esc-det').addEventListener('keydown', (e) => {"
            "  if (e.key === 'Escape') e.target.remove();"
            "});"
            "</script>"
        )
        p_det = _set_page(pages, "r10-det", html_det)
        t_det = await reg.run(owner, lambda d, path=p_det: d.open_tab(origin + path), lazy_start=True)
        r_det = await reg.run(
            owner,
            lambda d, tid=t_det.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#esc-det')).press('Escape');"
            ),
        )
        assert r_det.status == "error", r_det
        assert "disconnected" in r_det.stop_reason
        assert [(a.op, a.dispatch) for a in r_det.actions] == [("node.press", "unknown")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
