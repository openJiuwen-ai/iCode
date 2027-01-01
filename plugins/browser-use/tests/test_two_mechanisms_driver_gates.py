# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real-Chrome acceptance gates for Mechanism A (A01-A11) — Browser Use v0.3."""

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

from icode_browser_use.cdp import CDPTimeout
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.runner import run_query_script, run_write_script
from icode_browser_use.runtime import BrowserRegistry

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Real Chrome + AppContainer gate requires win32")


def _start_server() -> tuple[ThreadingHTTPServer, threading.Thread, str, dict[str, bytes], list[tuple[str, str]]]:
    pages: dict[str, bytes] = {}
    posts: list[tuple[str, str]] = []
    lock = threading.Lock()

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            del format, args

        def do_GET(self) -> None:
            data = pages.get(self.path, b"")
            self.send_response(HTTPStatus.OK if self.path in pages else HTTPStatus.NOT_FOUND)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode("utf-8", errors="replace") if length > 0 else ""
            with lock:
                posts.append((self.path, body))
            if self.path == "/receipt":
                resp = b"ok"
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)
            else:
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


def _cfg(shot_dir: Path, *, origin: str, allow_write: bool = True) -> BrowserConfig:
    return BrowserConfig(
        headless=True,
        allow_private_origins=False,
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}) if allow_write else frozenset(),
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(shot_dir),
        op_timeout=20.0,
        start_timeout=20.0,
        close_timeout=6.0,
    )


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>untouched</title><body>{body}</body>".encode()
    return path


async def _wait_for_posts(posts: list[tuple[str, str]], count: int, timeout_s: float = 0.5) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    while len(posts) < count and loop.time() < deadline:
        await asyncio.sleep(0.02)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a02_a03_a04_prototype_shadowing_submitter_and_svg_links(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "a02", origin=origin)
    owner = resolve_owner("tm2-a02", "turn", "inv-a02", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        cases = [
            # A02: <input name="action"> shadows form.action unless prototype getter is used.
            (
                "shadowActionStable",
                (
                    '<form id="f" method="post" action="/first"><input name="action" value="reserve">'
                    '<input name="price" value="10"><button id="go"><span id="txt">Pay</span></button></form>'
                ),
                "#txt",
                True,
                [("/first", "action=reserve&price=10")],
                "",
            ),
            (
                "shadowActionHover",
                (
                    '<form id="f" method="post" action="/first"><input name="action" value="reserve">'
                    '<input name="price" value="10">'
                    '<button id="go" onmouseenter="f.setAttribute(\'action\',\'/changed\')"><span id="txt">Pay</span></button></form>'
                ),
                "#txt",
                False,
                [],
                "",
            ),
            (
                "shadowActionFixedOverride",
                (
                    '<form id="f" method="post" action="/first"><input name="action" value="reserve">'
                    '<input name="price" value="10">'
                    '<input id="go" type="submit" formaction="/orderA" onmouseenter="f.setAttribute(\'action\',\'/changed\')"></form>'
                ),
                "#go",
                True,
                [("/orderA", "action=reserve&price=10")],
                "",
            ),
            # A03: button type=button -> submit, name change, value change.
            (
                "typeSwitch",
                (
                    '<form id="f" method="post" action="/first"><input name="price" value="10">'
                    '<button id="go" type="button" name="sku" value="P1" onmouseenter="this.type=\'submit\'">Go</button></form>'
                ),
                "#go",
                False,
                [],
                "",
            ),
            (
                "valueSwitch",
                (
                    '<form id="f" method="post" action="/first"><input name="price" value="10">'
                    '<button id="go" type="submit" name="sku" value="P1" onmouseenter="this.value=\'P2\'">Go</button></form>'
                ),
                "#go",
                False,
                [],
                "",
            ),
            (
                "nameSwitch",
                (
                    '<form id="f" method="post" action="/first"><input name="price" value="10">'
                    '<button id="go" type="submit" name="sku" value="P1" onmouseenter="this.name=\'other\'">Go</button></form>'
                ),
                "#go",
                False,
                [],
                "",
            ),
            (
                "enctypeSwitch",
                (
                    '<form id="f" method="post" action="/first" enctype="application/x-www-form-urlencoded">'
                    '<input name="price" value="10">'
                    '<button id="go" type="submit" onmouseenter="f.enctype=\'text/plain\'">Go</button></form>'
                ),
                "#go",
                False,
                [],
                "",
            ),
            # A04: decorative <svg> inside HTML <button> succeeds; SVG <a> is restricted pre-wire.
            (
                "htmlBtnWithDecorativeSvg",
                (
                    '<form id="f" method="post" action="/first"><input name="price" value="10">'
                    '<button id="go" type="submit"><svg width="24" height="24"><rect id="r" width="24" height="24"/></svg>Buy</button></form>'
                ),
                "#r",
                True,
                [("/first", "price=10")],
                "",
            ),
            (
                "svgLinkRestricted",
                (
                    '<svg width="200" height="80"><a id="sl" href="/target">'
                    '<rect id="sr" width="120" height="40"/></a></svg>'
                ),
                "#sr",
                False,
                [],
                "unsupported_capability",
            ),
        ]
        for name, html, sel, expect_ok, expect_posts, expect_code in cases:
            path = _set_page(pages, name, html)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(
                owner,
                lambda d, tid=t.tab_id, s=sel: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=f"const x = await (await tab.one('{s}')).click(); return x;",
                ),
            )
            await _wait_for_posts(posts, 1, timeout_s=0.25)
            if expect_ok:
                assert z.status == "ok", f"{name}: {z.stop_reason}"
                assert posts == expect_posts, f"{name}: got {posts}, expected {expect_posts}"
            else:
                assert z.status == "error", f"{name}: expected error, got {z}"
                assert all(a.dispatch == "not_sent" for a in z.actions), f"{name}: {z.actions}"
                assert posts == [], f"{name}: unexpected POST {posts}"
                if expect_code:
                    assert expect_code in str(z.stop_reason), f"{name}: {z.stop_reason}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a05_a06_a09_positive_press_allowlist_and_catch_halt(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "a05", origin=origin)
    owner = resolve_owner("tm2-a05", "turn", "inv-a05", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # A05 (7b94 approved narrowing): ALL real Enter keys (including <textarea>, Return, NumpadEnter, \r, \n)
        # and control chars are rejected pre-focus. Multiline final text uses fill(); buttons use explicit click().
        html = (
            '<form id="f" method="post" action="/first">'
            '<input id="txt" type="text" name="q" value="a" onfocus="document.title+=\':f-txt\'">'
            '<input id="chk" type="checkbox" onfocus="document.title+=\':f-chk\'">'
            '<textarea id="ta" onfocus="document.title+=\':f-ta\'">x</textarea>'
            '<textarea id="ta_empty" onfocus="document.title+=\':f-tae\'"></textarea>'
            '<button id="btn" type="submit" onfocus="document.title+=\':f-btn\'">Go</button>'
            "</form>"
            '<button id="next" type="button" onclick="fetch(\'/next\',{method:\'POST\'})">Next</button>'
        )
        path = _set_page(pages, "allowlist", html)
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)

        # Positive text editing via fill() (multiline L01 blank & pre-filled) + Tab/Shift+Tab/Escape navigation + click.
        z_ok = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "await (await tab.one('#ta')).fill('line1\\nline2\\n中文');"
                    "await (await tab.one('#ta_empty')).fill('a\\nb\\n第二行');"
                    "await (await tab.one('#txt')).fill('   a');"
                    "await (await tab.one('#txt')).press('Tab');"
                    "await (await tab.one('#chk')).press('Shift+Tab');"
                    "await (await tab.one('#txt')).press('Escape');"
                    "return {"
                    "txt: await (await tab.one('#txt')).value(),"
                    "ta: await (await tab.one('#ta')).value(),"
                    "tae: await (await tab.one('#ta_empty')).value()"
                    "};"
                ),
            ),
        )
        assert z_ok.status == "ok", z_ok.stop_reason
        assert z_ok.script_result == {
            "txt": "   a",
            "ta": "line1\nline2\n中文",
            "tae": "a\nb\n第二行",
        }, repr(z_ok.script_result)
        assert posts == []

        # Negative matrix: ALL restricted keys (Enter aliases, Space, editing/char keys, control chars)
        # rejected pre-focus AND try/catch cannot fire #next (A09).
        for sel, key in [
            ("#ta", "Enter"),
            ("#ta", "Return"),
            ("#ta", "NumpadEnter"),
            ("#ta", "\r"),
            ("#ta", "\n"),
            ("#ta", "Backspace"),
            ("#txt", "Enter"),
            ("#txt", " "),
            ("#txt", "Space"),
            ("#txt", "Spacebar"),
            ("#txt", "a"),
            ("#txt", "Backspace"),
            ("#txt", "ArrowLeft"),
            ("#txt", "\x00"),
            ("#txt", "\x7f"),
            ("#btn", "Enter"),
            ("#btn", " "),
            ("#btn", "Space"),
            ("#btn", "Spacebar"),
            ("#chk", " "),
            ("#chk", "Space"),
            ("#btn", "UnknownKeyAlias"),
        ]:
            t_neg = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p, tab_id=t.tab_id))
            posts.clear()
            js_key = json.dumps(key)
            z_neg = await reg.run(
                owner,
                lambda d, tid=t_neg.tab_id, s=sel, k=js_key: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        f"try {{ await (await tab.one('{s}')).press({k}); }} catch (e) {{}}"
                        "await (await tab.one('#next')).click();"
                        "return 'escaped';"
                    ),
                ),
            )
            await _wait_for_posts(posts, 1, timeout_s=0.2)
            assert z_neg.status == "error", f"{sel}/{key}: {z_neg}"
            assert all(a.dispatch == "not_sent" for a in z_neg.actions), f"{sel}/{key}: {z_neg.actions}"
            assert posts == [], f"{sel}/{key}: catch leaked write {posts}"
            # Verify focus callback did NOT even run!
            tq = await reg.run(
                owner,
                lambda d, tid=t_neg.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await tab.title()"
                ),
            )
            assert tq.script_result == "untouched", f"{sel}/{key}: focus fired ({tq.script_result!r})"

        # Replacement positive path: explicit click() submits /first once.
        t_pos = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p, tab_id=t.tab_id))
        posts.clear()
        z_pos = await reg.run(
            owner,
            lambda d, tid=t_pos.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#btn')).click();"
            ),
        )
        await _wait_for_posts(posts, 1, timeout_s=0.3)
        assert z_pos.status == "ok"
        assert posts == [("/first", "q=a")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a07_release_authority_three_cancellation_points(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "a07", origin=origin)
    owner = resolve_owner("tm2-a07", "turn", "inv-a07", cfg)
    reg = BrowserRegistry(config=cfg)
    card_html = (
        "<div id=\"card\" onclick=\"if(event.target===this)fetch('/card',{method:'POST'})\">"
        '<button style="position:absolute;left:200px;top:200px;width:180px;height:50px" id="go">Go</button></div>'
    )
    try:
        # 1. Cancel while release_authorized BEFORE mouseReleased hits wire -> ZERO mouseReleased, quarantined!
        path = _set_page(pages, "auth_before_wire", card_html)
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
        old_send = client.send
        wire: list[str] = []
        sig = asyncio.Event()

        async def _wrap_before_rel(method: str, params: dict[str, Any] | None = None, **kw: Any) -> Any:
            ev_t = (params or {}).get("type", "")
            if ev_t == "mouseReleased":
                sig.set()
                await asyncio.sleep(10)
            if ev_t == "mousePressed":
                wire.append(ev_t)
            return await old_send(method, params, **kw)

        client.send = _wrap_before_rel  # type: ignore[method-assign]
        posts.clear()
        try:
            task = asyncio.create_task(
                reg.run(
                    owner,
                    lambda d, tid=t.tab_id: run_write_script(
                        d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
                    ),
                )
            )
            await asyncio.wait_for(sig.wait(), 5.0)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            client.send = old_send  # type: ignore[method-assign]
        assert wire == ["mousePressed"], f"Expected 0 mouseReleased when cancelled before wire, got {wire}"
        assert posts == []
        assert reg.active_quota_count == 0

        # 2. Cancel AFTER mouseReleased hits wire -> exactly 1 mouseReleased, ZERO second release!
        t2 = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        client2 = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
        old_send2 = client2.send
        wire2: list[str] = []

        async def _wrap_after_rel(method: str, params: dict[str, Any] | None = None, **kw: Any) -> Any:
            ev_t = (params or {}).get("type", "")
            if ev_t in {"mousePressed", "mouseReleased"}:
                wire2.append(ev_t)
            ans = await old_send2(method, params, **kw)
            if ev_t == "mouseReleased":
                raise CDPTimeout(method, 1.0)
            return ans

        client2.send = _wrap_after_rel  # type: ignore[method-assign]
        try:
            z2 = await reg.run(
                owner,
                lambda d, tid=t2.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
                ),
            )
            assert z2.status == "error" and z2.actions and z2.actions[0].dispatch == "unknown"
        finally:
            client2.send = old_send2  # type: ignore[method-assign]
        assert wire2 == ["mousePressed", "mouseReleased"], f"Expected single release, got {wire2}"
        assert reg.active_quota_count == 0
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a02_a04_empty_target_and_same_value_override(tmp_path: Path) -> None:
    srv, thread, origin, pages, _posts = _start_server()
    cfg = _cfg(tmp_path / "a02_a04", origin=origin)
    owner = resolve_owner("tm2-a02-a04", "turn", "inv-a02-a04", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. btn-equal: adding same-value formaction="/first" MUST succeed (no false reject).
        eq_html = (
            '<form id="f" method="post" action="/first" target="fa">'
            '<input name="price" value="10">'
            '<button id="go" type="submit" onmouseenter="this.setAttribute(\'formaction\',\'/first\')">Go</button>'
            '</form><iframe name="fa" src="about:blank"></iframe><iframe name="fb" src="about:blank"></iframe>'
        )
        p_eq = _set_page(pages, "btn_equal", eq_html)
        t = await reg.run(owner, lambda d, p=p_eq: d.open_tab(origin + p), lazy_start=True)
        z_eq = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
            ),
        )
        assert z_eq.status == "ok", z_eq.stop_reason

        # 2. Empty target="" / formtarget="" falls back to <base target="fb"> instead of _self!
        for case_name, html, sel in [
            (
                "emptyFormTargetHover",
                (
                    '<base target="fb">'
                    '<form id="f" method="post" action="/receipt" target="fa">'
                    '<input name="price" value="10">'
                    '<button id="go" type="submit" formtarget="fa" '
                    "onmouseenter=\"this.setAttribute('formtarget','')\">Go</button>"
                    '</form><iframe name="fa" src="about:blank"></iframe><iframe name="fb" src="about:blank"></iframe>'
                ),
                "#go",
            ),
            (
                "emptyFormTargetOnFormHover",
                (
                    '<base target="fb">'
                    '<form id="f" method="post" action="/receipt" target="fa">'
                    '<input name="price" value="10">'
                    '<button id="go" type="submit" '
                    "onmouseenter=\"f.setAttribute('target','')\">Go</button>"
                    '</form><iframe name="fa" src="about:blank"></iframe><iframe name="fb" src="about:blank"></iframe>'
                ),
                "#go",
            ),
            (
                "emptyLinkTargetHover",
                (
                    '<base target="fb">'
                    '<a id="lnk" href="/receipt" target="fa" '
                    "onmouseenter=\"this.setAttribute('target','')\">Go</a>"
                    '<iframe name="fa" src="about:blank"></iframe><iframe name="fb" src="about:blank"></iframe>'
                ),
                "#lnk",
            ),
        ]:
            p = _set_page(pages, case_name, html)
            t_c = await reg.run(owner, lambda d, p=p: d.open_tab(origin + p, tab_id=t.tab_id))
            z_c = await reg.run(
                owner,
                lambda d, tid=t_c.tab_id, s=sel: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('{s}')).click();"
                ),
            )
            assert z_c.status == "error", f"{case_name}: expected error, got {z_c}"
            assert all(a.dispatch == "not_sent" for a in z_c.actions), f"{case_name}: {z_c.actions}"
            # Verify iframe fb did NOT receive navigation!
            q_fb = await reg.run(
                owner,
                lambda d, tid=t_c.tab_id: d._require_client().send(
                    "Runtime.evaluate",
                    {
                        "expression": "document.querySelector('iframe[name=fb]').contentWindow.location.href",
                        "returnByValue": True,
                    },
                    session_id=d._require_tab(tid).session_id,
                ),
            )
            assert q_fb["result"]["value"] == "about:blank", f"{case_name}: leaked to fb: {q_fb}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a07_edit_key_focus_hijack_and_tab_progression(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "a07_key", origin=origin)
    owner = resolve_owner("tm2-a07-key", "turn", "inv-a07-key", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Editing/character keys rejected pre-focus (0 keyDown, 0 keyUp, 0 /other, not_sent).
        hijack_html = (
            '<input id="a" type="text" value="x">'
            '<input id="b" type="text" value="y">'
            "<script>"
            "window.__ups = [];"
            "window.addEventListener('keyup', e => window.__ups.push(e.target.id + ':' + e.key));"
            "document.getElementById('a').addEventListener('keydown', e => {"
            "  if (e.key === 'a' || e.key === ' ') {"
            "    Promise.resolve().then(() => document.getElementById('b').focus());"
            "  }"
            "});"
            "document.getElementById('b').addEventListener('keyup', () => fetch('/other', {method:'POST'}));"
            "</script>"
        )
        p_h = _set_page(pages, "key_hijack", hijack_html)
        for key in ("a", "Space", "Backspace"):
            t = await reg.run(owner, lambda d, p=p_h: d.open_tab(origin + p), lazy_start=True)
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
            posts.clear()
            try:
                z = await reg.run(
                    owner,
                    lambda d, tid=t.tab_id, k=key: run_write_script(
                        d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('#a')).press('{k}');"
                    ),
                )
            finally:
                client.send = old_send  # type: ignore[method-assign]
            await _wait_for_posts(posts, 1, timeout_s=0.15)
            assert z.status == "error" and z.actions and z.actions[0].dispatch == "not_sent", f"{key}: {z}"
            assert wire_keys == [], f"{key}: leaked key wire event! wire={wire_keys}"
            assert posts == [], f"{key}: leaked /other POST! posts={posts}"

        # 2. Positive control: Tab & Shift+Tab normal same-document focus progression succeeds.
        tab_html = '<input id="i1" type="text"><input id="i2" type="text">'
        p_t = _set_page(pages, "tab_ok", tab_html)
        t2 = await reg.run(owner, lambda d, p=p_t: d.open_tab(origin + p), lazy_start=True)
        z_tab = await reg.run(
            owner,
            lambda d, tid=t2.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "await (await tab.one('#i1')).press('Tab');"
                    "await (await tab.one('#i2')).press('Shift+Tab');"
                    "return 'ok';"
                ),
            ),
        )
        assert z_tab.status == "ok", z_tab.stop_reason
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a09_all_seven_ops_catch_read_then_halt_plus_local_js_exception(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "a09_7", origin=origin)
    owner = resolve_owner("tm2-a09-7", "turn", "inv-a09-7", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<button id="bad_btn" disabled type="button">Dis</button>'
            '<input id="bad_inp" disabled type="text" value="x">'
            '<select id="bad_sel" disabled><option value="1">One</option></select>'
            '<button id="next" type="button" onclick="fetch(\'/continued\',{method:\'POST\'})">Next</button>'
            '<button id="detach" type="button" onclick="document.getElementById(\'gone\').remove()">D</button>'
            '<div id="gone" style="display:none">Hidden</div>'
        )
        p = _set_page(pages, "a09_all7", html)
        t = await reg.run(owner, lambda d, p=p: d.open_tab(origin + p), lazy_start=True)

        # Ordinary local JS exception MUST NOT halt broker writes.
        posts.clear()
        z_local = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "try { throw new Error('local-only'); } catch (e) {}"
                    "await (await tab.one('#next')).click();"
                    "return 'recovered';"
                ),
            ),
        )
        await _wait_for_posts(posts, 1, timeout_s=0.3)
        assert z_local.status == "ok" and z_local.script_result == "recovered"
        assert posts == [("/continued", "")]

        # All 7 write ops reject inside _execute_write -> catch may perform safe read (tab.title()), yet ANY subsequent write / finally / close MUST halt!
        reject_exprs = [
            ("click", "await (await tab.one('#bad_btn')).click();"),
            ("fill", "await (await tab.one('#bad_inp')).fill('hello');"),
            ("selectValue", "await (await tab.one('#bad_sel')).selectValue('1');"),
            ("press", "await (await tab.one('#bad_btn')).press('Enter');"),
            ("scroll", "await (await tab.one('#gone')).scroll();"),
            ("respondDialog", "await tab.respondDialog(true);"),
            ("tabClose", "await tab.close(); await tab.close();"),
        ]
        for label, expr in reject_exprs:
            reuse_tid = t.tab_id if label != "tabClose" else None
            t_i = await reg.run(owner, lambda d, p=p, rt=reuse_tid: d.open_tab(origin + p, tab_id=rt))
            posts.clear()
            if label == "scroll":
                code_body = (
                    "const nextBtn = await tab.one('#next');"
                    "const h = await tab.one('#gone');"
                    "await (await tab.one('#detach')).click();"
                    "let seenTitle = '';"
                    "try { await h.scroll(); } catch (err) { seenTitle = 'caught'; }"
                    "try { await nextBtn.click(); } finally {}"
                    "return seenTitle;"
                )
            else:
                code_body = (
                    "const nextBtn = await tab.one('#next');"
                    "let seenTitle = '';"
                    f"try {{ {expr} }} catch (err) {{ seenTitle = 'caught'; }}"
                    "try { await nextBtn.click(); } finally {}"
                    "return seenTitle;"
                )
            z_i = await reg.run(
                owner,
                lambda d, tid=t_i.tab_id, cb=code_body: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=cb,
                ),
            )
            await _wait_for_posts(posts, 1, timeout_s=0.15)
            assert z_i.status == "error", f"{label}: expected error, got {z_i}"
            assert "write_halted" in str(z_i.stop_reason), f"{label}: {z_i.stop_reason}"
            assert posts == [], f"{label}: catch leaked /continued POST! posts={posts}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a11_inflight_task_cancel_four_points(tmp_path: Path) -> None:
    """Real adapter.browser_run + BrowserSessionRuntime 4-point asyncio.Task.cancel() check."""
    from chrys.extensions import ToolContext
    from icode_browser_use import adapter

    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "a11", origin=origin)
    runtime = adapter.BrowserSessionRuntime(config=cfg)
    ctx = ToolContext.for_testing(
        cwd=tmp_path,
        session_id="tm2-a11",
        invocation_type="turn",
        invocation_id="inv-a11",
        binding_id="b-a11",
        inputs={"helper": str(HELPER_EXE)},
        runtime=runtime,
    )
    html = (
        "<div id=\"card\" onclick=\"if(event.target===this)fetch('/card',{method:'POST'})\">"
        '<button style="position:absolute;left:200px;top:200px;width:180px;height:50px" id="go">Go</button></div>'
    )
    p = _set_page(pages, "a11_card", html)
    try:
        # 4 cancel points: after prepare (mouseMoved), after mousePressed, release_authorized before mouseReleased, after mouseReleased on wire.
        for point, expect_releases in [
            ("after_prepare", 0),
            ("after_down", 0),
            ("before_up_wire", 0),
            ("after_up_wire", 1),
        ]:
            opened = json.loads(await adapter.browser_open(ctx, f"{origin}{p}"))
            tid = str(opened["tab_id"])
            owner = adapter._resolve_owner(ctx, runtime.registry)
            client = await runtime.registry.run(owner, lambda d: asyncio.sleep(0, result=d._client))
            old_send = client.send
            wire: list[str] = []
            sig = asyncio.Event()

            async def _wrap(
                method: str,
                params: dict[str, Any] | None = None,
                _old=old_send,
                _w=wire,
                _s=sig,
                _pt=point,
                **kw: Any,
            ) -> Any:
                ev_t = str((params or {}).get("type") or "")
                if _pt == "after_prepare" and ev_t == "mouseMoved":
                    ans = await _old(method, params, **kw)
                    _w.append(ev_t)
                    _s.set()
                    await asyncio.sleep(10)
                    return ans
                if _pt == "after_down" and ev_t == "mousePressed":
                    ans = await _old(method, params, **kw)
                    _w.append(ev_t)
                    _s.set()
                    await asyncio.sleep(10)
                    return ans
                if _pt == "before_up_wire" and ev_t == "mouseReleased":
                    _s.set()
                    await asyncio.sleep(10)
                if ev_t in {"mousePressed", "mouseReleased"}:
                    _w.append(ev_t)
                ans = await _old(method, params, **kw)
                if _pt == "after_up_wire" and ev_t == "mouseReleased":
                    _s.set()
                    await asyncio.sleep(10)
                return ans

            client.send = _wrap  # type: ignore[method-assign]
            posts.clear()
            try:
                task = asyncio.create_task(
                    adapter.browser_run(
                        ctx,
                        tid,
                        "return await (await tab.one('#go')).click();",
                        "A11 cancel test",
                    )
                )
                await asyncio.wait_for(sig.wait(), 5.0)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            finally:
                client.send = old_send  # type: ignore[method-assign]
            releases = sum(1 for x in wire if x == "mouseReleased")
            assert releases == expect_releases, f"{point}: expected {expect_releases} releases, got wire={wire}"
            expect_quota = 1 if point == "after_prepare" else 0
            assert runtime.registry.active_quota_count == expect_quota, (
                f"{point}: expected quota={expect_quota}, got {runtime.registry.active_quota_count}"
            )
    finally:
        await runtime.aclose()
        assert runtime.registry.active_quota_count == 0
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a04_named_window_swap_and_unverifiable_target(tmp_path: Path) -> None:
    """C01/C02/C03: bind named target contentWindow, reject swap/ambiguous/cross-origin, allow stable."""
    srv, thread, origin, pages, posts = _start_server()
    srv2, thread2, origin2, pages2, _posts2 = _start_server()
    cfg = _cfg(tmp_path / "a04_named", origin=origin)
    owner = resolve_owner("tm2-a04-named", "turn", "inv-a04-named", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        pages2["/x"] = b"<!doctype html><meta charset=utf-8><title>x</title><body>x</body>"
        pages["/aa"] = b"<!doctype html><meta charset=utf-8><title>aa</title><body>aa</body>"
        pages["/bb"] = b"<!doctype html><meta charset=utf-8><title>bb</title><body>bb</body>"
        # 1. Hover swaps iframe contentWindow.name -> not_sent, 0 POSTs to /bb.
        hover_html = (
            '<form id="f" method="post" action="/bb" target="aa">'
            '<input name="x" value="1">'
            '<button id="go" type="submit" onmouseenter="f1.contentWindow.name=\'old\';'
            "f2.contentWindow.name='aa'\">Go</button></form>"
            '<iframe id="f1" name="aa" src="/aa"></iframe><iframe id="f2" name="zz" src="/bb"></iframe>'
        )
        p_h = _set_page(pages, "named_hover", hover_html)
        t = await reg.run(owner, lambda d, p=p_h: d.open_tab(origin + p), lazy_start=True)
        posts.clear()
        z_h = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
            ),
        )
        await _wait_for_posts(posts, 1, timeout_s=0.15)
        assert z_h.status == "error" and all(a.dispatch == "not_sent" for a in z_h.actions)
        assert posts == []

        # 2. Mousedown swaps iframe contentWindow.name -> suppress mouseReleased, unknown, alive=False, 0 POSTs to /bb.
        down_html = (
            '<form id="f" method="post" action="/bb" target="aa">'
            '<input name="x" value="1">'
            '<button id="go" type="submit" onmousedown="f1.contentWindow.name=\'old\';'
            "f2.contentWindow.name='aa'\">Go</button></form>"
            '<iframe id="f1" name="aa" src="/aa"></iframe><iframe id="f2" name="zz" src="/bb"></iframe>'
        )
        p_d = _set_page(pages, "named_down", down_html)
        t_d = await reg.run(owner, lambda d, p=p_d: d.open_tab(origin + p, tab_id=t.tab_id))
        client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
        old_send = client.send
        wire: list[str] = []

        async def _spy_d(method: str, params: dict[str, Any] | None = None, **kw: Any) -> Any:
            if method == "Input.dispatchMouseEvent":
                ev_t = str((params or {}).get("type") or "")
                if ev_t in {"mousePressed", "mouseReleased"}:
                    wire.append(ev_t)
            return await old_send(method, params, **kw)

        client.send = _spy_d  # type: ignore[method-assign]
        posts.clear()
        try:
            z_d = await reg.run(
                owner,
                lambda d, tid=t_d.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
                ),
            )
        finally:
            client.send = old_send  # type: ignore[method-assign]
        await _wait_for_posts(posts, 1, timeout_s=0.15)
        assert z_d.status == "error" and z_d.actions and z_d.actions[0].dispatch == "unknown"
        assert "mouseReleased" not in wire
        assert posts == []
        assert reg.active_quota_count == 0

        # 3. Stable named target via <base target="aa"> succeeds.
        stable_html = (
            '<base target="aa">'
            '<form id="f" method="post" action="/receipt"><input name="x" value="1">'
            '<button id="go" type="submit">Go</button></form>'
            '<iframe name="aa" src="/aa"></iframe>'
        )
        p_s = _set_page(pages, "named_stable", stable_html)
        t_s = await reg.run(owner, lambda d, p=p_s: d.open_tab(origin + p), lazy_start=True)
        posts.clear()
        z_s = await reg.run(
            owner,
            lambda d, tid=t_s.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
            ),
        )
        await _wait_for_posts(posts, 1, timeout_s=0.3)
        assert z_s.status == "ok", z_s.stop_reason
        assert posts == [("/receipt", "x=1")]

        # 4. Ambiguous duplicate named iframe -> rejected pre-wire (unsupported_capability).
        amb_html = (
            '<form id="f" method="post" action="/receipt" target="dup"><button id="go" type="submit">Go</button></form>'
            '<iframe name="dup" src="/aa"></iframe><iframe name="dup" src="/bb"></iframe>'
        )
        p_a = _set_page(pages, "named_amb", amb_html)
        t_a = await reg.run(owner, lambda d, p=p_a: d.open_tab(origin + p, tab_id=t_s.tab_id))
        z_a = await reg.run(
            owner,
            lambda d, tid=t_a.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
            ),
        )
        assert z_a.status == "error" and "unsupported_capability" in str(z_a.stop_reason)
        assert all(a.dispatch == "not_sent" for a in z_a.actions)

        # 5. Cross-origin named iframe -> rejected pre-wire (unsupported_capability).
        xo_html = (
            '<form id="f" method="post" action="/receipt" target="xo"><button id="go" type="submit">Go</button></form>'
            f'<iframe name="xo" src="{origin2}/x"></iframe>'
        )
        p_x = _set_page(pages, "named_xo", xo_html)
        t_x = await reg.run(owner, lambda d, p=p_x: d.open_tab(origin + p, tab_id=t_s.tab_id))
        await asyncio.sleep(0.15)
        z_x = await reg.run(
            owner,
            lambda d, tid=t_x.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
            ),
        )
        assert z_x.status == "error" and "unsupported_capability" in str(z_x.stop_reason)
        assert all(a.dispatch == "not_sent" for a in z_x.actions)
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
        _stop_server(srv2, thread2)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a06_onfocus_value_change_rejected_and_autoselect_ok(tmp_path: Path) -> None:
    """C04/C05/C06/C31: reject any value change during focus prep; allow selection-only autoSelect."""
    srv, thread, origin, pages, _posts = _start_server()
    cfg = _cfg(tmp_path / "a06_val", origin=origin)
    owner = resolve_owner("tm2-a06-val", "turn", "inv-a06-val", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        for case_name, tag_html, expect_ok, expect_val in [
            ("inp_human", '<input id="f" value="draft" onfocus="this.value+=\'+human\'">', False, "draft+human"),
            (
                "ta_human",
                '<textarea id="f" onfocus="this.value+=\'+human\'">draft</textarea>',
                False,
                "draft+human",
            ),
            ("inp_upper", '<input id="f" value="draft" onfocus="this.value=this.value.toUpperCase()">', False, "DRAFT"),
            (
                "ta_upper",
                '<textarea id="f" onfocus="this.value=this.value.toUpperCase()">draft</textarea>',
                False,
                "DRAFT",
            ),
            ("inp_autoselect", '<input id="f" value="old" onfocus="this.select()">', True, "NEW"),
        ]:
            p = _set_page(pages, case_name, tag_html)
            t = await reg.run(owner, lambda d, p=p: d.open_tab(origin + p), lazy_start=True)
            z = await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#f')).fill('NEW');"
                ),
            )
            q = await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#f')).value();"
                ),
            )
            if expect_ok:
                assert z.status == "ok", f"{case_name}: {z.stop_reason}"
                assert q.script_result == expect_val, f"{case_name}: got {q.script_result!r}"
            else:
                assert z.status == "error", f"{case_name}: expected error, got {z}"
                assert all(a.dispatch == "not_sent" for a in z.actions), f"{case_name}: {z.actions}"
                assert q.script_result == expect_val, f"{case_name}: value overwritten! {q.script_result!r}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a07_tab_shift_tab_script_into_iframe_and_same_doc_ok(tmp_path: Path) -> None:
    """C07/C08: Tab, Shift+Tab, and script focus leaving top document deny keyUp and quarantine."""
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "a07_iframe", origin=origin)
    owner = resolve_owner("tm2-a07-iframe", "turn", "inv-a07-iframe", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        pages["/child"] = (
            b"<!doctype html><meta charset=utf-8><input id='c' onkeyup=\"fetch('/child',{method:'POST'})\">"
        )
        # Tab into iframe
        p_tab = _set_page(pages, "tab_iframe", '<input id="a"><iframe id="fr" src="/child"></iframe>')
        # Shift+Tab into iframe
        p_stab = _set_page(pages, "stab_iframe", '<iframe id="fr" src="/child"></iframe><input id="a">')
        # Script focus into iframe on keydown (preventDefault so default Tab does not override focus).
        p_js = _set_page(
            pages,
            "js_iframe",
            "<input id=\"a\" onkeydown=\"event.preventDefault();if(event.key==='Tab')document.getElementById('fr').contentDocument.getElementById('c').focus()\">"
            '<iframe id="fr" src="/child"></iframe>',
        )
        for name, p_cur, key in [
            ("tab", p_tab, "Tab"),
            ("shift_tab", p_stab, "Shift+Tab"),
            ("script", p_js, "Tab"),
        ]:
            t = await reg.run(owner, lambda d, p=p_cur: d.open_tab(origin + p), lazy_start=True)
            await asyncio.sleep(0.15)
            client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
            old_send = client.send
            wire: list[str] = []

            async def _spy_k(
                method: str, params: dict[str, Any] | None = None, _old=old_send, _w=wire, **kw: Any
            ) -> Any:
                if method == "Input.dispatchKeyEvent":
                    _w.append(str((params or {}).get("type") or ""))
                return await _old(method, params, **kw)

            client.send = _spy_k  # type: ignore[method-assign]
            posts.clear()
            try:
                z = await reg.run(
                    owner,
                    lambda d, tid=t.tab_id, k=key: run_write_script(
                        d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('#a')).press('{k}');"
                    ),
                )
            finally:
                client.send = old_send  # type: ignore[method-assign]
            await _wait_for_posts(posts, 1, timeout_s=0.15)
            assert z.status == "error" and z.actions and z.actions[0].dispatch == "unknown", f"{name}: {z}"
            assert wire == ["keyDown"], f"{name}: expected only keyDown, got {wire}"
            assert posts == [], f"{name}: leaked /child POST! {posts}"
            assert reg.active_quota_count == 0

        # Same-doc positive control
        p_ok = _set_page(
            pages,
            "tab_same",
            '<input id="a"><input id="b" onkeyup="fetch(\'/same\',{method:\'POST\'})">',
        )
        t_ok = await reg.run(owner, lambda d, p=p_ok: d.open_tab(origin + p), lazy_start=True)
        posts.clear()
        z_ok = await reg.run(
            owner,
            lambda d, tid=t_ok.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#a')).press('Tab');"
            ),
        )
        await _wait_for_posts(posts, 1, timeout_s=0.25)
        assert z_ok.status == "ok", z_ok.stop_reason
        assert posts == [("/same", "")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a06_c06_c31_cross_call_boundary_and_host_readonly_enforcement(tmp_path: Path) -> None:
    """C06/C31: identical ordinary fill() gets identical driver decision across intents; host read-only blocks writes."""
    from icode_browser_use.protocol import BrowserError

    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "c06_rw", origin=origin, allow_write=True)
    cfg_ro = _cfg(tmp_path / "c06_ro", origin=origin, allow_write=False)
    owner = resolve_owner("tm2-c06", "turn", "inv-c06", cfg)
    owner_ro = resolve_owner("tm2-c06-ro", "turn", "inv-c06-ro", cfg_ro)
    reg = BrowserRegistry(config=cfg)
    reg_ro = BrowserRegistry(config=cfg_ro)
    try:
        html = (
            '<input id="f" type="text" value="orig">'
            '<button id="mutate" type="button" onclick="document.getElementById(\'f\').value=\'orig+human\'">M</button>'
            "<button id=\"save\" type=\"button\" onclick=\"fetch('/saved',{method:'POST',body:document.getElementById('f').value})\">S</button>"
        )
        p = _set_page(pages, "c06", html)

        # Cross-call mutation between read() and ordinary fill(text): driver receives identical API call
        # regardless of whether prompt intent is "replace" or "preserve" -> behaves identically (overwrites).
        observed_vals: list[str] = []
        for _intent in ("replace", "preserve"):
            t = await reg.run(owner, lambda d, p=p: d.open_tab(origin + p), lazy_start=True)
            _old = await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#f')).value();"
                ),
            )
            # Simulate external/user change between separate calls.
            await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#mutate')).click();"
                ),
            )
            z_fill = await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#f')).fill('AGENT');"
                ),
            )
            assert z_fill.status == "ok", z_fill.stop_reason
            q_after = await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#f')).value();"
                ),
            )
            observed_vals.append(str(q_after.script_result))
        assert observed_vals == ["AGENT", "AGENT"]

        # Host read-only enforcement (write_allowed_origins empty): 0 writes, policy_denied.
        posts.clear()
        t_ro = await reg_ro.run(owner_ro, lambda d, p=p: d.open_tab(origin + p), lazy_start=True)
        with pytest.raises(BrowserError) as exc_ro:
            await reg_ro.run(
                owner_ro,
                lambda d, tid=t_ro.tab_id: run_write_script(
                    d, owner_ro, cfg_ro, tab_id=tid, code="return await (await tab.one('#f')).fill('BLOCKED');"
                ),
            )
        assert exc_ro.value.code == "policy_denied"
        q_ro = await reg_ro.run(
            owner_ro,
            lambda d, tid=t_ro.tab_id: run_query_script(
                d, owner_ro, cfg_ro, tab_id=tid, code="return await (await tab.one('#f')).value();"
            ),
        )
        assert q_ro.script_result == "orig"
        assert posts == []
    finally:
        await reg.close(owner.key)
        await reg_ro.close(owner_ro.key)
        _stop_server(srv, thread)


@WIN32_ONLY
def test_a11_real_chrys_session_host_cancel_current_turn_four_points(tmp_path: Path) -> None:
    """C14/A11: real installed icode/browser-use plugin inside isolated ChrysSessionHost cancelled via host.cancel_current_turn()."""
    import os
    import shutil
    import subprocess

    srv, thread, origin, pages, posts = _start_server()
    html = (
        "<div id=\"card\" onclick=\"if(event.target===this)fetch('/card',{method:'POST'})\">"
        '<button style="position:absolute;left:200px;top:200px;width:180px;height:50px" id="go">Go</button></div>'
    )
    p = _set_page(pages, "c14_card", html)

    appdata = tmp_path / "appdata"
    chrys_dir = appdata / "chrys"
    (chrys_dir / "agents").mkdir(parents=True)
    (chrys_dir / "models").mkdir(parents=True)
    (chrys_dir / "sessions").mkdir(parents=True)
    (chrys_dir / "agents" / "CancelHost.yaml").write_text(
        "id: CancelHost\nname: CancelHost\ndescription: C14 cancel host\n"
        "instructions: Execute browser tool calls.\n"
        "tools:\n  builtins: []\n  mcp: []\n"
        "skills:\n  paths: []\n  inline: []\n"
        "  auto_load_user_agents_skills: false\n  auto_load_cwd_agents_skills: false\n"
        "memory:\n  files: []\n  folders: []\n",
        encoding="utf-8",
    )
    (chrys_dir / "settings.yaml").write_text("schema_version: 1\nmodel: mock\n", encoding="utf-8")
    (chrys_dir / "models" / "mock.yaml").write_text(
        "id: mock\nname: mock\nprovider: mock\nmodel_id: deepseek-flash\nstream: false\n", encoding="utf-8"
    )
    wd = tmp_path / "wd"
    wd.mkdir()

    env = dict(os.environ)
    env["APPDATA"] = str(appdata)
    env["HOME"] = str(appdata)
    env["USERPROFILE"] = str(appdata)
    env["CHRYS_CONFIG_DIR"] = str(chrys_dir)
    env["ICODE_BROWSER_HEADLESS"] = "1"
    env["ICODE_BROWSER_ALLOWED_ORIGINS"] = origin
    env["ICODE_BROWSER_WRITE_ORIGINS"] = origin
    env["ICODE_BROWSER_ALLOW_PRIVATE"] = "0"
    env["ICODE_BROWSER_HELPER_PATH"] = str(HELPER_EXE)
    env["ICODE_BROWSER_CHROME_PATH"] = "C:/Program Files/Google/Chrome/Application/chrome.exe"

    def _cli_apply(args: list[str]) -> None:
        pr = subprocess.run(
            ["uv", "run", "--no-sync", "icode", *args, "--json"],
            cwd=str(PLUGIN_ROOT.parents[1]),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            timeout=60.0,
            check=False,
        )
        assert pr.returncode in (0, 2), f"{args}: {pr.stdout}\n{pr.stderr}"
        data = json.loads(pr.stdout)
        if data.get("status") == "confirmation_required":
            dig = str(data["plan"]["plan_digest"])
            ap = subprocess.run(
                ["uv", "run", "--no-sync", "icode", *args, "--confirm", dig, "--json"],
                cwd=str(PLUGIN_ROOT.parents[1]),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=env,
                timeout=60.0,
                check=False,
            )
            assert ap.returncode == 0, f"{args}: {ap.stdout}\n{ap.stderr}"

    child_code = r"""
import asyncio, json, sys, time
import chrys.orchestration.engine.build.builder as builder_module
from chrys.app.cli import headless
from chrys.foundation.models.session_surface import SessionSurface
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile

cfg = json.loads(sys.argv[1])
wd = cfg["wd"]
url = cfg["url"]

active_state = {"point": "", "sig": None, "wire": [], "registries": [], "hooked_mods": []}
orig_cdp_sends = {}
orig_br_runs = {}

def _hook_loaded():
    for mod in list(sys.modules.values()):
        mfile = str(getattr(mod, "__file__", "") or "")
        mname = str(getattr(mod, "__name__", "") or "")
        if "icode_browser_use" not in mname and not mname.startswith("_icode_plugin_") and "browser-use" not in mfile and "browser_use" not in mfile:
            continue
        br_cls = getattr(mod, "BrowserRegistry", None)
        if isinstance(br_cls, type) and hasattr(br_cls, "run") and br_cls not in orig_br_runs:
            old_run = br_cls.run
            orig_br_runs[br_cls] = old_run
            active_state["hooked_mods"].append(f"{mname}.BrowserRegistry")
            async def _spy_run(self_br, owner, fn, _old=old_run, **kw):
                _hook_loaded()
                if self_br not in active_state["registries"]:
                    active_state["registries"].append(self_br)
                return await _old(self_br, owner, fn, **kw)
            br_cls.run = _spy_run
        cdp_cls = getattr(mod, "CDPClient", None)
        if isinstance(cdp_cls, type) and hasattr(cdp_cls, "send") and cdp_cls not in orig_cdp_sends:
            old_send = cdp_cls.send
            orig_cdp_sends[cdp_cls] = old_send
            active_state["hooked_mods"].append(f"{mname}.CDPClient")
            async def _spy_send(self_cli, method, params=None, _old=old_send, **skw):
                ev_t = str((params or {}).get("type") or "")
                pt = active_state["point"]
                sig = active_state["sig"]
                w = active_state["wire"]
                if pt == "after_prepare" and ev_t == "mouseMoved":
                    ans = await _old(self_cli, method, params, **skw)
                    w.append((ev_t, round(time.monotonic(), 4)))
                    if sig is not None: sig.set()
                    await asyncio.sleep(10)
                    return ans
                if pt == "after_down" and ev_t == "mousePressed":
                    ans = await _old(self_cli, method, params, **skw)
                    w.append((ev_t, round(time.monotonic(), 4)))
                    if sig is not None: sig.set()
                    await asyncio.sleep(10)
                    return ans
                if pt == "before_up_wire" and ev_t == "mouseReleased":
                    if sig is not None: sig.set()
                    await asyncio.sleep(10)
                if ev_t in {"mousePressed", "mouseReleased"}:
                    w.append((ev_t, round(time.monotonic(), 4)))
                ans = await _old(self_cli, method, params, **skw)
                if pt == "after_up_wire" and ev_t == "mouseReleased":
                    if sig is not None: sig.set()
                    await asyncio.sleep(10)
                return ans
            cdp_cls.send = _spy_send

def _unhook():
    for cls, fn in list(orig_cdp_sends.items()): cls.send = fn
    orig_cdp_sends.clear()
    for cls, fn in list(orig_br_runs.items()): cls.run = fn
    orig_br_runs.clear()

async def main():
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="mock", name="mock", provider="mock", model_id="deepseek-flash", stream=False))
    records = []
    for point, expect_releases in [("after_prepare", 0), ("after_down", 0), ("before_up_wire", 0), ("after_up_wire", 1)]:
        active_state.update({"point": "", "sig": None, "wire": [], "registries": [], "hooked_mods": []})
        step_state = {"calls": 0}
        tab_holder = {}
        class _Seq(MockChatClient):
            def _call_model(self, messages, **kw):
                self._last_msgs = messages
                return super()._call_model(messages, **kw)
            def _next_response(self, _st=step_state, _th=tab_holder, _pt=point):
                _st["calls"] += 1
                if _st["calls"] == 1:
                    return MockResponse(tool_calls=[("browser_open", "op-open", {"url": url})], model_id="deepseek-flash")
                if _st["calls"] == 2:
                    for m in reversed(list(getattr(self, "_last_msgs", ()) or ())):
                        for part in getattr(m, "contents", None) or []:
                            if getattr(part, "type", None) == "function_result":
                                try:
                                    _th["tid"] = str(json.loads(str(getattr(part, "result", ""))).get("tab_id") or "")
                                except (json.JSONDecodeError, TypeError, ValueError):
                                    continue
                    active_state["point"] = _pt
                    active_state["sig"] = asyncio.Event()
                    return MockResponse(tool_calls=[("browser_run", "op-run", {"tab_id": _th.get("tid", ""), "code": "return await (await tab.one('#go')).click();", "purpose": f"C14 {_pt}"})], model_id="deepseek-flash")
                return MockResponse(text="done", model_id="deepseek-flash")
        stub_c = _Seq(default_model_id="deepseek-flash", responses=[])
        async def _mk(_p=None, _c=stub_c, **_kw): return _c
        builder_module.create_client = _mk
        prepared = headless.prepare_runtime(workspace_cwd=wd)
        host = ChrysSessionHost(profile_name="CancelHost", loaded_settings=prepared.loaded, model_registry=models, approval_mode=ApprovalMode.BYPASS, cwd=wd, surface=SessionSurface.CLI)
        t_cancel_req = 0.0
        t_turn_end = 0.0
        turn_err = ""
        await host.start()
        _hook_loaded()
        try:
            turn_task = asyncio.create_task(host.run_until_final(f"cancel {point}", timeout=25.0))
            deadline = asyncio.get_running_loop().time() + 15.0
            while active_state["sig"] is None and not turn_task.done() and asyncio.get_running_loop().time() < deadline:
                await asyncio.sleep(0.02)
            assert active_state["sig"] is not None, f"{point}: browser_run not dispatched"
            sig_task = asyncio.create_task(active_state["sig"].wait())
            done, pending = await asyncio.wait({sig_task, turn_task}, timeout=15.0, return_when=asyncio.FIRST_COMPLETED)
            assert sig_task in done, f"{point}: CDP hook never fired hooked={active_state['hooked_mods']} wire={active_state['wire']}"
            t_cancel_req = round(time.monotonic(), 4)
            await host.cancel_current_turn()
            try:
                await asyncio.wait_for(turn_task, timeout=15.0)
            except (RuntimeError, TimeoutError, asyncio.CancelledError) as exc:
                turn_err = repr(exc)
            t_turn_end = round(time.monotonic(), 4)
        finally:
            await host.shutdown()
            _unhook()
        releases = sum(1 for ev, _ in active_state["wire"] if ev == "mouseReleased")
        quota_after = max((r.active_quota_count for r in active_state["registries"]), default=0)
        records.append({
            "point": point, "expect_releases": expect_releases, "actual_releases": releases,
            "wire": active_state["wire"], "t_cancel_req": t_cancel_req, "t_turn_end": t_turn_end,
            "turn_err": turn_err, "quota_after_shutdown": quota_after,
            "registry_count": len(active_state["registries"]), "hooked_mods": list(active_state["hooked_mods"]),
        })
    print("__C14_JSON__=" + json.dumps(records, ensure_ascii=False))

asyncio.run(main())
"""

    try:
        _cli_apply(
            ["plugin", "install", str(BUNDLE_ROOT), "--scope", "workdir", "-C", str(wd), "--select", "skill/browser"]
        )
        helper_json = json.dumps(str(HELPER_EXE.resolve()))
        _cli_apply(
            [
                "plugin",
                "configure",
                "icode/browser-use",
                "--scope",
                "workdir",
                "-C",
                str(wd),
                "--consumer",
                "CancelHost",
                "--bind-input",
                f"helper={helper_json}",
                "--attach",
                "extensions=extension/browser",
            ]
        )
        proc = subprocess.run(
            ["uv", "run", "--no-sync", "python", "-c", child_code, json.dumps({"wd": str(wd), "url": f"{origin}{p}"})],
            cwd=str(PLUGIN_ROOT.parents[1]),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            timeout=120.0,
            check=False,
        )
        assert proc.returncode == 0, f"child failed ({proc.returncode}):\n{proc.stdout}\n{proc.stderr}"
        marker_lines = [ln for ln in proc.stdout.splitlines() if ln.startswith("__C14_JSON__=")]
        assert marker_lines, f"missing __C14_JSON__ marker:\n{proc.stdout}\n{proc.stderr}"
        records = json.loads(marker_lines[-1].split("=", 1)[1])
        save_c14 = os.environ.get("ICODE_C14_SAVE_PATH", "").strip()
        if save_c14:
            Path(save_c14).write_text(
                json.dumps({"points": records, "server_posts": list(posts)}, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
        assert len(records) == 4
        assert posts == [], f"Unexpected /card POSTs during cancel: {posts}"
        for rec in records:
            assert rec["actual_releases"] == rec["expect_releases"], rec
            assert rec["quota_after_shutdown"] == 0, rec
    finally:
        _stop_server(srv, thread)
        shutil.rmtree(tmp_path / "appdata", ignore_errors=True)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_v2_x1_x2_x3_action_split_and_cdp_context_proof(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """V2 X1/X2/X3: non-submit controls skip named-target proof; upgrade & context swaps stop cleanly."""
    import icode_browser_use.driver.context_proof as ctx_proof_mod
    import icode_browser_use.driver.dispatch as dispatch_mod

    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(tmp_path / "v2_x123", origin=origin)
    owner = resolve_owner("tm2-v2-x123", "turn", "inv-v2-x123", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # X3 unit proof: make resolve_named_target_context raise! Four normal bill controls MUST succeed without calling it.
        orig_resolve = ctx_proof_mod.resolve_named_target_context
        called_targets: list[str] = []

        async def _forbid_resolve(*args: Any, **kwargs: Any) -> Any:
            called_targets.append(str(args[2] if len(args) > 2 else kwargs.get("target_name", "")))
            raise AssertionError("resolve_named_target_context must not be called for non-submit controls")

        monkeypatch.setattr(ctx_proof_mod, "resolve_named_target_context", _forbid_resolve)
        for name, control, op, expect_posts in [
            ("x3_fill", '<input id="go" value="draft">', "fill('Hello')", []),
            ("x3_press", '<input id="go">', "press('Escape')", []),
            (
                "x3_btn",
                '<button type="button" id="go" onclick="fetch(\'/js\',{method:\'POST\'})">Local</button>',
                "click()",
                [("/js", "")],
            ),
            (
                "x3_chk",
                '<input id="go" type="checkbox" onchange="fetch(\'/toggle\',{method:\'POST\'})">',
                "click()",
                [("/toggle", "")],
            ),
        ]:
            path = _set_page(pages, name, f'<form target="bill" method="post" action="/receipt">{control}</form>')
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(
                owner,
                lambda d, tid=t.tab_id, o=op: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('#go')).{o}"
                ),
            )
            await _wait_for_posts(posts, len(expect_posts), timeout_s=0.3)
            assert z.status == "ok", f"{name}: {z.stop_reason}"
            assert posts == expect_posts, f"{name}: {posts}"
        assert called_targets == [], f"Unexpected named-target proof calls: {called_targets}"

        # Upgrade under bill MUST enter mouseenter, see type='submit', and stop before mousePressed.
        p_up = _set_page(
            pages,
            "x3_upgrade",
            '<form target="bill" method="post" action="/receipt">'
            '<button id="go" type="button" onmouseenter="this.type=\'submit\'">Local</button></form>',
        )
        t_up = await reg.run(owner, lambda d, p=p_up: d.open_tab(origin + p))
        posts.clear()
        z_up = await reg.run(
            owner,
            lambda d, tid=t_up.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click()"
            ),
        )
        assert z_up.status == "error" and "changed after hover" in str(z_up.stop_reason).lower()
        assert posts == [] and called_targets == []

        # Submit under bill MUST invoke resolve_named_target_context and reject pre-hover.
        monkeypatch.setattr(ctx_proof_mod, "resolve_named_target_context", orig_resolve)
        p_sub = _set_page(
            pages,
            "x3_submit",
            '<form target="bill" method="post" action="/receipt"><button id="go">Save</button></form>',
        )
        t_sub = await reg.run(owner, lambda d, p=p_sub: d.open_tab(origin + p))
        posts.clear()
        z_sub = await reg.run(
            owner,
            lambda d, tid=t_sub.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click()"
            ),
        )
        assert z_sub.status == "error" and "unsupported_capability" in str(z_sub.stop_reason)
        assert posts == []

        # X2: closed Shadow DOM child focus MUST suppress keyUp & quarantine; local focus MUST succeed!
        for mode, target_expr, expect_ok, expect_posts in [
            ("closed_child", "c", False, []),
            ("closed_local", "local", True, [("/same-up", "")]),
        ]:
            await reg.close(owner.key)
            body = (
                '<input id="go" onkeydown="event.preventDefault();pick()"><div id="host"></div><script>'
                "const r=host.attachShadow({mode:'closed'});const f=document.createElement('iframe');r.append(f);"
                "f.contentDocument.body.innerHTML='<input id=sub>';const c=f.contentDocument.querySelector('input');"
                "const local=document.createElement('input');r.append(local);"
                f"window.pick=()=>({target_expr}).focus();"
                "c.onkeyup=()=>fetch('/child-up',{method:'POST'});local.onkeyup=()=>fetch('/same-up',{method:'POST'});"
                "</script>"
            )
            p_nav = _set_page(pages, mode, body)
            t_nav = await reg.run(owner, lambda d, p=p_nav: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z_nav = await reg.run(
                owner,
                lambda d, tid=t_nav.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).press('Tab')"
                ),
            )
            await _wait_for_posts(posts, len(expect_posts), timeout_s=0.3)
            if expect_ok:
                assert z_nav.status == "ok" and posts == expect_posts
            else:
                assert z_nav.status == "error" and z_nav.actions and z_nav.actions[0].dispatch == "unknown"
                assert posts == []
        del dispatch_mod
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
