# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Three-control regression gates for Browser Use v0.3 click/label, press, visibility, and lifecycle invariants."""

from __future__ import annotations

import asyncio
import gc
import json
import sys
import threading
import weakref
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from chrys.extensions import ToolContext, TurnContext
from icode_browser_use.adapter import BrowserSessionRuntime, browser_close, browser_open, browser_state
from icode_browser_use.cdp import launcher as cdp_launcher
from icode_browser_use.cdp.launcher import LaunchResult
from icode_browser_use.driver.chrome import ChromeDriver
from icode_browser_use.driver.tabs import TabRecord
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
    pages[path] = f"<!doctype html><meta charset=utf-8><title>R2-{name}</title><body>{body}</body>".encode()
    return path


# ---------------------------------------------------------------------------
# Class 2 (Item 1): Label pass-through restricted to discrete controls; option hits rejected
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r2_1_label_pass_through_blocks_select_option_and_range_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r2_1", origin=origin)
    owner = resolve_owner("r2-1", "turn", "inv-r2-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<form id="f">'
            '<label id="go-sel" style="position:absolute;left:100px;top:60px;width:200px;height:68px">Price'
            '<select id="s" name="price" size="3" style="position:absolute;left:0;top:0;width:200px;height:68px;margin:0;font-size:18px">'
            '<option value="1" selected>Other</option>'
            '<option id="p" value="10">Buy</option>'
            '<option value="300">Third</option>'
            "</select></label>"
            '<label id="go-range" style="position:absolute;left:100px;top:160px;width:200px;height:40px">Vol'
            '<input id="rng" name="vol" type="range" min="0" max="100" value="5" '
            'style="position:absolute;left:0;top:0;width:200px;height:40px;margin:0"></label>'
            '<label id="go-chk" style="position:absolute;left:100px;top:220px;width:200px;height:50px">'
            '<input id="chk" type="checkbox" style="position:absolute;left:85px;top:10px;width:30px;height:30px;margin:0">'
            "Pick</label>"
            '<label id="go-text" for="s" style="position:absolute;left:100px;top:290px;width:120px;height:30px">SelectLabel</label>'
            "</form>"
            '<div id="ev"></div>'
            "<script>"
            "const s = document.getElementById('s');"
            "const p = document.getElementById('p');"
            "const rng = document.getElementById('rng');"
            "const ev = document.getElementById('ev');"
            "p.onmouseenter = () => { p.value = '200'; };"
            "s.addEventListener('input', () => { ev.textContent += 's-in:' + s.value + ';'; });"
            "rng.addEventListener('input', () => { ev.textContent += 'r-in:' + rng.value + ';'; });"
            "</script>"
        )
        p = _set_page(pages, "label-controls", html)
        tab = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)

        # Target negative 1: <label> center hits <option> inside <select size=3> -> rejected pre-wire, points to selectValue.
        r_sel = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go-sel')).click();"
            ),
        )
        assert r_sel.status == "error", r_sel
        assert "unsupported_capability" in r_sel.stop_reason and "selectValue" in r_sel.stop_reason
        assert [(a.op, a.dispatch) for a in r_sel.actions] == [("node.click", "not_sent")]

        # Target negative 2: direct <select size=3>.click() hitting <option> -> rejected pre-wire.
        r_direct_sel = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#s')).click();"
            ),
        )
        assert r_direct_sel.status == "error", r_direct_sel
        assert "unsupported_capability" in r_direct_sel.stop_reason and "selectValue" in r_direct_sel.stop_reason
        assert [(a.op, a.dispatch) for a in r_direct_sel.actions] == [("node.click", "not_sent")]

        # Target negative 3: <label> center hits <input type="range"> -> rejected pre-wire (not a discrete label control).
        r_rng = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go-range')).click();"
            ),
        )
        assert r_rng.status == "error", r_rng
        assert [(a.op, a.dispatch) for a in r_rng.actions] == [("node.click", "not_sent")]

        # Verify neither select nor range changed.
        q_unchanged = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "return {"
                    "  s: await (await tab.one('#s')).value(),"
                    "  r: await (await tab.one('#rng')).value(),"
                    "  ev: await (await tab.one('#ev')).text()"
                    "};"
                ),
            ),
        )
        assert q_unchanged.script_result == {"s": "1", "r": "5", "ev": ""}

        # Stable positive controls: label center on discrete checkbox succeeds; label text click preserves select value;
        # positive replacements selectValue("10") and range.fill("50") succeed.
        r_ok = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const cClick = await (await tab.one('#go-chk')).click();"
                    "const tClick = await (await tab.one('#go-text')).click();"
                    "const sAfterText = await (await tab.one('#s')).value();"
                    "const selRes = await (await tab.one('#s')).selectValue('10');"
                    "const rngRes = await (await tab.one('#rng')).fill('50');"
                    "return {"
                    "  cClick, tClick, sAfterText, selRes, rngRes,"
                    "  checked: await (await tab.one('#chk')).checked(),"
                    "  sVal: await (await tab.one('#s')).value(),"
                    "  rVal: await (await tab.one('#rng')).value()"
                    "};"
                ),
            ),
        )
        assert r_ok.status == "ok", r_ok
        assert r_ok.script_result["cClick"]["clicked"] is True
        assert r_ok.script_result["tClick"]["clicked"] is True
        assert r_ok.script_result["sAfterText"] == "1"
        assert r_ok.script_result["checked"] is True
        assert r_ok.script_result["selRes"] == {"selected": True, "readback": "matched"}
        assert r_ok.script_result["rngRes"] == {"filled": True, "readback": "matched"}
        assert r_ok.script_result["sVal"] == "10"
        assert r_ok.script_result["rVal"] == "50"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Class 1 (Items 2 & 3): press() allowlist narrowing + passive keydown target proof
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r2_2_3_press_allowlist_and_passive_keydown_target_proof_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r2_23", origin=origin)
    owner = resolve_owner("r2-23", "turn", "inv-r2-23", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Target negatives (Items 2 & 3 edit keys): Backspace & "7" rejected pre-focus; 0 mutations on other input.
        html_edit = (
            '<input id="a" name="price" value="10">'
            '<input id="b" name="coupon" value="890">'
            '<div id="ev"></div>'
            "<script>"
            "const a = document.getElementById('a'), b = document.getElementById('b'), ev = document.getElementById('ev');"
            "a.addEventListener('focus', () => { a.select(); queueMicrotask(() => setTimeout(() => b.focus(), 0)); }, {once:true});"
            "a.onkeydown = () => { b.focus(); b.select(); };"
            "b.onfocus = () => b.select();"
            "b.oninput = () => { ev.textContent += 'b-in;'; a.focus(); };"
            "</script>"
        )
        p_edit = _set_page(pages, "press-edit", html_edit)
        for key in ("Backspace", "7", "Space", "ArrowLeft"):
            tab = await reg.run(owner, lambda d, path=p_edit: d.open_tab(origin + path), lazy_start=True)
            res = await reg.run(
                owner,
                lambda d, tid=tab.tab_id, k=key: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('#a')).press({json.dumps(k)});"
                ),
            )
            assert res.status == "error", f"{key}: {res}"
            assert "unsupported_capability" in res.stop_reason
            assert [(a.op, a.dispatch) for a in res.actions] == [("node.press", "not_sent")]
            q = await reg.run(
                owner,
                lambda d, tid=tab.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        "return {"
                        "  a: await (await tab.one('#a')).value(),"
                        "  b: await (await tab.one('#b')).value(),"
                        "  ev: await (await tab.one('#ev')).text()"
                        "};"
                    ),
                ),
            )
            assert q.script_result == {"a": "10", "b": "890", "ev": ""}

        # 2. Target negative (Item 2 Escape & Tab pre-keyDown focus hijack): timer moves focus to #b before keyDown ->
        # passive observer catches wrong keydown target -> suppresses keyUp, records unknown, quarantines!
        html_hijack = (
            '<input id="a" value="10"><input id="b" value="890"><input id="c" value="3">'
            '<div id="ups"></div>'
            "<script>"
            "const a = document.getElementById('a'), b = document.getElementById('b'), ups = document.getElementById('ups');"
            "a.addEventListener('focus', () => { queueMicrotask(() => setTimeout(() => b.focus(), 0)); }, {once:true});"
            "document.addEventListener('keyup', (e) => { ups.textContent += (e.target && e.target.id) + ':' + e.key + ';'; }, true);"
            "</script>"
        )
        p_hijack = _set_page(pages, "press-hijack", html_hijack)
        for nav_key in ("Escape", "Tab"):
            tab = await reg.run(owner, lambda d, path=p_hijack: d.open_tab(origin + path), lazy_start=True)
            client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
            old_send = client.send
            wire_keys: list[str] = []

            async def _spy(
                method: str, params: dict[str, Any] | None = None, _old=old_send, _w=wire_keys, **kw: Any
            ) -> Any:
                if method == "Input.dispatchKeyEvent":
                    _w.append(str((params or {}).get("type") or ""))
                return await _old(method, params, **kw)

            client.send = _spy  # type: ignore[method-assign]
            try:
                res = await reg.run(
                    owner,
                    lambda d, tid=tab.tab_id, k=nav_key: run_write_script(
                        d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('#a')).press({json.dumps(k)});"
                    ),
                )
            finally:
                client.send = old_send  # type: ignore[method-assign]
            assert res.status == "error", f"{nav_key}: expected unknown quarantine, got {res}"
            assert "keydown_target_mismatch" in res.stop_reason, f"{nav_key}: {res.stop_reason}"
            assert [(a.op, a.dispatch) for a in res.actions] == [("node.press", "unknown")]
            assert wire_keys == ["keyDown"], f"{nav_key}: leaked keyUp! {wire_keys}"
            assert reg.active_quota_count == 0

        # 3. Target negative (adversarial window capture stopImmediatePropagation): fail-closed unverified!
        html_stop = (
            '<input id="a" value="10">'
            "<script>"
            "window.addEventListener('keydown', (e) => { e.stopImmediatePropagation(); }, true);"
            "</script>"
        )
        p_stop = _set_page(pages, "press-stop", html_stop)
        tab_s = await reg.run(owner, lambda d, path=p_stop: d.open_tab(origin + path), lazy_start=True)
        res_s = await reg.run(
            owner,
            lambda d, tid=tab_s.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#a')).press('Escape');"
            ),
        )
        assert res_s.status == "error" and "keydown_target_unverified" in res_s.stop_reason
        assert [(a.op, a.dispatch) for a in res_s.actions] == [("node.press", "unknown")]

        # 4. Stable positive control: Escape closes native <dialog> (focus moves AFTER keydown on #dlg-in) + Tab/Shift+Tab.
        html_ok = (
            '<button id="opener" type="button">Open</button>'
            '<input id="i1" value="10"><input id="i2" value="20">'
            '<dialog id="dlg"><input id="dlg-in" value="hi"></dialog>'
            '<div id="ev"></div>'
            "<script>"
            "const ev = document.getElementById('ev');"
            "document.addEventListener('keyup', (e) => { ev.textContent += e.key + ';'; }, true);"
            "document.getElementById('opener').focus();"
            "document.getElementById('dlg').showModal();"
            "document.getElementById('dlg-in').focus();"
            "</script>"
        )
        p_ok = _set_page(pages, "press-ok", html_ok)
        tab_ok = await reg.run(owner, lambda d, path=p_ok: d.open_tab(origin + path), lazy_start=True)
        res_ok = await reg.run(
            owner,
            lambda d, tid=tab_ok.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "await (await tab.one('#dlg-in')).press('Escape');"
                    "await (await tab.one('#i1')).press('Tab');"
                    "await (await tab.one('#i2')).press('Shift+Tab');"
                    "await (await tab.one('#i1')).fill('99');"
                    "return { ev: await (await tab.one('#ev')).text(), v: await (await tab.one('#i1')).value() };"
                ),
            ),
        )
        assert res_ok.status == "ok", res_ok
        assert res_ok.script_result == {"ev": "Escape;Tab;Tab;", "v": "99"}
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Class 3 (Items 4 & 9): Unified native visibility (display:contents + hidden CSS override)
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r2_4_9_visibility_display_contents_and_css_override_hidden_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r2_49", origin=origin)
    owner = resolve_owner("r2-49", "turn", "inv-r2-49", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<div id="dc-status" role="status" style="display:contents">Payment received</div>'
            '<div id="dc-prod" data-product-id="42" style="display:contents">'
            "<span>Camera</span><span>$100</span><button id='dc-buy' type='button'>Buy</button></div>"
            '<div style="display:none"><div id="dn-dc" role="status" style="display:contents">HiddenDN</div></div>'
            '<div style="content-visibility:hidden"><div id="cv-dc" role="status" style="display:contents">HiddenCV</div></div>'
            '<div id="empty-dc" role="status" style="display:contents"><span style="display:none">Invisible</span></div>'
            '<button id="css-shown" type="button" hidden style="display:block">Confirm</button>'
            '<button id="truly-hidden" type="button" hidden>TrulyHidden</button>'
            '<div id="cnt">0</div>'
            "<script>"
            "let c = 0;"
            "document.getElementById('css-shown').addEventListener('click', () => { c += 1; document.getElementById('cnt').textContent = String(c); });"
            "</script>"
        )
        p = _set_page(pages, "vis", html)
        tab = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)

        q = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "return {"
                    "  snap: await tab.snapshot({ limit: 80 }),"
                    "  dcStatusVis: (await tab.waitFor('#dc-status', { state: 'visible', timeoutMs: 150 })).ready,"
                    "  dcBuyVis: (await tab.waitFor('#dc-buy', { state: 'visible', timeoutMs: 200 })).ready,"
                    "  cssShownVis: (await tab.waitFor('#css-shown', { state: 'visible', timeoutMs: 200 })).ready,"
                    "  trulyHiddenVis: (await tab.waitFor('#truly-hidden', { state: 'visible', timeoutMs: 150 })).ready"
                    "};"
                ),
            ),
        )
        assert q.status == "ok", q
        out = q.script_result
        by_id = {item["id"]: item for item in out["snap"]["items"] if item["id"]}
        assert out["snap"]["complete"] is True
        # Item 4 positives: display:contents semantic containers preserved with text & dataAttrs.
        assert "dc-status" in by_id and by_id["dc-status"]["text"] == "Payment received"
        assert "dc-prod" in by_id and by_id["dc-prod"]["dataAttrs"].get("data-product-id") == "42"
        assert "$100" in by_id["dc-prod"]["text"] and "Camera" in by_id["dc-prod"]["text"]
        assert "dc-buy" in by_id
        # Item 4 guardrails: boxless container does not fake layout box for waitFor; hidden subtrees excluded.
        assert out["dcStatusVis"] is False and out["dcBuyVis"] is True
        assert "dn-dc" not in by_id and "cv-dc" not in by_id and "empty-dc" not in by_id
        # Item 9: CSS-overridden hidden button visible in snapshot, waitFor, and click; plain hidden stays hidden.
        assert "css-shown" in by_id and out["cssShownVis"] is True
        assert "truly-hidden" not in by_id and out["trulyHiddenVis"] is False

        w = await reg.run(
            owner,
            lambda d, tid=tab.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code="await (await tab.one('#css-shown')).click(); return await (await tab.one('#cnt')).text();",
            ),
        )
        assert w.status == "ok" and w.script_result == "1"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Class 4 (Items 5, 6, 7, 8, 10): Lifecycle concurrency, state honesty, cleanup & GC
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_r2_5_list_tabs_concurrent_target_destroyed_component() -> None:
    cfg = BrowserConfig()
    owner = resolve_owner("r2-5", "turn", "inv-r2-5", cfg)
    driver = ChromeDriver(owner, cfg)

    class _MutatingClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **kw: Any) -> dict[str, Any]:
            del params, kw
            if method == "Page.getFrameTree":
                await driver._on_target_destroyed({"targetId": "tgt-pop"}, None)
                return {"frameTree": {"frame": {"url": "about:blank"}}}
            return {}

    driver._client = _MutatingClient()  # type: ignore[assignment]
    driver._tabs["tab-1"] = TabRecord("tab-1", "tgt-1", "s-1", url="http://127.0.0.1/main", title="Main")
    driver._tabs["tab-pop"] = TabRecord("tab-pop", "tgt-pop", "s-pop", url="about:blank", title="Pop")
    driver._active_tab_id = "tab-1"

    tabs = await driver.list_tabs()
    assert [t.tab_id for t in tabs] == ["tab-1"]


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r2_6_last_tab_closed_state_cache_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "r2_6", origin=origin)
    rt = BrowserSessionRuntime(cfg)
    ctx = ToolContext.for_testing(
        tmp_path, session_id="r2-6", binding_id="b-r2-6", invocation_type="turn", invocation_id="inv-1", runtime=rt
    )
    tctx = TurnContext.for_testing(tmp_path, session_id="r2-6", binding_id="b-r2-6", runtime=rt)
    p = _set_page(pages, "only", "<p>Only</p>")
    try:
        opened = json.loads(await browser_open(ctx, origin + p))
        tid = opened["tab_id"]
        owner = resolve_owner("r2-6", "turn", "inv-1", cfg, binding_id="b-r2-6")
        r_close_tab = await rt.registry.run(
            owner, lambda d: run_write_script(d, owner, cfg, tab_id=tid, code="return await tab.close();")
        )
        assert r_close_tab.status == "ok" and r_close_tab.script_result == {"closed": True, "tabId": tid}
        assert rt.registry.active_quota_count == 1

        st = await browser_state(tctx)
        assert "0 managed tabs" in st and "still running" in st
        assert "idle (no open browser)" not in st

        # Instance is still alive and can open a new tab cleanly.
        reopened = json.loads(await browser_open(ctx, origin + p))
        assert reopened["tab_id"] != tid

        closed = json.loads(await browser_close(ctx))
        assert closed == {"closed": True, "quota_active": 0}
        assert await browser_state(tctx) == "Browser state (cached): idle (no open browser)."
    finally:
        await rt.aclose()
        _stop_server(srv, thread)


@pytest.mark.asyncio
async def test_r2_7_session_runtime_aclose_retains_unconfirmed_owner_component(tmp_path: Path) -> None:
    class _FlakyCloseDriver:
        def __init__(self, *, exit_on_call: int) -> None:
            self._open = False
            self.close_calls = 0
            self._exit_on_call = exit_on_call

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
            return BrowserStateCache(open_tabs=(), browser_open=self._open)

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        async def start(self) -> None:
            self._open = True

        async def open_tab(self, url: str, *, tab_id: str | None = None) -> TabSummary:
            return TabSummary(tab_id or "tab-1", url, "T", True, 1)

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            self.close_calls += 1
            if self.close_calls >= self._exit_on_call:
                self._open = False

        def terminate_sync(self) -> None:
            if self.close_calls >= self._exit_on_call:
                self._open = False

    drivers: dict[tuple[str, str], _FlakyCloseDriver] = {}

    def _factory(owner: Any, cfg: Any) -> _FlakyCloseDriver:
        del cfg
        drv = _FlakyCloseDriver(exit_on_call=3 if owner.key[1] == "stubborn" else 1)
        drivers[owner.key] = drv
        return drv

    cfg = BrowserConfig(allow_private_origins=True)
    rt = BrowserSessionRuntime(cfg)
    rt.registry.configure(factory=_factory)  # type: ignore[arg-type]
    ctx_stub = ToolContext.for_testing(
        tmp_path, session_id="s7", binding_id="stubborn", invocation_type="turn", invocation_id="i1", runtime=rt
    )
    ctx_clean = ToolContext.for_testing(
        tmp_path, session_id="s7", binding_id="clean", invocation_type="turn", invocation_id="i2", runtime=rt
    )
    await browser_open(ctx_stub, "http://127.0.0.1/a")
    await browser_open(ctx_clean, "http://127.0.0.1/b")
    assert rt.registry.active_quota_count == 2

    # First aclose(): clean owner closes and is removed; stubborn owner exhausts bounded retry (2 calls), remains for retry and raises to host.
    with pytest.raises(BrowserError) as exc:
        await rt.aclose()
    assert exc.value.code == "unavailable"
    assert ("s7", "clean") not in rt.owners
    assert ("s7", "stubborn") in rt.owners
    assert drivers[("s7", "stubborn")].close_calls == 2
    assert rt.registry.active_quota_count == 1

    # Second aclose(): retries stubborn owner (3rd call), confirms exit, empties owners, releases quota.
    await rt.aclose()
    assert drivers[("s7", "stubborn")].close_calls == 3
    assert rt.owners == set()
    assert rt.registry.active_quota_count == 0


@pytest.mark.asyncio
async def test_r2_8_profile_cleanup_failure_reports_warning_component(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _DeadChild:
        pid = 99999
        alive = False

        async def terminate_tree(self, *, timeout: float = 5.0) -> None:
            del timeout

        def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
            del timeout

    def _make_driver(profile_dir: Path) -> ChromeDriver:
        cfg = BrowserConfig()
        owner = resolve_owner("s8", "turn", "i1", cfg, binding_id="b8")
        drv = ChromeDriver(owner, cfg)
        drv._launch = LaunchResult(
            endpoint="http://127.0.0.1:1",
            child=_DeadChild(),  # type: ignore[arg-type]
            browser_ws="ws://127.0.0.1:1/devtools/browser/x",
            profile_dir=profile_dir,
        )
        return drv

    # 1. Target negative: rmtree raises PermissionError -> process closes & quota releases, warning preserved!
    prof_fail = tmp_path / "prof-fail"
    prof_fail.mkdir()
    (prof_fail / "lockfile").write_text("busy", encoding="utf-8")
    orig_rmtree = cdp_launcher.shutil.rmtree
    fail_calls = 0

    def _fail_rmtree(path: Any, *args: Any, **kwargs: Any) -> Any:
        nonlocal fail_calls
        if Path(path) == prof_fail:
            fail_calls += 1
            raise PermissionError("locked")
        return orig_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(cdp_launcher.shutil, "rmtree", _fail_rmtree)
    monkeypatch.setattr(cdp_launcher.time, "sleep", lambda _s: None)

    rt = BrowserSessionRuntime(BrowserConfig())
    drv_fail = _make_driver(prof_fail)

    async def _noop_start() -> None:
        drv_fail._launch.child.alive = True  # type: ignore[union-attr]

    drv_fail.start = _noop_start  # type: ignore[method-assign]
    rt.registry.configure(factory=lambda owner, cfg: drv_fail)
    ctx = ToolContext.for_testing(
        tmp_path, session_id="s8", binding_id="b8", invocation_type="turn", invocation_id="i1", runtime=rt
    )
    tctx = TurnContext.for_testing(tmp_path, session_id="s8", binding_id="b8", runtime=rt)
    owner = resolve_owner("s8", "turn", "i1", BrowserConfig(), binding_id="b8")
    await rt.registry.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
    drv_fail._launch.child.alive = False  # type: ignore[union-attr]

    res = json.loads(await browser_close(ctx))
    assert fail_calls == 12
    assert prof_fail.exists()
    assert res["closed"] is True and res["quota_active"] == 0
    assert "profile_cleanup_pending" in res["cleanup_warning"]
    state_txt = await browser_state(tctx)
    assert "profile_cleanup_pending" in state_txt

    # 2. Stable positive control: profile deletes cleanly -> no cleanup_warning field.
    prof_ok = tmp_path / "prof-ok"
    prof_ok.mkdir()
    (prof_ok / "temp").write_text("ok", encoding="utf-8")
    rt_ok = BrowserSessionRuntime(BrowserConfig())
    drv_ok = _make_driver(prof_ok)

    async def _noop_start_ok() -> None:
        drv_ok._launch.child.alive = True  # type: ignore[union-attr]

    drv_ok.start = _noop_start_ok  # type: ignore[method-assign]
    rt_ok.registry.configure(factory=lambda owner, cfg: drv_ok)
    ctx_ok = ToolContext.for_testing(
        tmp_path, session_id="s8-ok", binding_id="b8", invocation_type="turn", invocation_id="i2", runtime=rt_ok
    )
    tctx_ok = TurnContext.for_testing(tmp_path, session_id="s8-ok", binding_id="b8", runtime=rt_ok)
    owner_ok = resolve_owner("s8-ok", "turn", "i2", BrowserConfig(), binding_id="b8")
    await rt_ok.registry.run(owner_ok, lambda d: asyncio.sleep(0), lazy_start=True)
    drv_ok._launch.child.alive = False  # type: ignore[union-attr]

    res_ok = json.loads(await browser_close(ctx_ok))
    assert not prof_ok.exists()
    assert res_ok == {"closed": True, "quota_active": 0}
    assert await browser_state(tctx_ok) == "Browser state (cached): idle (no open browser)."


@pytest.mark.asyncio
async def test_r2_10_atexit_unregistered_after_close_component() -> None:
    # 1. Empty runtimes never leak via atexit.
    refs: list[weakref.ref[BrowserRegistry]] = []
    for _ in range(40):
        rt = BrowserSessionRuntime(BrowserConfig())
        refs.append(weakref.ref(rt.registry))
        await rt.aclose()
    del rt
    gc.collect()
    assert sum(1 for r in refs if r() is not None) == 0

    # 2. Active runtime registers atexit while open, unregisters on confirmed close and becomes collectible.
    class _QuickDriver:
        def __init__(self, *, allow_close: bool) -> None:
            self._open = False
            self._allow_close = allow_close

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
            return BrowserStateCache(browser_open=self._open)

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        async def start(self) -> None:
            self._open = True

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            if self._allow_close:
                self._open = False

        def terminate_sync(self) -> None:
            if self._allow_close:
                self._open = False

    rt2 = BrowserSessionRuntime(BrowserConfig())
    rt2.registry.configure(factory=lambda owner, cfg: _QuickDriver(allow_close=True))  # type: ignore[arg-type,return-value]
    ref2 = weakref.ref(rt2.registry)
    owner2 = resolve_owner("s10", "turn", "i1", BrowserConfig(), binding_id="b10")
    rt2.owners.add(owner2.key)
    await rt2.registry.run(owner2, lambda d: asyncio.sleep(0), lazy_start=True)
    assert rt2.registry._atexit_registered is True
    await rt2.aclose()
    assert rt2.registry._atexit_registered is False
    del rt2
    gc.collect()
    assert ref2() is None

    # 3. Unconfirmed close keeps atexit registered until actually closed.
    drv_stuck = _QuickDriver(allow_close=False)
    rt3 = BrowserSessionRuntime(BrowserConfig())
    rt3.registry.configure(factory=lambda owner, cfg: drv_stuck)  # type: ignore[arg-type,return-value]
    owner3 = resolve_owner("s10-stuck", "turn", "i2", BrowserConfig(), binding_id="b10")
    rt3.owners.add(owner3.key)
    await rt3.registry.run(owner3, lambda d: asyncio.sleep(0), lazy_start=True)
    with pytest.raises(BrowserError):
        await rt3.aclose()
    assert rt3.registry._atexit_registered is True
    # Clean up test hook so pytest process doesn't retain rt3.
    drv_stuck._allow_close = True
    await rt3.aclose()
    assert rt3.registry._atexit_registered is False
