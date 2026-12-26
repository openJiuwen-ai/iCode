# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Three-control and host-level regression gates for focus proof order, image inputs, visibility, form shadowing, and teardown."""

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

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from chrys.extensions import ToolContext, TurnContext
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.service.extension_runtime import BoundRuntime, ExtensionScope
from icode_browser_use import adapter as browser_adapter
from icode_browser_use.adapter import BrowserSessionRuntime, browser_close, browser_open, browser_state
from icode_browser_use.cdp import launcher as cdp_launcher
from icode_browser_use.cdp.launcher import LaunchResult
from icode_browser_use.driver import chrome as chrome_mod
from icode_browser_use.driver.chrome import ChromeDriver
from icode_browser_use.driver.tabs import TabRecord
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import BrowserError, BrowserStateCache, TabSummary
from icode_browser_use.runner import run_query_script, run_write_script
from icode_browser_use.runtime import BrowserRegistry

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Real Chrome + AppContainer gate requires win32")


def _start_server(
    *, drop_path: str = "/drop"
) -> tuple[ThreadingHTTPServer, threading.Thread, str, dict[str, bytes], list[tuple[str, str]]]:
    pages: dict[str, bytes] = {}
    posts: list[tuple[str, str]] = []
    lock = threading.Lock()

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            del format, args

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == drop_path:
                self.close_connection = True
                return
            data = pages.get(path, b"")
            self.send_response(HTTPStatus.OK if path in pages else HTTPStatus.NOT_FOUND)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode("utf-8", errors="replace") if length > 0 else ""
            with lock:
                posts.append((self.path, body))
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Content-Length", "0")
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, thread, f"http://127.0.0.1:{srv.server_port}", pages, posts


def _stop_server(srv: ThreadingHTTPServer, thread: threading.Thread) -> None:
    srv.shutdown()
    srv.server_close()
    thread.join(timeout=3.0)


def _cfg(shot_dir: Path, *, origin: str, close_timeout: float = 6.0) -> BrowserConfig:
    return BrowserConfig(
        headless=True,
        allow_private_origins=False,
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(shot_dir),
        op_timeout=20.0,
        start_timeout=20.0,
        close_timeout=close_timeout,
    )


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>R3-{name}</title><body>{body}</body>".encode()
    return path


# ---------------------------------------------------------------------------
# Item 1: Post-scan root focus + target isConnected check before keyUp
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r3_1_press_proof_order_catches_detach_and_iframe_shift_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages, _ = _start_server()
    cfg = _cfg(tmp_path / "r3_1", origin=origin)
    owner = resolve_owner("r3-1", "turn", "inv-r3-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        _set_page(
            pages,
            "child0",
            '<input id="i"><div id="cku"></div>'
            "<script>document.addEventListener('keyup', (e) => { document.getElementById('cku').textContent += e.key + ';'; }, true);</script>",
        )
        _set_page(pages, "empty", "<p>e</p>")
        iframes = '<iframe id="f0" src="/child0" width="80" height="30"></iframe>' + "".join(
            '<iframe src="/empty" width="40" height="20"></iframe>' for _ in range(9)
        )

        # 1. Target negative A: q.remove() + next.focus() fires deterministically MID-SCAN during the 10-iframe proof.
        html_detach = f'<input id="q"><button id="next" type="button">Next</button>{iframes}'
        p_det = _set_page(pages, "det10", html_detach)
        tab = await reg.run(owner, lambda d, path=p_det: d.open_tab(origin + path), lazy_start=True)
        await asyncio.sleep(0.15)
        client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
        old_send = client.send
        wire_keys: list[str] = []
        child_probes = 0
        mutated = False

        async def _spy_det(
            method: str, params: dict[str, Any] | None = None, _old=old_send, _w=wire_keys, **kw: Any
        ) -> Any:
            nonlocal child_probes, mutated
            if method == "Input.dispatchKeyEvent":
                _w.append(str((params or {}).get("type") or ""))
            ans = await _old(method, params, **kw)
            if method == "Runtime.evaluate" and "nFrames" in str((params or {}).get("expression") or ""):
                child_probes += 1
                if child_probes == 2 and not mutated:
                    mutated = True
                    await _old(
                        "Runtime.evaluate",
                        {
                            "expression": "document.getElementById('q').remove(); document.getElementById('next').focus();"
                        },
                        session_id=kw.get("session_id"),
                    )
            return ans

        client.send = _spy_det  # type: ignore[method-assign]
        try:
            res = await reg.run(
                owner,
                lambda d, tid=tab.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#q')).press('Escape');"
                ),
            )
        finally:
            client.send = old_send  # type: ignore[method-assign]
        assert mutated is True
        assert res.status == "error" and "disconnected" in res.stop_reason, res
        assert [(a.op, a.dispatch) for a in res.actions] == [("node.press", "unknown")]
        assert wire_keys == ["keyDown"], f"detach mid-scan leaked keyUp: {wire_keys}"

        # 2. Target negative B: focus shifts into frames[0] AFTER frames[0] was already probed during the 10-iframe scan.
        html_if = f'<input id="q"><button id="next" type="button">Next</button>{iframes}'
        p_if = _set_page(pages, "if10", html_if)
        tab2 = await reg.run(owner, lambda d, path=p_if: d.open_tab(origin + path), lazy_start=True)
        await asyncio.sleep(0.15)
        client2 = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
        old_send2 = client2.send
        wire_keys2: list[str] = []
        child_probes2 = 0
        shifted = False

        async def _spy_if(
            method: str, params: dict[str, Any] | None = None, _old=old_send2, _w=wire_keys2, **kw: Any
        ) -> Any:
            nonlocal child_probes2, shifted
            if method == "Input.dispatchKeyEvent":
                _w.append(str((params or {}).get("type") or ""))
            ans = await _old(method, params, **kw)
            if method == "Runtime.evaluate" and "nFrames" in str((params or {}).get("expression") or ""):
                child_probes2 += 1
                if child_probes2 == 3 and not shifted:
                    shifted = True
                    await _old(
                        "Runtime.evaluate",
                        {"expression": "frames[0].document.getElementById('i').focus();"},
                        session_id=kw.get("session_id"),
                    )
            return ans

        client2.send = _spy_if  # type: ignore[method-assign]
        try:
            res2 = await reg.run(
                owner,
                lambda d, tid=tab2.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#q')).press('Escape');"
                ),
            )
        finally:
            client2.send = old_send2  # type: ignore[method-assign]
        assert shifted is True
        assert res2.status == "error" and "focus_in_child_frame_element" in res2.stop_reason, res2
        assert [(a.op, a.dispatch) for a in res2.actions] == [("node.press", "unknown")]
        assert wire_keys2 == ["keyDown"], f"iframe-shift mid-scan leaked keyUp: {wire_keys2}"

        # 3. Stable positive control: native <dialog> closes via Escape on a 10-iframe page and keeps instance alive.
        html_dlg = (
            f'<button id="opener" type="button">Open</button><dialog id="dlg"><input id="q"></dialog>'
            f'<div id="ev"></div>{iframes}'
            "<script>"
            "const ev = document.getElementById('ev');"
            "document.addEventListener('keydown', (e) => { if (e.key === 'Escape') ev.textContent += 'kd;'; }, true);"
            "document.addEventListener('keyup', (e) => { if (e.key === 'Escape') ev.textContent += 'ku;'; }, true);"
            "document.getElementById('opener').focus();"
            "document.getElementById('dlg').showModal();"
            "document.getElementById('q').focus();"
            "</script>"
        )
        p_dlg = _set_page(pages, "dlg10", html_dlg)
        tab_ok = await reg.run(owner, lambda d, path=p_dlg: d.open_tab(origin + path), lazy_start=True)
        await asyncio.sleep(0.15)
        r_ok = await reg.run(
            owner,
            lambda d, tid=tab_ok.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code="await (await tab.one('#q')).press('Escape'); return await (await tab.one('#ev')).text();",
            ),
        )
        assert r_ok.status == "ok" and r_ok.script_result == "kd;ku;"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Item 2: Reject coordinate-sensitive <input type="image"> (direct & via <label>)
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r3_2_image_input_narrowing_and_submit_button_control_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "r3_2", origin=origin)
    owner = resolve_owner("r3-2", "turn", "inv-r3-2", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<form id="f1" action="/choose" method="post">'
            '<label id="go" style="position:absolute;left:100px;top:60px;width:200px;height:60px">Price'
            '<input type="image" id="s" alt="choose" name="point" '
            'style="position:absolute;left:0;top:0;width:200px;height:60px;margin:0;border:0;padding:0"></label>'
            '<label id="go-txt" for="s" style="position:absolute;left:100px;top:140px;width:120px;height:30px">TextForImg</label>'
            "</form>"
            '<form id="f2" action="/submit-ok" method="post">'
            '<input type="hidden" name="sku" value="A1">'
            '<button id="btn-ok" type="submit" style="position:absolute;left:100px;top:200px;width:120px;height:40px">'
            '<img alt="ok" width="16" height="16">Submit</button>'
            "</form>"
            '<label id="chk-lbl" style="position:absolute;left:100px;top:260px;width:200px;height:50px">'
            '<input id="chk" type="checkbox" style="position:absolute;left:85px;top:10px;width:30px;height:30px;margin:0">Pick</label>'
            "<script>document.getElementById('s').onmouseenter = () => { document.getElementById('s').style.left = '60px'; };</script>"
        )
        p = _set_page(pages, "img-input", html)
        for sel in ("#s", "#go", "#go-txt"):
            posts.clear()
            tab = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)
            res = await reg.run(
                owner,
                lambda d, tid=tab.tab_id, css=sel: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('{css}')).click();"
                ),
            )
            assert res.status == "error", f"{sel}: {res}"
            assert "unsupported_capability" in res.stop_reason and "image_input_unsupported" in res.stop_reason
            assert [(a.op, a.dispatch) for a in res.actions] == [("node.click", "not_sent")]
            await asyncio.sleep(0.15)
            assert posts == [], f"{sel}: leaked POST {posts}"

        # Stable positive controls: <button type="submit"><img></button> and discrete checkbox <label> work cleanly.
        posts.clear()
        tab_ok = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)
        r_ok = await reg.run(
            owner,
            lambda d, tid=tab_ok.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "await (await tab.one('#chk-lbl')).click();"
                    "const checked = await (await tab.one('#chk')).checked();"
                    "await (await tab.one('#btn-ok')).click();"
                    "return { checked };"
                ),
            ),
        )
        assert r_ok.status == "ok" and r_ok.script_result == {"checked": True}
        await asyncio.sleep(0.2)
        assert posts == [("/submit-ok", "sku=A1")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Items 4, 5, 6: display:contents visibility, empty-span regression, form shadowing
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r3_4_5_6_display_contents_empty_span_and_form_shadowing_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages, _ = _start_server()
    cfg = _cfg(tmp_path / "r3_456", origin=origin)
    owner = resolve_owner("r3-456", "turn", "inv-r3-456", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # Items 4 & 5: display:contents + content-visibility:hidden (visible!), visibility:visible recovery,
        # boxed content-visibility:hidden (hidden!), and 85 empty-span hidden-text containers + 1 Continue button.
        empty_shells = "".join(
            f'<div id="shell-{i}" role="status" style="display:contents"><span></span><span hidden>Old {i}</span></div>'
            for i in range(85)
        )
        html_vis = (
            '<div id="cv-self" role="status" style="display:contents;content-visibility:hidden">Payment received</div>'
            '<div style="display:contents;content-visibility:hidden">'
            '<div id="cv-anc-dc" role="status" style="display:contents">NestedDC</div></div>'
            '<div style="visibility:hidden"><div id="vis-rev" role="status" style="display:contents">'
            '<span style="visibility:visible">Recovered</span></div></div>'
            '<div style="content-visibility:hidden"><div id="boxed-cv" role="status" style="display:contents">ReallyHidden</div></div>'
            f"{empty_shells}"
            '<button id="cont" type="button">Continue</button>'
        )
        p_vis = _set_page(pages, "dc-vis", html_vis)
        t_vis = await reg.run(owner, lambda d, path=p_vis: d.open_tab(origin + path), lazy_start=True)
        q_vis = await reg.run(
            owner,
            lambda d, tid=t_vis.tab_id: run_query_script(
                d, owner, cfg, tab_id=tid, code="return await tab.snapshot({ limit: 80 });"
            ),
        )
        assert q_vis.status == "ok", q_vis
        snap = q_vis.script_result
        by_id = {item["id"]: item for item in snap["items"] if item["id"]}
        assert snap["complete"] is True
        assert "cv-self" in by_id and by_id["cv-self"]["text"] == "Payment received"
        assert "cv-anc-dc" in by_id and by_id["cv-anc-dc"]["text"] == "NestedDC"
        assert "vis-rev" in by_id and "Recovered" in by_id["vis-rev"]["text"]
        assert "cont" in by_id
        assert "boxed-cv" not in by_id
        assert not any(k.startswith("shell-") for k in by_id)

        # Item 6: <form> with child controls named id/attributes/getAttribute/tagName/querySelectorAll/textContent.
        html_form = (
            '<form role="search" id="lookup" data-product-id="42">'
            '<input type="hidden" name="id" value="42">'
            '<input type="hidden" name="attributes" value="bad">'
            '<input type="hidden" name="getAttribute" value="bad">'
            '<input type="hidden" name="tagName" value="bad">'
            '<input type="hidden" name="querySelectorAll" value="bad">'
            '<input type="hidden" name="textContent" value="bad">'
            '<input id="q" type="search" value="camera">'
            "</form>"
            '<button id="sib" type="button">Normal</button>'
        )
        p_form = _set_page(pages, "form-shadow", html_form)
        t_form = await reg.run(owner, lambda d, path=p_form: d.open_tab(origin + path, tab_id=t_vis.tab_id))
        q_form = await reg.run(
            owner,
            lambda d, tid=t_form.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const snap = await tab.snapshot({ limit: 40 });"
                    "const f = await tab.one('form[role=search]');"
                    "const qEl = await f.one('#q');"
                    "const fields = await tab.queryFields('form[role=search]', { fid: '@id', prod: '@data-product-id', qv: '#q::$value' });"
                    "return {"
                    "  snap,"
                    "  prodAttr: await f.attr('data-product-id'),"
                    "  qVal: await qEl.value(),"
                    "  fields: fields.rows[0]"
                    "};"
                ),
            ),
        )
        assert q_form.status == "ok", q_form
        out = q_form.script_result
        form_item = next(x for x in out["snap"]["items"] if x["tag"] == "form")
        assert isinstance(form_item["id"], str) and form_item["id"] == "lookup"
        assert form_item["dataAttrs"] == {"data-product-id": "42"}
        assert any(x["id"] == "sib" and x["text"] == "Normal" for x in out["snap"]["items"])
        assert out["prodAttr"] == "42"
        assert out["qVal"] == "camera"
        assert out["fields"] == {"fid": "lookup", "prod": "42", "qv": "camera"}
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Items 7, 8, 9: Real ExtensionScope aclose retry, sync timeout warning, open_tab rollback
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_r3_7_real_extension_scope_aclose_bounded_retry_component(tmp_path: Path) -> None:
    class _HostFlakyDriver:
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
            return BrowserStateCache(browser_open=self._open)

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

    # 1. Positive recovery through real ExtensionScope: 1st close() leaves is_open=True, bounded retry succeeds in ONE scope.aclose()!
    drv_ok = _HostFlakyDriver(exit_on_call=2)
    ctx_base = ToolContext.for_testing(
        tmp_path, session_id="s-host-1", binding_id="b-host", invocation_type="turn", invocation_id="inv-1"
    )
    bound = BoundRuntime(
        extension_id="browser",
        declaration=browser_adapter.extension.runtime_factory,
        observers=(),
        context=ctx_base,
        required=False,
        tool_names=("browser_open", "browser_query", "browser_run", "browser_close"),
        session_key="browser",
        resource_id="browser",
    )
    scope = ExtensionScope((bound,), lambda _failed: ())
    await scope.activate(InvocationOrigin("turn", "s-host-1", "inv-1", None))
    rt: BrowserSessionRuntime = scope.instances[bound]
    rt.registry.configure(
        factory=lambda owner, cfg: drv_ok,  # type: ignore[arg-type,return-value]
        config=BrowserConfig(allow_private_origins=True, close_timeout=1.0),
    )
    call_ctx = ToolContext.for_testing(
        tmp_path,
        session_id="s-host-1",
        binding_id="b-host",
        invocation_type="turn",
        invocation_id="inv-1",
        runtime=rt,
    )
    await browser_open(call_ctx, "http://127.0.0.1/ok")
    assert rt.registry.active_quota_count == 1
    await scope.aclose()
    await scope.aclose()
    assert drv_ok.close_calls == 2
    assert rt.registry.active_quota_count == 0
    assert rt.owners == set()
    assert scope.handoff.blocked == set()

    # 2. Truly stuck driver: fails both bounded attempts -> host records close_key in handoff.blocked.
    drv_stuck = _HostFlakyDriver(exit_on_call=5)
    bound2 = BoundRuntime(
        extension_id="browser",
        declaration=browser_adapter.extension.runtime_factory,
        observers=(),
        context=ctx_base,
        required=False,
        tool_names=("browser_open", "browser_query", "browser_run", "browser_close"),
        session_key="browser",
        resource_id="browser",
    )
    scope2 = ExtensionScope((bound2,), lambda _failed: ())
    await scope2.activate(InvocationOrigin("turn", "s-host-1", "inv-2", None))
    rt2: BrowserSessionRuntime = scope2.instances[bound2]
    rt2.registry.configure(
        factory=lambda owner, cfg: drv_stuck,  # type: ignore[arg-type,return-value]
        config=BrowserConfig(allow_private_origins=True, close_timeout=1.0),
    )
    call_ctx2 = ToolContext.for_testing(
        tmp_path,
        session_id="s-host-1",
        binding_id="b-host",
        invocation_type="turn",
        invocation_id="inv-2",
        runtime=rt2,
    )
    await browser_open(call_ctx2, "http://127.0.0.1/stuck")
    await scope2.aclose()
    await scope2.aclose()
    assert drv_stuck.close_calls == 2
    assert "browser" in scope2.handoff.blocked
    assert rt2.registry.active_quota_count == 1
    # Clean up stuck test registry so atexit stays clean.
    drv_stuck._exit_on_call = 1
    await rt2.aclose()
    assert rt2.registry.active_quota_count == 0


@pytest.mark.asyncio
async def test_r3_8_sync_fallback_timeout_preserves_profile_cleanup_warning_component(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _SlowThenSyncChild:
        def __init__(self) -> None:
            self.pid = 88888
            self.alive = True
            self.sync_calls = 0

        async def terminate_tree(self, *, timeout: float = 5.0) -> None:
            del timeout
            await asyncio.sleep(10.0)

        def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
            del timeout
            self.sync_calls += 1
            self.alive = False

    prof = tmp_path / "prof-sync-fail"
    prof.mkdir()
    (prof / "locked.dat").write_text("x", encoding="utf-8")
    orig_rmtree = cdp_launcher.shutil.rmtree
    fail_calls = 0

    def _fail_rmtree(path: Any, *args: Any, **kwargs: Any) -> Any:
        nonlocal fail_calls
        if Path(path) == prof:
            fail_calls += 1
            raise PermissionError("locked")
        return orig_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(cdp_launcher.shutil, "rmtree", _fail_rmtree)
    monkeypatch.setattr(cdp_launcher.time, "sleep", lambda _s: None)

    cfg = BrowserConfig(close_timeout=0.25)
    owner = resolve_owner("s-r3-8", "turn", "inv-1", cfg, binding_id="b8")
    drv = ChromeDriver(owner, cfg)
    child = _SlowThenSyncChild()
    drv._launch = LaunchResult(
        endpoint="http://127.0.0.1:1",
        browser_ws="ws://127.0.0.1:1/devtools/browser/x",
        child=child,  # type: ignore[arg-type]
        profile_dir=prof,
    )

    async def _noop_start() -> None:
        child.alive = True

    drv.start = _noop_start  # type: ignore[method-assign]

    rt = BrowserSessionRuntime(cfg)
    rt.registry.configure(factory=lambda o, c: drv)
    ctx = ToolContext.for_testing(
        tmp_path, session_id="s-r3-8", binding_id="b8", invocation_type="turn", invocation_id="inv-1", runtime=rt
    )
    tctx = TurnContext.for_testing(tmp_path, session_id="s-r3-8", binding_id="b8", runtime=rt)
    await rt.registry.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)

    # 1. Async timeout MUST NOT invoke blocking terminate_tree_sync; quota stays retained.
    res_timeout = json.loads(await browser_close(ctx))
    assert child.sync_calls == 0
    assert res_timeout["closed"] is False and res_timeout["quota_active"] == 1
    assert "Unconfirmed browser exit" in res_timeout["cleanup_warning"]

    # 2. Explicit sync fallback (terminate_all_sync) kills child, frees quota, and preserves profile warning.
    rt.registry.terminate_all_sync()
    assert child.sync_calls == 1
    assert fail_calls == 12
    assert prof.exists()
    assert rt.registry.active_quota_count == 0
    st = await browser_state(tctx)
    assert "profile_cleanup_pending" in st


@pytest.mark.asyncio
async def test_r3_9_open_tab_attach_failure_rollback_component(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = BrowserConfig(allow_private_origins=True)
    owner = resolve_owner("r3-9-c", "turn", "inv-1", cfg)
    driver = ChromeDriver(owner, cfg)
    sent: list[tuple[str, dict[str, Any]]] = []

    class _FakeClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **kw: Any) -> dict[str, Any]:
            del kw
            p = dict(params or {})
            sent.append((method, p))
            if method == "Target.createTarget":
                return {"targetId": "tgt-orphan"}
            if method == "Target.closeTarget":
                return {"success": True}
            return {}

    async def _fail_attach(*args: Any, **kwargs: Any) -> Any:
        del args, kwargs
        raise BrowserError("timeout", "attach timed out")

    monkeypatch.setattr(chrome_mod, "attach_page_target", _fail_attach)
    driver._client = _FakeClient()  # type: ignore[assignment]
    driver._launch = LaunchResult(
        endpoint="http://127.0.0.1:1",
        browser_ws="ws://127.0.0.1:1/devtools/browser/x",
        child=type("_Alive", (), {"alive": True})(),  # type: ignore[arg-type]
        profile_dir=tmp_path / "unused-profile",
    )
    driver._tabs["tab-1"] = TabRecord("tab-1", "tgt-1", "sess-1", url="http://127.0.0.1/ok", title="OK")
    driver._active_tab_id = "tab-1"

    with pytest.raises(BrowserError) as exc:
        await driver.open_tab("http://127.0.0.1/next")
    assert exc.value.code == "timeout"
    assert list(driver._tabs) == ["tab-1"]
    assert driver._active_tab_id == "tab-1"
    assert ("Target.closeTarget", {"targetId": "tgt-orphan"}) in sent
    assert ("Target.activateTarget", {"targetId": "tgt-1"}) in sent


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r3_9_open_tab_nav_failure_rollback_and_focus_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages, _ = _start_server(drop_path="/drop")
    cfg = _cfg(tmp_path / "r3_9", origin=origin)
    owner = resolve_owner("r3-9", "turn", "inv-r3-9", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        p_ok = _set_page(pages, "main", '<input id="main-in" value="ok">')
        t1 = await reg.run(owner, lambda d: d.open_tab(origin + p_ok), lazy_start=True)
        before_targets = await reg.run(owner, lambda d: d._require_client().send("Target.getTargets", {}))
        before_page_count = len([ti for ti in before_targets.get("targetInfos", []) if ti.get("type") == "page"])

        # 3 failed new-tab navigations must NOT leak tabs or steal focus from t1.
        for _ in range(3):
            with pytest.raises(BrowserError):
                await reg.run(owner, lambda d: d.open_tab(origin + "/drop"))

        tabs = await reg.run(owner, lambda d: d.list_tabs())
        assert [t.tab_id for t in tabs] == [t1.tab_id] and tabs[0].active is True
        # Verify browser-side CDP page target count did not grow and t1 retains document.hasFocus().
        targets_res = await reg.run(owner, lambda d: d._require_client().send("Target.getTargets", {}))
        page_targets = [ti for ti in targets_res.get("targetInfos", []) if ti.get("type") == "page"]
        assert len(page_targets) == before_page_count
        focus_res = await reg.run(
            owner,
            lambda d: d._require_client().send(
                "Runtime.evaluate",
                {"expression": "Boolean(document.hasFocus())", "returnByValue": True},
                session_id=d._require_tab(t1.tab_id).session_id,
            ),
        )
        assert focus_res["result"]["value"] is True

        # Reuse control: failing navigation on an existing tab_id preserves that tab.
        with pytest.raises(BrowserError):
            await reg.run(owner, lambda d: d.open_tab(origin + "/drop", tab_id=t1.tab_id))
        tabs_after = await reg.run(owner, lambda d: d.list_tabs())
        assert [t.tab_id for t in tabs_after] == [t1.tab_id]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Class-level adversarial matrix: form shadowing (read+write), visibility, cancel-safe aclose
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r3_adversarial_whole_class_shadowing_and_visibility_matrix_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages, _ = _start_server()
    cfg = _cfg(tmp_path / "r3_adv", origin=origin)
    owner = resolve_owner("r3-adv", "turn", "inv-r3-adv", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Whole-class HTMLFormElement named-property shadowing across BOTH read and write runtimes.
        shadow_names = (
            "id",
            "tagName",
            "nodeType",
            "isConnected",
            "parentElement",
            "contains",
            "attributes",
            "getAttribute",
            "hasAttribute",
            "matches",
            "closest",
            "querySelector",
            "querySelectorAll",
            "getBoundingClientRect",
            "scrollIntoView",
            "checkVisibility",
            "hidden",
            "shadowRoot",
            "textContent",
            "focus",
            "dispatchEvent",
            "labels",
        )
        shadow_inputs = "".join(f'<input type="hidden" name="{n}" value="shadow">' for n in shadow_names)
        html_shadow = (
            '<div id="card" style="width:140px;height:48px;background:#eee">'
            '<form id="f1"><output name="parentElement"></output>'
            '<span id="s1" style="display:inline-block;width:140px;height:48px">ClickMe</span></form>'
            "</div>"
            f'<form id="f2" role="search" data-product-id="99" style="width:140px;height:48px">{shadow_inputs}</form>'
            '<div id="hits"></div>'
            "<script>document.getElementById('card').addEventListener('click', () => { document.getElementById('hits').textContent = 'card'; });</script>"
        )
        p_sh = _set_page(pages, "adv-shadow", html_shadow)
        t_sh = await reg.run(owner, lambda d, path=p_sh: d.open_tab(origin + path), lazy_start=True)

        # Read runtime: snapshot reads f2 cleanly with string id and dataAttrs.
        q_sh = await reg.run(
            owner,
            lambda d, tid=t_sh.tab_id: run_query_script(
                d, owner, cfg, tab_id=tid, code="return await tab.snapshot({ limit: 40 });"
            ),
        )
        assert q_sh.status == "ok", q_sh
        f2_item = next(x for x in q_sh.script_result["items"] if x["id"] == "f2")
        assert isinstance(f2_item["id"], str) and f2_item["dataAttrs"] == {"data-product-id": "99"}

        # Write runtime: card.click() finishes cleanly (no parentElement infinite loop!) and fires click.
        w_card = await asyncio.wait_for(
            reg.run(
                owner,
                lambda d, tid=t_sh.tab_id: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="await (await tab.one('#card')).click(); return await (await tab.one('#hits')).text();",
                ),
            ),
            timeout=10.0,
        )
        assert w_card.status == "ok" and w_card.script_result == "card", w_card

        # Write runtime: f2.scroll() succeeds cleanly with zero TypeError.
        w_scroll = await reg.run(
            owner,
            lambda d, tid=t_sh.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#f2')).scroll();"
            ),
        )
        assert w_scroll.status == "ok" and w_scroll.script_result == {"scrolled": True}, w_scroll
        assert [(a.op, a.dispatch) for a in w_scroll.actions] == [("node.scroll", "acknowledged")]

        # Write runtime: f2.selectValue('x') and f2.fill('x') fail cleanly as invalid_input + not_sent (NOT unknown!).
        for op_code, expected_op in (
            ("return await (await tab.one('#f2')).selectValue('x');", "node.selectValue"),
            ("return await (await tab.one('#f2')).fill('x');", "node.fill"),
        ):
            w_neg = await reg.run(
                owner,
                lambda d, tid=t_sh.tab_id, c=op_code: run_write_script(d, owner, cfg, tab_id=tid, code=c),
            )
            assert w_neg.status == "error" and "invalid_input" in w_neg.stop_reason, w_neg
            assert [(a.op, a.dispatch) for a in w_neg.actions] == [(expected_op, "not_sent")], w_neg

        # 2. Whole-class snapshot visibility matrix: boxed content-visibility:hidden, zero-size hidden child wrappers,
        # and display:contents wrapping hidden boxed descendants must NOT crowd out visible controls.
        cv_hidden = "".join(
            f'<div id="cv-{i}" role="status" style="content-visibility:hidden">OldCV {i}</div>' for i in range(85)
        )
        hid_children = "".join(
            f'<div id="hd-{i}" role="status"><span hidden>OldHid {i}</span></div>' for i in range(85)
        )
        html_cv = f"{cv_hidden}<button id='cont' type='button'>Continue</button>"
        p_cv = _set_page(pages, "adv-cv", html_cv)
        t_cv = await reg.run(owner, lambda d, path=p_cv: d.open_tab(origin + path, tab_id=t_sh.tab_id))
        q_cv = await reg.run(
            owner,
            lambda d, tid=t_cv.tab_id: run_query_script(
                d, owner, cfg, tab_id=tid, code="return await tab.snapshot({ limit: 80 });"
            ),
        )
        assert q_cv.status == "ok" and q_cv.script_result["complete"] is True
        ids_cv = [x["id"] for x in q_cv.script_result["items"]]
        assert "cont" in ids_cv and not any(k.startswith("cv-") for k in ids_cv)

        html_hd = f"{hid_children}<button id='cont' type='button'>Continue</button>"
        p_hd = _set_page(pages, "adv-hd", html_hd)
        t_hd = await reg.run(owner, lambda d, path=p_hd: d.open_tab(origin + path, tab_id=t_sh.tab_id))
        q_hd = await reg.run(
            owner,
            lambda d, tid=t_hd.tab_id: run_query_script(
                d, owner, cfg, tab_id=tid, code="return await tab.snapshot({ limit: 80 });"
            ),
        )
        assert q_hd.status == "ok" and q_hd.script_result["complete"] is True
        ids_hd = [x["id"] for x in q_hd.script_result["items"]]
        assert "cont" in ids_hd and not any(k.startswith("hd-") for k in ids_hd)

        html_mix = (
            '<div id="cv-sized-box" role="status" style="content-visibility:hidden;width:100px;height:20px">HiddenBox</div>'
            '<div id="dc-in-cv-sized" role="status" style="display:contents">'
            '<div style="content-visibility:hidden;width:100px;height:20px"><span>HiddenSized</span></div></div>'
            '<div id="dc-nested-cv" role="status" style="display:contents">'
            '<div style="content-visibility:hidden"><span style="display:contents">NestedHidden</span></div></div>'
            '<div id="vis-ok" role="status">OK</div>'
            '<button id="shown-btn" hidden style="display:block" type="button">Shown</button>'
            '<div id="dc-vis" role="status" style="display:contents;content-visibility:hidden">DCVisible</div>'
            '<div style="visibility:hidden"><div id="vis-rev" role="status" style="display:contents">'
            '<span style="visibility:visible">Recovered</span></div></div>'
            '<a id="ok-link" href="#ok">Link</a>'
            '<input id="ok-chk" type="checkbox">'
        )
        p_mix = _set_page(pages, "adv-mix", html_mix)
        t_mix = await reg.run(owner, lambda d, path=p_mix: d.open_tab(origin + path, tab_id=t_sh.tab_id))
        q_mix = await reg.run(
            owner,
            lambda d, tid=t_mix.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const snap = await tab.snapshot({ limit: 80 });"
                    "const ids = ["
                    "  'cv-sized-box','dc-in-cv-sized','dc-nested-cv',"
                    "  'vis-ok','shown-btn','dc-vis','vis-rev','ok-link','ok-chk'"
                    "];"
                    "const waits = {};"
                    "for (const id of ids) waits[id] = (await tab.waitFor('#' + id, { state: 'visible', timeoutMs: 150 })).ready;"
                    "return { snap, waits };"
                ),
            ),
        )
        assert q_mix.status == "ok"
        ids_mix = {x["id"] for x in q_mix.script_result["snap"]["items"] if x["id"]}
        waits_mix = q_mix.script_result["waits"]
        hidden_ids = ("cv-sized-box", "dc-in-cv-sized", "dc-nested-cv")
        visible_boxed_ids = ("vis-ok", "shown-btn", "ok-link", "ok-chk")
        boxless_semantic_ids = ("dc-vis", "vis-rev")
        for eid in hidden_ids:
            assert eid not in ids_mix and waits_mix[eid] is False, f"{eid}: snap={eid in ids_mix} wait={waits_mix[eid]}"
        for eid in visible_boxed_ids:
            assert eid in ids_mix and waits_mix[eid] is True, f"{eid}: snap={eid in ids_mix} wait={waits_mix[eid]}"
        for eid in boxless_semantic_ids:
            assert eid in ids_mix and waits_mix[eid] is False, f"{eid}: snap={eid in ids_mix} wait={waits_mix[eid]}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@pytest.mark.asyncio
async def test_r3_session_runtime_aclose_cancel_terminates_remaining_owners_component() -> None:
    started_first = asyncio.Event()
    drivers: list[Any] = []

    class _CancelDriver:
        def __init__(self, *, stall_close: bool) -> None:
            self._open = False
            self._stall_close = stall_close
            self._warning = ""
            self.term_calls = 0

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
            return BrowserStateCache(browser_open=self._open, cleanup_warning=self._warning)

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        async def start(self) -> None:
            self._open = True

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            if self._stall_close:
                started_first.set()
                await asyncio.sleep(30.0)
            self._open = False

        def terminate_sync(self) -> None:
            self.term_calls += 1
            self._open = False
            if self._stall_close:
                self._warning = "profile_cleanup_pending: prof-cancel"

    def _factory(owner: Any, cfg: BrowserConfig) -> Any:
        del owner, cfg
        drv = _CancelDriver(stall_close=(len(drivers) == 0))
        drivers.append(drv)
        return drv

    cfg = BrowserConfig(allow_private_origins=True, close_timeout=10.0)
    rt = BrowserSessionRuntime(cfg)
    rt.registry.configure(factory=_factory)
    o1 = resolve_owner("s-cancel-1", "turn", "inv-1", cfg, binding_id="b1")
    o2 = resolve_owner("s-cancel-2", "turn", "inv-2", cfg, binding_id="b2")
    rt.owners.update({o1.key, o2.key})
    await rt.registry.run(o1, lambda d: asyncio.sleep(0), lazy_start=True)
    await rt.registry.run(o2, lambda d: asyncio.sleep(0), lazy_start=True)
    assert rt.registry.active_quota_count == 2

    task = asyncio.create_task(rt.aclose())
    await started_first.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert len(drivers) == 2
    assert all(not d.is_open for d in drivers)
    assert drivers[0].term_calls >= 1
    assert rt.registry.active_quota_count == 0
    st1 = rt.registry.peek_state(o1.key)
    assert st1 is not None and "profile_cleanup_pending" in st1.cleanup_warning
