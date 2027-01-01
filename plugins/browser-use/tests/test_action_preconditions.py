# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Action constraint separation and method='dialog' native receiver gates."""

from __future__ import annotations

import asyncio
import sys
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use.policy import BrowserConfig, resolve_owner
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
        op_timeout=15.0,
        start_timeout=20.0,
        close_timeout=5.0,
    )


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>Act-{name}</title><body>{body}</body>".encode()
    return path


@WIN32_ONLY
@pytest.mark.asyncio
async def test_action_separation_image_press_and_key_allowlist_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "act_sep", origin=origin)
    owner = resolve_owner("act-sep", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<form id="f"><input id="img" type="image" alt="go" width="40" height="30">'
            '<input id="txt" type="text" value="x"></form>'
            '<div id="esc"></div>'
            "<script>document.getElementById('img').addEventListener('keyup', (e) => { document.getElementById('esc').textContent += e.key; });</script>"
        )
        p = _set_page(pages, "sep", html)

        # Positive: click restriction on <input type="image"> must NOT block press("Escape").
        t = await reg.run(owner, lambda d: d.open_tab(origin + p), lazy_start=True)
        r_esc = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code="await (await tab.one('#img')).press('Escape'); return await (await tab.one('#esc')).text();",
            ),
        )
        assert r_esc.status == "ok" and r_esc.script_result == "Escape", r_esc

        # Negative: click on <input type="image"> remains rejected pre-wire.
        t_img = await reg.run(owner, lambda d: d.open_tab(origin + p, tab_id=t.tab_id))
        r_img = await reg.run(
            owner,
            lambda d, tid=t_img.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#img')).click();"
            ),
        )
        assert r_img.status == "error" and "image_input_unsupported" in r_img.stop_reason
        assert [(a.op, a.dispatch) for a in r_img.actions] == [("node.click", "not_sent")]

        # Single press-key allowlist preserves exact error codes pre-focus.
        for key, expected_code in (
            ("Enter", "unsupported_capability"),
            ("Return", "unsupported_capability"),
            ("Space", "unsupported_capability"),
            ("Backspace", "unsupported_capability"),
            ("a", "unsupported_capability"),
            ("\\x07", "invalid_input"),
            ("", "invalid_input"),
        ):
            t_k = await reg.run(owner, lambda d: d.open_tab(origin + p, tab_id=t.tab_id))
            r_k = await reg.run(
                owner,
                lambda d, tid=t_k.tab_id, k=key: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('#txt')).press('{k}');"
                ),
            )
            assert r_k.status == "error" and expected_code in r_k.stop_reason, (key, r_k)
            assert [(a.op, a.dispatch) for a in r_k.actions] == [("node.press", "not_sent")], (key, r_k)
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_method_dialog_native_receiver_binding_matrix_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "dlg_mat", origin=origin)
    owner = resolve_owner("dlg-mat", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:

        def _dialog_page(*, form_method: str, btn_attr: str = "", hook_js: str = "") -> str:
            return _set_page(
                pages,
                f"d-{abs(hash((form_method, btn_attr, hook_js))) % 100000}",
                '<dialog id="dlgA" open style="position:fixed;left:40px;top:40px;width:220px;height:100px">'
                f'<form id="fm" method="{form_method}">'
                f'<button id="sub" type="submit" {btn_attr} style="width:100px;height:36px">Close</button>'
                "</form></dialog>"
                '<dialog id="dlgB" open style="position:fixed;left:320px;top:40px;width:220px;height:100px">'
                "<span>Other</span></dialog>"
                '<div id="closed-log"></div>'
                "<script>"
                "for (const id of ['dlgA','dlgB']) {"
                "  document.getElementById(id).addEventListener('close', () => {"
                "    document.getElementById('closed-log').textContent += id + ';';"
                "  });"
                "}"
                f"{hook_js}</script>",
            )

        # 1. Positive: form stays in A; unrelated B open & non-critical attr mutation still allow closing A.
        p_ok = _dialog_page(
            form_method="dialog",
            hook_js="document.getElementById('sub').addEventListener('mouseenter', () => { document.getElementById('dlgA').setAttribute('data-x', '1'); });",
        )
        t_ok = await reg.run(owner, lambda d: d.open_tab(origin + p_ok), lazy_start=True)
        r_ok = await reg.run(
            owner,
            lambda d, tid=t_ok.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "await (await tab.one('#sub')).click();"
                    "let closedLog = '';"
                    "for (let i = 0; i < 20; i++) {"
                    "  closedLog = await (await tab.one('#closed-log')).text();"
                    "  if (closedLog) break;"
                    "}"
                    "return {"
                    "  closedLog,"
                    "  aVis: (await tab.waitFor('#dlgA', { state: 'visible', timeoutMs: 120 })).ready,"
                    "  bVis: (await tab.waitFor('#dlgB', { state: 'visible', timeoutMs: 120 })).ready,"
                    "};"
                ),
            ),
        )
        assert r_ok.status == "ok" and r_ok.script_result == {"closedLog": "dlgA;", "aVis": False, "bVis": True}, r_ok

        # 2. Positive: formmethod="dialog" overrides form method="post".
        p_ov = _dialog_page(form_method="post", btn_attr='formmethod="dialog"')
        t_ov = await reg.run(owner, lambda d: d.open_tab(origin + p_ov, tab_id=t_ok.tab_id))
        r_ov = await reg.run(
            owner,
            lambda d, tid=t_ov.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "await (await tab.one('#sub')).click();"
                    "let closedLog = '';"
                    "for (let i = 0; i < 20; i++) {"
                    "  closedLog = await (await tab.one('#closed-log')).text();"
                    "  if (closedLog) break;"
                    "}"
                    "return {"
                    "  closedLog,"
                    "  aVis: (await tab.waitFor('#dlgA', { state: 'visible', timeoutMs: 120 })).ready,"
                    "  bVis: (await tab.waitFor('#dlgB', { state: 'visible', timeoutMs: 120 })).ready,"
                    "};"
                ),
            ),
        )
        assert r_ov.status == "ok" and r_ov.script_result == {"closedLog": "dlgA;", "aVis": False, "bVis": True}, r_ov

        # 3. Negative (hover): form moves from A to B on mouseenter -> rejected pre-press (not_sent).
        p_hv = _dialog_page(
            form_method="dialog",
            hook_js="document.getElementById('sub').addEventListener('mouseenter', () => { document.getElementById('dlgB').appendChild(document.getElementById('fm')); });",
        )
        t_hv = await reg.run(owner, lambda d: d.open_tab(origin + p_hv, tab_id=t_ok.tab_id))
        r_hv = await reg.run(
            owner,
            lambda d, tid=t_hv.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#sub')).click();"
            ),
        )
        assert r_hv.status == "error" and [(a.op, a.dispatch) for a in r_hv.actions] == [("node.click", "not_sent")]
        q_hv = await reg.run(
            owner,
            lambda d, tid=t_hv.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "return {"
                    "  closedLog: await (await tab.one('#closed-log')).text(),"
                    "  aVis: (await tab.waitFor('#dlgA', { state: 'visible', timeoutMs: 120 })).ready,"
                    "  bVis: (await tab.waitFor('#dlgB', { state: 'visible', timeoutMs: 120 })).ready,"
                    "};"
                ),
            ),
        )
        assert q_hv.status == "ok" and q_hv.script_result == {"closedLog": "", "aVis": True, "bVis": True}

        # 4. Negative (mousedown): form moves from A to B on mousedown -> suppress mouseReleased, unknown, quarantine.
        p_md = _dialog_page(
            form_method="dialog",
            hook_js="document.getElementById('sub').addEventListener('mousedown', () => { document.getElementById('dlgB').appendChild(document.getElementById('fm')); });",
        )
        t_md = await reg.run(owner, lambda d: d.open_tab(origin + p_md, tab_id=t_ok.tab_id))
        r_md = await reg.run(
            owner,
            lambda d, tid=t_md.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#sub')).click();"
            ),
        )
        assert r_md.status == "error" and [(a.op, a.dispatch) for a in r_md.actions] == [("node.click", "unknown")]
        # Quarantined instance must be closed after unknown outcome.
        await asyncio.sleep(0.05)
        assert reg.active_quota_count == 0

        # 5. Negative (detached): <form method="dialog"> outside any <dialog> -> rejected not_sent.
        p_det = _set_page(
            pages, "d-detached", '<form method="dialog"><button id="sub" type="submit">Close</button></form>'
        )
        t_det = await reg.run(owner, lambda d: d.open_tab(origin + p_det), lazy_start=True)
        r_det = await reg.run(
            owner,
            lambda d, tid=t_det.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#sub')).click();"
            ),
        )
        assert r_det.status == "error" and "unresolved_dialog_submit" in r_det.stop_reason
        assert [(a.op, a.dispatch) for a in r_det.actions] == [("node.click", "not_sent")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_svg_xlink_ancestor_around_foreign_object_button_rejected_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "svg_fo", origin=origin)
    owner = resolve_owner("svg-fo", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        _set_page(pages, "dest-bad", "BAD")
        p_fo = _set_page(
            pages,
            "fo",
            '<div id="log"></div>'
            '<svg width="100" height="50"><a xlink:href="/dest-bad">'
            '<foreignObject width="100" height="50">'
            '<button id="fo-btn" type="button" style="width:100px;height:50px">FO</button>'
            "</foreignObject></a></svg>"
            '<button id="deco-btn" type="button" style="width:80px;height:40px">'
            '<svg width="20" height="20"><rect width="20" height="20" fill="blue"/></svg></button>'
            "<script>"
            "document.getElementById('deco-btn').onclick = () => { document.getElementById('log').textContent += 'deco;'; };"
            "</script>",
        )
        t = await reg.run(owner, lambda d: d.open_tab(origin + p_fo), lazy_start=True)

        # Positive control: decorative SVG inside HTML button clicks cleanly.
        r_deco = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code="await (await tab.one('#deco-btn')).click(); return await (await tab.one('#log')).text();",
            ),
        )
        assert r_deco.status == "ok" and r_deco.script_result == "deco;", r_deco

        # Target negative: button inside SVG <a xlink:href><foreignObject> must be rejected pre-wire (0 navigation).
        r_fo = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#fo-btn')).click();"
            ),
        )
        assert r_fo.status == "error" and "svg_link_unsupported" in r_fo.stop_reason, r_fo
        assert [(a.op, a.dispatch) for a in r_fo.actions] == [("node.click", "not_sent")]
        ti = await reg.run(owner, lambda d, tid=t.tab_id: d.tab_info(tid))
        assert "/dest-bad" not in ti.url
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
