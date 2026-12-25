# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Contract gates for classifyEditableTarget and fill() permission narrowing."""

from __future__ import annotations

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
    pages[path] = f"<!doctype html><meta charset=utf-8><title>Edit-{name}</title><body>{body}</body>".encode()
    return path


@WIN32_ONLY
@pytest.mark.asyncio
async def test_editable_target_contract_positive_negative_and_readback_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "edit_ct", origin=origin)
    owner = resolve_owner("edit-ct", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<input id="in-sel" type="text" value="alpha">'
            '<input id="in-mut" type="text" value="alpha">'
            '<textarea id="ta">line0</textarea>'
            '<div id="ce-text" contenteditable="true">Old</div>'
            '<div id="ce-empty" contenteditable="true"></div>'
            '<div id="ce-span" contenteditable="true"><span>Old</span></div>'
            '<div id="ce-br" contenteditable="true"><br></div>'
            '<div id="ce-select" contenteditable="true">'
            '<select id="inner-sel"><option value="1">One</option><option value="2">Two</option></select></div>'
            '<div id="ce-parent" contenteditable="true"><p id="ce-child">inherited</p></div>'
            '<div id="ce-wrap-input" contenteditable="true"><input id="nested-in" type="text" value="orig"></div>'
            '<div id="ce-inject-br" contenteditable="true">old</div>'
            '<div id="ce-inject-span" contenteditable="true">old</div>'
            '<div id="ce-sibling-mut" contenteditable="true">old</div>'
            '<div id="unrelated">0</div>'
            "<script>"
            "document.getElementById('in-sel').addEventListener('focus', (e) => { e.target.select(); });"
            "document.getElementById('in-mut').addEventListener('focus', (e) => { e.target.value = 'changed'; });"
            "document.getElementById('ce-inject-br').addEventListener('input', (e) => { e.target.innerHTML = 'New<br>Note'; });"
            "document.getElementById('ce-inject-span').addEventListener('input', (e) => { const s = document.createElement('span'); s.hidden = true; s.textContent = 'x'; e.target.appendChild(s); });"
            "document.getElementById('ce-sibling-mut').addEventListener('input', () => { document.getElementById('unrelated').textContent = '1'; });"
            "</script>"
        )
        p = _set_page(pages, "editable", html)

        # 1. waitFor('editable') reflects the narrowed classifyEditableTarget contract.
        t0 = await reg.run(owner, lambda d: d.open_tab(origin + p), lazy_start=True)
        q = await reg.run(
            owner,
            lambda d, tid=t0.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const res = {};"
                    "for (const id of ['in-sel','ta','ce-text','ce-empty','nested-in','ce-span','ce-br','ce-select','ce-child','inner-sel']) {"
                    "  res[id] = (await tab.waitFor('#' + id, { state: 'editable', timeoutMs: 120 })).ready;"
                    "}"
                    "return res;"
                ),
            ),
        )
        assert q.status == "ok", q
        for ok_id in ("in-sel", "ta", "ce-text", "ce-empty", "nested-in"):
            assert q.script_result[ok_id] is True, f"expected editable: {ok_id}"
        for bad_id in ("ce-span", "ce-br", "ce-select", "ce-child", "inner-sel"):
            assert q.script_result[bad_id] is False, f"expected non-editable: {bad_id}"

        # 2. Positive fill controls: input auto-select, textarea multiline, simple/empty contenteditable, nested native input, sibling DOM mutation.
        t1 = await reg.run(owner, lambda d: d.open_tab(origin + p, tab_id=t0.tab_id))
        w_ok = await reg.run(
            owner,
            lambda d, tid=t1.tab_id: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "return {"
                    "  inSel: await (await tab.one('#in-sel')).fill('beta'),"
                    "  ta: await (await tab.one('#ta')).fill('a\\nb'),"
                    "  ceText: await (await tab.one('#ce-text')).fill('New'),"
                    "  ceEmpty: await (await tab.one('#ce-empty')).fill('Hello'),"
                    "  nestedIn: await (await tab.one('#nested-in')).fill('updated'),"
                    "  sibMut: await (await tab.one('#ce-sibling-mut')).fill('Clean'),"
                    "  selOp: await (await tab.one('#inner-sel')).selectValue('2'),"
                    "  selVal: await (await tab.one('#inner-sel')).value(),"
                    "};"
                ),
            ),
        )
        assert w_ok.status == "ok", w_ok
        r = w_ok.script_result
        for key in ("inSel", "ta", "ceText", "ceEmpty", "nestedIn", "sibMut", "selOp"):
            assert r[key]["readback"] == "matched", (key, r[key])
        assert r["selVal"] == "2"

        # 3. Negative fill controls: complex/inherited contenteditable and focus value mutation ALL reject not_sent pre-wire.
        for sel, expected_err in (
            ("#ce-span", "invalid_input"),
            ("#ce-br", "invalid_input"),
            ("#ce-select", "invalid_input"),
            ("#ce-child", "invalid_input"),
            ("#inner-sel", "invalid_input"),
            ("#in-mut", "unavailable"),
        ):
            t_neg = await reg.run(owner, lambda d: d.open_tab(origin + p, tab_id=t0.tab_id))
            r_neg = await reg.run(
                owner,
                lambda d, tid=t_neg.tab_id, css=sel: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=f"return await (await tab.one('{css}')).fill('WIPED');",
                ),
            )
            assert r_neg.status == "error" and expected_err in r_neg.stop_reason, (sel, r_neg)
            assert [(a.op, a.dispatch) for a in r_neg.actions] == [("node.fill", "not_sent")], (sel, r_neg)
            if sel == "#ce-select":
                q_chk = await reg.run(
                    owner,
                    lambda d, tid=t_neg.tab_id: run_query_script(
                        d, owner, cfg, tab_id=tid, code="return (await tab.queryAll('#inner-sel option')).total;"
                    ),
                )
                assert q_chk.status == "ok" and q_chk.script_result == 2

        # 4. Readback integrity: injecting <br> or hidden <span> during input MUST NOT report matched.
        for sel in ("#ce-inject-br", "#ce-inject-span"):
            t_rb = await reg.run(owner, lambda d: d.open_tab(origin + p, tab_id=t0.tab_id))
            r_rb = await reg.run(
                owner,
                lambda d, tid=t_rb.tab_id, css=sel: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('{css}')).fill('New');"
                ),
            )
            assert r_rb.status == "ok" and r_rb.script_result["readback"] == "mismatched", (sel, r_rb)
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
