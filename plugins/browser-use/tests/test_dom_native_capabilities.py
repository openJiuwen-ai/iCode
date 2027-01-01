# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Capability gates for screenshot safety and prototype-safe DOM native access."""

from __future__ import annotations

import asyncio
import os
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import ScreenshotOutcome
from icode_browser_use.runner import run_query_script, run_write_script
from icode_browser_use.runtime import BrowserRegistry
from icode_browser_use.screenshots import save_screenshot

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
        op_timeout=15.0,
        start_timeout=20.0,
        close_timeout=5.0,
    )


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>DOM-{name}</title><body>{body}</body>".encode()
    return path


# ---------------------------------------------------------------------------
# Unit 1: Screenshot deletion bleeding stop
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_screenshots_never_delete_user_or_concurrent_files(tmp_path: Path) -> None:
    shot_root = tmp_path / "shots"
    shot_root.mkdir()
    user_part = shot_root / "download.part"
    user_note = shot_root / "shot-000-notes.txt"
    user_old = shot_root / "shot-00000000000000000001-old.png"
    for fp, content in ((user_part, b"user-dl"), (user_note, b"notes"), (user_old, b"old-img")):
        fp.write_bytes(content)
        old_ts = time.time() - 7200.0
        os.utime(fp, (old_ts, old_ts))

    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
    shot = ScreenshotOutcome(path="", data=png, width=10, height=10)
    # Even with keep=1 passed explicitly, save_screenshot disables auto-pruning.
    p1 = await save_screenshot(shot_root, shot, keep=1)
    p2 = await save_screenshot(shot_root, shot, keep=1)
    assert p1.is_file() and p2.is_file() and p1 != p2
    assert user_part.read_bytes() == b"user-dl"
    assert user_note.read_bytes() == b"notes"
    assert user_old.read_bytes() == b"old-img"

    # Cancellation only cleans the cancelled call's own staging/published file.
    task = asyncio.create_task(save_screenshot(shot_root, shot, keep=1))
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert user_part.read_bytes() == b"user-dl"
    assert user_note.read_bytes() == b"notes"
    assert user_old.read_bytes() == b"old-img"
    assert p1.is_file() and p2.is_file()


@WIN32_ONLY
@pytest.mark.asyncio
async def test_chrome_screenshots_use_plugin_owned_subdir_and_survive_shared_root(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    shared_root = tmp_path / "shared"
    shared_root.mkdir()
    user_part = shared_root / "download.part"
    user_note = shared_root / "shot-000-notes.txt"
    user_part.write_bytes(b"keep-me")
    user_note.write_bytes(b"keep-notes")
    cfg = _cfg(shared_root, origin=origin)
    o1 = resolve_owner("shot-s1", "turn", "inv-1", cfg)
    o2 = resolve_owner("shot-s2", "turn", "inv-2", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        p = _set_page(pages, "shot", "<p>hello</p>")
        t1 = await reg.run(o1, lambda d: d.open_tab(origin + p), lazy_start=True)
        t2 = await reg.run(o2, lambda d: d.open_tab(origin + p), lazy_start=True)
        paths_s1: list[Path] = []
        for _ in range(3):
            s = await reg.run(o1, lambda d, tid=t1.tab_id: d.screenshot(tid))
            paths_s1.append(Path(s.path))
        paths_s2 = [Path((await reg.run(o2, lambda d, tid=t2.tab_id: d.screenshot(tid))).path) for _ in range(2)]
        owned_dir = shared_root / ".icode-browser-shots"
        for fp in [*paths_s1, *paths_s2]:
            assert fp.is_file() and fp.parent == owned_dir.resolve()
        assert user_part.read_bytes() == b"keep-me"
        assert user_note.read_bytes() == b"keep-notes"
    finally:
        await reg.close(o1.key)
        await reg.close(o2.key)
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Unit 2: DOM native capabilities (SVG, output value, shadowing, waitFor)
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_dom_native_capabilities_svg_output_and_wait_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "dom_nat", origin=origin)
    owner = resolve_owner("dom-nat", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<button id="btn-svg" type="button" style="width:90px;height:60px;padding:0">'
            '<svg width="44" height="44"><rect width="44" height="44" fill="blue"/>'
            '<path d="M2 2 L40 40" stroke="white"/></svg></button>'
            '<div id="btn-wrap" style="width:80px;height:40px">'
            '<button id="inner-ctrl" type="button" style="width:80px;height:40px">Inner</button></div>'
            '<a id="html-link" href="#dest" style="display:inline-block;width:60px;height:40px">'
            '<svg width="30" height="30"><circle cx="15" cy="15" r="10"/></svg></a>'
            '<svg id="svg-link-wrap" width="60" height="40">'
            '<a id="svg-a" href="#bad"><rect width="60" height="40" fill="green"/></a></svg>'
            '<svg id="focus-svg" tabindex="0" width="40" height="40"><rect width="40" height="40" fill="red"/></svg>'
            '<svg id="hijack-svg" tabindex="0" width="40" height="40"><rect width="40" height="40" fill="orange"/></svg>'
            '<output id="out-dyn" value="old">init</output>'
            '<form id="sh-form"><input name="value" value="shadow"><output id="sh-out" value="static">s</output>'
            '<input id="sh-in" name="id" value="real-input"></form>'
            '<svg width="20" height="20"></svg>'
            '<input id="after-svg" type="text" value="ok">'
            '<div id="cnt">0</div><div id="esc-log"></div>'
            "<script>"
            "let c = 0;"
            "document.getElementById('btn-svg').addEventListener('click', () => { c += 1; document.getElementById('cnt').textContent = String(c); });"
            "document.getElementById('out-dyn').value = 'new';"
            "document.getElementById('sh-out').value = 'dyn-form';"
            "document.getElementById('focus-svg').addEventListener('keyup', (e) => { document.getElementById('esc-log').textContent += e.key; });"
            "document.getElementById('hijack-svg').addEventListener('focus', () => { document.getElementById('after-svg').focus(); });"
            "</script>"
        )
        p = _set_page(pages, "native", html)
        t = await reg.run(owner, lambda d: d.open_tab(origin + p), lazy_start=True)

        # Positive controls: decorative SVG inside button/link, output dynamic value, shadowed form value, waitFor('svg,input').
        w_pos = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "await (await tab.one('#btn-svg')).click();"
                    "await (await tab.one('#html-link')).click();"
                    "await (await tab.one('#focus-svg')).press('Escape');"
                    "return {"
                    "  cnt: await (await tab.one('#cnt')).text(),"
                    "  escLog: await (await tab.one('#esc-log')).text(),"
                    "  url: await tab.url(),"
                    "  outVal: await (await tab.one('#out-dyn')).value(),"
                    "  outQf: (await tab.queryFields('#out-dyn', { v: '$value' })).rows[0].v,"
                    "  shOut: await (await tab.one('#sh-out')).value(),"
                    "  shIn: await (await tab.one('#sh-in')).value(),"
                    "  waitEdit: await tab.waitFor('svg,input', { state: 'editable', timeoutMs: 200 }),"
                    "  waitEn: await tab.waitFor('svg,input', { state: 'enabled', timeoutMs: 200 }),"
                    "};"
                ),
            ),
        )
        assert w_pos.status == "ok", w_pos
        res = w_pos.script_result
        assert res["cnt"] == "1"
        assert res["escLog"] == "Escape"
        assert res["url"].endswith("#dest")
        assert res["outVal"] == "new" and res["outQf"] == "new"
        assert res["shOut"] == "dyn-form" and res["shIn"] == "real-input"
        assert res["waitEdit"]["ready"] is True and res["waitEn"]["ready"] is True

        # Negative controls: interactive child still blocked, SVG <a> still rejected, hijacked SVG focus rejected.
        for css, expected_err in (
            ("#btn-wrap", "unavailable"),
            ("#svg-a", "unsupported_capability"),
        ):
            t_neg = await reg.run(owner, lambda d: d.open_tab(origin + p, tab_id=t.tab_id))
            r_neg = await reg.run(
                owner,
                lambda d, tid=t_neg.tab_id, sel=css: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('{sel}')).click();"
                ),
            )
            assert r_neg.status == "error" and expected_err in r_neg.stop_reason, (css, r_neg)
            assert [(a.op, a.dispatch) for a in r_neg.actions] == [("node.click", "not_sent")]

        t_hj = await reg.run(owner, lambda d: d.open_tab(origin + p, tab_id=t.tab_id))
        r_hj = await reg.run(
            owner,
            lambda d, tid=t_hj.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#hijack-svg')).press('Escape');"
            ),
        )
        assert r_hj.status == "error" and "Focus did not land" in r_hj.stop_reason, r_hj
        assert [(a.op, a.dispatch) for a in r_hj.actions] == [("node.press", "not_sent")]

        # Read-only sanity check that query script works on same page.
        q = await reg.run(
            owner,
            lambda d, tid=t_hj.tab_id: run_query_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#out-dyn')).value();"
            ),
        )
        assert q.status == "ok" and q.script_result == "new"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_navigation_isolated_from_main_world_override_and_form_shadowing_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "nav_iso", origin=origin)
    owner = resolve_owner("nav-iso", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        path = "/nav-shadow"
        pages[path] = (
            b"<!doctype html><html><head><title>RealNavTitle</title></head><body>"
            b'<form name="readyState"></form>'
            b'<form name="title"></form>'
            b'<form name="activeElement"></form>'
            b'<form name="hasFocus"></form>'
            b'<form name="elementFromPoint"></form>'
            b'<form name="createTreeWalker"></form>'
            b'<input id="inp" type="text" value="10">'
            b'<button id="btn" type="button" style="width:80px;height:30px">Go</button>'
            b'<div id="log"></div>'
            b"<script>"
            b'window.String = () => "https://forged.invalid/evil";'
            b"document.getElementById('btn').onclick = () => { document.getElementById('log').textContent = 'ok'; };"
            b"</script></body></html>"
        )

        t = await reg.run(owner, lambda d: d.open_tab(origin + path), lazy_start=True)
        assert t.url == origin + path
        assert "forged.invalid" not in t.url
        assert t.title == "RealNavTitle"

        q = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code="const s = await tab.snapshot(); return { title: await tab.title(), snapTitle: s.title, count: s.items.length };",
            ),
        )
        assert q.status == "ok"
        assert q.script_result == {"title": "RealNavTitle", "snapTitle": "RealNavTitle", "count": 2}

        w = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "await (await tab.one('#btn')).click();"
                    "const filled = await (await tab.one('#inp')).fill('42');"
                    "const pressed = await (await tab.one('#inp')).press('Escape');"
                    "return { log: await (await tab.one('#log')).text(), val: await (await tab.one('#inp')).value(), filled, pressed };"
                ),
            ),
        )
        assert w.status == "ok", w
        assert w.script_result["log"] == "ok"
        assert w.script_result["val"] == "42"
        assert w.script_result["filled"]["readback"] == "matched"
        assert w.script_result["pressed"]["pressed"] == "Escape"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@pytest.mark.asyncio
async def test_navigate_and_wait_ready_fails_fast_on_cdp_disconnect() -> None:
    from icode_browser_use.cdp import CDPConnectionClosed
    from icode_browser_use.driver.navigation import navigate_and_wait_ready
    from icode_browser_use.protocol import BrowserError

    class _DisconnectClient:
        async def send(self, method: str, params: dict[str, object] | None = None, **_kw: object) -> dict[str, object]:
            del params
            if method == "Page.navigate":
                return {}
            raise CDPConnectionClosed("socket dead")

    t0 = time.monotonic()
    with pytest.raises(CDPConnectionClosed):
        await navigate_and_wait_ready(_DisconnectClient(), "s1", "http://127.0.0.1/x", timeout_s=2.0)  # type: ignore[arg-type]
    assert time.monotonic() - t0 < 0.3

    class _TransientThenOkClient:
        def __init__(self) -> None:
            self.eval_calls = 0

        async def send(self, method: str, params: dict[str, object] | None = None, **_kw: object) -> dict[str, object]:
            del params
            if method == "Page.navigate":
                return {}
            if method == "Page.getFrameTree":
                return {"frameTree": {"frame": {"id": "f1", "url": "http://127.0.0.1/ok"}}}
            if method == "Page.createIsolatedWorld":
                return {"executionContextId": 7}
            if method == "Runtime.evaluate":
                self.eval_calls += 1
                if self.eval_calls == 1:
                    raise BrowserError("unavailable", "context destroyed during navigation")
                return {"result": {"value": {"ready": "complete", "title": "OK"}}}
            return {}

    final_url, title = await navigate_and_wait_ready(
        _TransientThenOkClient(),
        "s1",
        "http://127.0.0.1/ok",
        timeout_s=2.0,  # type: ignore[arg-type]
    )
    assert final_url == "http://127.0.0.1/ok" and title == "OK"
