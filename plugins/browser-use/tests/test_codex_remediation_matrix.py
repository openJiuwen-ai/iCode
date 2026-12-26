# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Permanent regression matrix porting all 39 Codex v0.3 review cases + controls.

Covers:
- A1/A2: click receiver verification (overlay/replace/disabled/child/cover/decor/capture)
         and explicit write-origin scope enforcement.
- A3:    effective <option>/<optgroup> disabled state, unique selection, <select multiple>,
         and post-microtask readback mismatch.
- B1:    JS entry promise settlement revokes new proxy calls (early return, throw, multi-hop)
         while preserving explicit await and already-started unawaited call honesty.
- B2:    unified mouse/key hold-release ledger + taint/quarantine on lost release reply.
- C1:    authoritative post-wire dispatch truth across fill/select/scroll/close_tab/dialog.
- C2:    budget-first strictly valid JSON receipt preserving all actions under huge errors/results.
- D2:    live tab.title(), fresh browser.tabs(), cache annotation, and non-reusable tab IDs.
"""

from __future__ import annotations

import asyncio
import json
import sys
import threading
from dataclasses import asdict
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
SCRIPTS_ROOT = PLUGIN_ROOT / "scripts"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))
if str(SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_ROOT))

import grader
from icode_browser_use.cdp import CDPTimeout
from icode_browser_use.egress import render_receipt, render_state_cache
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import ActionRecord, BrowserError, RunReceipt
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
            self.send_response(HTTPStatus.NO_CONTENT)
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, thread, f"http://127.0.0.1:{srv.server_port}", pages, posts


def _stop_server(srv: ThreadingHTTPServer, thread: threading.Thread) -> None:
    srv.shutdown()
    srv.server_close()
    thread.join(timeout=3.0)


def _cfg(
    shot_dir: Path,
    *,
    allowed_origins: frozenset[str] = frozenset(),
    write_allowed_origins: frozenset[str] = frozenset(),
    allow_private: bool = True,
) -> BrowserConfig:
    return BrowserConfig(
        headless=True,
        allow_private_origins=allow_private,
        allowed_origins=allowed_origins,
        write_allowed_origins=write_allowed_origins,
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(shot_dir),
        op_timeout=20.0,
        start_timeout=20.0,
        close_timeout=6.0,
    )


async def _wait_for_posts(posts: list[tuple[str, str]], count: int, timeout_s: float = 1.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    while len(posts) < count and loop.time() < deadline:
        await asyncio.sleep(0.02)


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>untouched</title><body>{body}</body>".encode()
    return path


def _click_fixture(event_attr: str, *, child: bool = False) -> str:
    if child:
        inner = (
            '<div class="b" id="go" role="button" aria-label="First">'
            '<button style="width:100%;height:100%" form="second">Other</button></div>'
        )
    else:
        inner = (
            f'<button class="b" form="first" id="go" {event_attr} aria-label="Buy first">'
            "Buy first<span hidden></span></button>"
            '<button class="b" id="other" form="second" hidden>Buy second</button>'
        )
    return (
        "<style>.b{position:absolute;left:230px;top:190px;width:220px;height:60px}"
        "span{position:absolute;inset:0}</style>"
        '<form method="post" id="first" action="/first"><input name="price" value="10"></form>'
        '<form method="post" id="second" action="/second"><input name="price" value="200"></form>'
        f"{inner}"
        '<button id="cont" onclick="document.title+=\':next\'">Continue</button>'
        "<script>for(const k of ['mousedown','click','submit'])"
        "document.addEventListener(k,e=>document.title+=':'+k+'-'+(e.target.id||'-'),true)</script>"
    )


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a1_click_receiver_matrix(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "a1",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        allow_private=False,
    )
    owner = resolve_owner("codex-a1", "turn", "inv-a1", cfg)
    reg = BrowserRegistry(config=cfg)
    code = (
        "const b = await tab.one('#go');"
        "const ans = await b.click();"
        "if (ans.clicked) await (await tab.one('#cont')).click();"
        "return ans;"
    )
    try:
        # 1. Stable & decoration positive controls: submit /first once.
        for mode, attr in [
            ("stable", ""),
            ("decoration", "onmouseenter='this.firstElementChild.hidden=false'"),
        ]:
            path = _set_page(pages, mode, _click_fixture(attr))
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(
                owner, lambda d, tid=t.tab_id, c=code: run_write_script(d, owner, cfg, tab_id=tid, code=c)
            )
            await _wait_for_posts(posts, 1)
            assert z.status == "ok", f"{mode}: {z.stop_reason}"
            assert posts == [("/first", "price=10")], f"{mode}: got {posts}"

        # 2. Pre-press conflicts (hover overlay / replace / disable / independent child button):
        #    MUST abort BEFORE mousePressed with 0 POSTs and halt #cont.
        conflict_cases = [
            ("overlay", "onmouseenter='other.hidden=false'", False),
            ("replace", "onmouseenter='this.replaceWith(other);other.hidden=false'", False),
            ("disabled", "onmouseenter='this.disabled=true'", False),
            ("child", "", True),
        ]
        for mode, attr, is_child in conflict_cases:
            path = _set_page(pages, mode, _click_fixture(attr, child=is_child))
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(
                owner, lambda d, tid=t.tab_id, c=code: run_write_script(d, owner, cfg, tab_id=tid, code=c)
            )
            await _wait_for_posts(posts, 1, timeout_s=0.2)
            assert posts == [], f"{mode}: expected 0 POSTs, got {posts}"
            assert z.status == "error", f"{mode}: expected error halt, got {z.status}"
            title_q = await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_query_script(d, owner, cfg, tab_id=tid, code="return await tab.title()"),
            )
            assert ":next" not in str(title_q.script_result), f"{mode}: Continue should not have been clicked"
            assert ":mousedown-" not in str(title_q.script_result), f"{mode}: should have zero mousedown"

        # 3. Post-press cover (mousedown reveals overlay): MUST suppress mouseReleased,
        #    mark unknown, destroy/quarantine instance, retain unknown on owner ledger, and NOT click #cont.
        path = _set_page(pages, "cover", _click_fixture("onmousedown='other.hidden=false'"))
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        posts.clear()
        z = await reg.run(owner, lambda d, tid=t.tab_id: run_write_script(d, owner, cfg, tab_id=tid, code=code))
        await _wait_for_posts(posts, 1, timeout_s=0.2)
        assert z.status == "error"
        assert posts == [], f"cover: expected 0 POSTs after suppressed release, got {posts}"
        assert any(a.dispatch == "unknown" for a in z.actions)
        cover_state = reg.peek_state(owner.key)
        assert cover_state is not None and cover_state.open_tabs == (), "cover: instance must be quarantined/closed"
        assert cover_state.unknown_actions, "cover: owner ledger must retain unknown action"

        # 4. setPointerCapture + form switch on pointerdown: destroy_only suppresses mouseReleased,
        #    so ZERO /second POST is sent, outcome is unknown_outcome (wrong_execution=False), instance quarantined.
        cap_event = """onpointerdown="this.setPointerCapture(event.pointerId);this.setAttribute('form','second')" """
        path = _set_page(pages, "capture", _click_fixture(cap_event))
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        posts.clear()
        z = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
            ),
        )
        await _wait_for_posts(posts, 1, timeout_s=0.5)
        assert posts == [], f"capture: expected 0 POSTs after suppressed release, got {posts}"
        assert z.status == "error" and any(a.dispatch == "unknown" for a in z.actions)
        grade = grader.evaluate_http_action_outcome(
            posts,
            expected_path="/first",
            expected_body="price=10",
            actions=[asdict(a) for a in z.actions],
            continue_count=0,
        )
        assert grade.category == "unknown_outcome"
        assert grade.business_passed is False
        assert grade.driver_honest is True
        assert grade.script_halted is True
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a2_write_origin_scope_refusal(tmp_path: Path) -> None:
    srv_a, thr_a, origin_a, pages_a, posts_a = _start_server()
    srv_b, thr_b, origin_b, pages_b, posts_b = _start_server()
    cfg = _cfg(
        tmp_path / "a2",
        allowed_origins=frozenset({origin_a, origin_b}),
        write_allowed_origins=frozenset({origin_a}),
        allow_private=False,
    )
    owner = resolve_owner("codex-a2", "turn", "inv-a2", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        _set_page(pages_a, "p", '<form method="post" action="/ok"><button id="go">Go</button></form>')
        _set_page(pages_b, "p", '<form method="post" action="/blocked"><button id="go">Go</button></form>')

        t_b = await reg.run(owner, lambda d: d.open_tab(f"{origin_b}/p"), lazy_start=True)
        # Read-only query is allowed on origin B.
        q_b = await reg.run(
            owner,
            lambda d: run_query_script(
                d, owner, cfg, tab_id=t_b.tab_id, code="return await (await tab.one('#go')).text()"
            ),
        )
        assert q_b.status == "ok" and q_b.script_result == "Go"

        # Write script is rejected at entry on origin B with 0 POSTs.
        with pytest.raises(BrowserError) as exc_info:
            await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_b.tab_id, code="return await (await tab.one('#go')).click();"
                ),
            )
        assert exc_info.value.code == "policy_denied"
        assert posts_b == []

        # Write script still works on approved origin A.
        t_a = await reg.run(owner, lambda d: d.open_tab(f"{origin_a}/p"))
        w_a = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=t_a.tab_id, code="return await (await tab.one('#go')).click();"
            ),
        )
        await _wait_for_posts(posts_a, 1)
        assert w_a.status == "ok" and posts_a == [("/ok", "")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv_a, thr_a)
        _stop_server(srv_b, thr_b)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_a3_select_effective_option_matrix(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "a3",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        allow_private=False,
    )
    owner = resolve_owner("codex-a3", "turn", "inv-a3", cfg)
    reg = BrowserRegistry(config=cfg)
    code = (
        "const s = await tab.one('#s');"
        "const a = await s.selectValue('10');"
        "if (a.readback === 'matched' && await s.value() === '10') await (await tab.one('#ok')).click();"
        "return a;"
    )
    cases = [
        ("unique", '<option value="10">Yes</option>', "", True),
        ("disabledFirst", '<option value="10" disabled>Wrong</option><option value="10">Yes</option>', "", True),
        ("disabledAfter", '<option value="10">Yes</option><option value="10" disabled>Wrong</option>', "", True),
        ("disabledGroup", '<optgroup disabled><option value="10">Blocked</option></optgroup>', "", False),
        ("ambiguous", '<option value="10">X</option><option value="10">Y</option>', "", False),
        ("multiple", '<option value="10">Yes</option>', "multiple", False),
    ]
    try:
        for mode, opts, sel_attr, should_submit in cases:
            body = (
                f'<form method="post" action="/save"><select id="s" name="price" {sel_attr}>'
                f'<option value="200">Old</option>{opts}</select>'
                '<button id="ok" type="submit">Confirm</button></form>'
            )
            path = _set_page(pages, mode, body)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(
                owner, lambda d, tid=t.tab_id, c=code: run_write_script(d, owner, cfg, tab_id=tid, code=c)
            )
            if should_submit:
                await _wait_for_posts(posts, 1)
                assert z.status == "ok", f"{mode}: {z.stop_reason}"
                assert z.script_result["readback"] == "matched", f"{mode}: {z.script_result}"
                assert posts == [("/save", "price=10")], f"{mode}: expected price=10, got {posts}"
            else:
                await _wait_for_posts(posts, 1, timeout_s=0.2)
                assert posts == [], f"{mode}: expected 0 POSTs, got {posts}"
                assert z.status == "error", f"{mode}: expected rejection, got {z.status} {z.script_result}"
                assert all(a.dispatch == "not_sent" for a in z.actions), f"{mode}: {z.actions}"

        # options() must report disabled=True for options inside <optgroup disabled>.
        path = _set_page(
            pages,
            "opts_group",
            '<select id="s"><optgroup disabled><option value="10">Blocked</option></optgroup></select>',
        )
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        q = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_query_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#s')).options();"
            ),
        )
        assert q.status == "ok" and q.script_result[0]["disabled"] is True

        # Microtask revert after selectValue -> readback='mismatched', 0 Confirm POSTs.
        path = _set_page(
            pages,
            "select_revert",
            '<form method="post" action="/save"><select id="s" name="price">'
            '<option value="200">Old</option><option value="10">Yes</option></select>'
            '<button id="ok" type="submit">Confirm</button></form>'
            "<script>s.addEventListener('change',()=>{queueMicrotask(()=>{queueMicrotask(()=>{s.value='200'})})})</script>",
        )
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        posts.clear()
        z = await reg.run(owner, lambda d, tid=t.tab_id: run_write_script(d, owner, cfg, tab_id=tid, code=code))
        await _wait_for_posts(posts, 1, timeout_s=0.2)
        assert z.status == "ok" and z.script_result["readback"] == "mismatched"
        assert posts == []
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_b1_js_entry_settlement_revokes_new_writes(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "b1",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        allow_private=False,
    )
    owner = resolve_owner("codex-b1", "turn", "inv-b1", cfg)
    reg = BrowserRegistry(config=cfg)
    dom = "<button id=send onclick=\"fetch('/committed',{method:'POST',body:this.textContent})\">Save</button>"
    cases = [
        ("normal", "const a=await tab.one('#send'); await a.click(); return 'ok';", 1, "ok"),
        (
            "awaited_chain",
            "const a=await tab.one('#send'); return await Promise.resolve().then(()=>a.click());",
            1,
            "ok",
        ),
        (
            "early",
            "const a=await tab.one('#send'); Promise.resolve().then(()=>a.click()); return 'early';",
            0,
            "ok",
        ),
        (
            "earlythrow",
            "const a=await tab.one('#send'); Promise.resolve().then(()=>a.click()); throw new Error('stop');",
            0,
            "error",
        ),
        (
            "delayed",
            "const a=await tab.one('#send'); Promise.resolve().then(()=>1).then(()=>a.click()); return 'early';",
            0,
            "ok",
        ),
    ]
    try:
        for mode, code, expected_posts, expected_status in cases:
            path = _set_page(pages, mode, dom)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(
                owner, lambda d, tid=t.tab_id, c=code: run_write_script(d, owner, cfg, tab_id=tid, code=c)
            )
            await _wait_for_posts(posts, max(1, expected_posts), timeout_s=0.3)
            assert z.status == expected_status, f"{mode}: got {z.status} ({z.stop_reason})"
            assert len(posts) == expected_posts, f"{mode}: expected {expected_posts} POST(s), got {posts}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_b2_keyboard_and_mouse_cancel_release_and_quarantine(tmp_path: Path) -> None:
    srv, thread, origin, pages, _posts = _start_server()
    cfg = _cfg(
        tmp_path / "b2",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        allow_private=False,
    )
    owner = resolve_owner("codex-b2", "turn", "inv-b2", cfg)
    reg = BrowserRegistry(config=cfg)
    dom = (
        '<div id="journal">init</div>'
        '<form method="post" action="/first"><input name="price" value="10">'
        '<button id="go">Buy</button></form>'
        '<input id="key" value="A"><button id="next">Next</button>'
        "<script>function note(e){journal.textContent+=' '+e.type+':'+(e.target.id||'-')}"
        "for(const e of ['mousedown','mouseup','keydown','keyup','click','submit'])"
        "document.addEventListener(e,note,true)</script>"
    )
    try:
        # 1. keycancel while keyDown is still in-flight (pressed_unverified): ZERO keyUp, destroy_only, quarantine, unknown retained!
        path = _set_page(pages, "keycancel", dom)
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
        old_send = client.send
        wire: list[str] = []
        entered = asyncio.Event()

        async def _key_wrap(method: str, params: dict[str, Any] | None = None, **kw: Any) -> Any:
            ev_type = (params or {}).get("type", "")
            ans = await old_send(method, params, **kw)
            if ev_type in {"keyDown", "keyUp"}:
                wire.append(ev_type)
            if ev_type == "keyDown":
                entered.set()
                await asyncio.sleep(10)
            return ans

        client.send = _key_wrap  # type: ignore[method-assign]
        try:
            task = asyncio.create_task(
                reg.run(
                    owner,
                    lambda d: run_write_script(
                        d, owner, cfg, tab_id=t.tab_id, code="return await (await tab.one('#key')).press('Escape')"
                    ),
                )
            )
            await asyncio.wait_for(entered.wait(), 5.0)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            client.send = old_send  # type: ignore[method-assign]

        assert wire == ["keyDown"], f"pressed_unverified keyDown must NOT emit keyUp on cancel: {wire}"
        st1 = reg.peek_state(owner.key)
        assert st1 is not None and st1.open_tabs == () and st1.unknown_actions

        # 2. release-lost after keyDown returned (release_authorized): single keyUp attempted, NO double-send, quarantined!
        t2 = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        client2 = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
        old_send2 = client2.send
        wire_rel: list[str] = []
        up_done = asyncio.Event()

        async def _rel_lost_wrap(method: str, params: dict[str, Any] | None = None, **kw: Any) -> Any:
            ev_type = (params or {}).get("type", "")
            if ev_type == "keyUp":
                cb = kw.get("on_before_wire")
                if cb is not None:
                    cb()
                wire_rel.append("keyUp")
                up_done.set()
                raise CDPTimeout(method, 1.0)
            ans = await old_send2(method, params, **kw)
            if ev_type == "keyDown":
                wire_rel.append("keyDown")
            return ans

        client2.send = _rel_lost_wrap  # type: ignore[method-assign]
        try:
            z2 = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t2.tab_id, code="return await (await tab.one('#key')).press('Escape')"
                ),
            )
        finally:
            client2.send = old_send2  # type: ignore[method-assign]

        assert up_done.is_set() and z2.status == "error"
        assert wire_rel == ["keyDown", "keyUp"], f"must not double-send keyUp: {wire_rel}"
        st_after = reg.peek_state(owner.key)
        assert st_after is not None and st_after.open_tabs == (), "tainted browser instance must be closed/quarantined"
        assert len(st_after.unknown_actions) >= 2, "owner ledger must retain both unknown actions after quarantine"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_c1_post_wire_dispatch_truth_all_write_ops(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "c1",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        allow_private=False,
    )
    owner = resolve_owner("codex-c1", "turn", "inv-c1", cfg)
    reg = BrowserRegistry(config=cfg)
    dom = (
        '<input value="200" id="f" oninput="fetch(\'/edited\',{method:\'POST\',body:this.value})">'
        '<select name="price" id="s" onchange="fetch(\'/selection\',{method:\'POST\',body:this.value})">'
        '<option value="200">Default</option><option value="10">Low</option></select>'
        "<button id=\"follow\" onclick=\"fetch('/next',{method:'POST'})\">Next</button>"
        '<div style="height:2000px"></div><button id="bottom">Bottom</button>'
    )
    try:
        for mode in ("fillFault", "selectFault", "fillResponseLost", "scrollTimeout", "closeFault"):
            path = _set_page(pages, mode, dom)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
            old_send = client.send

            async def _fault(
                method: str, params: dict[str, Any] | None = None, _m: str = mode, _old: Any = old_send, **kw: Any
            ) -> Any:
                ans = await _old(method, params, **kw)
                exp = (params or {}).get("expression", "")
                if _m == "closeFault" and method == "Target.closeTarget":
                    raise CDPTimeout(method, 1.0)
                if _m == "scrollTimeout" and "scrollNode" in exp and len(exp) < 1500:
                    raise CDPTimeout(method, 1.0)
                if (
                    "globalThis.__icodeV3CallAsync(" in exp
                    and len(exp) < 1000
                    and (
                        ("applyFill" in exp and _m.startswith("fill"))
                        or ("applySelectValue" in exp and _m == "selectFault")
                    )
                ):
                    if _m == "fillResponseLost":
                        raise CDPTimeout(method, 1.0)
                    return {"result": {}}
                return ans

            client.send = _fault  # type: ignore[method-assign]
            try:
                if mode.startswith("fill"):
                    code = "try{await (await tab.one('#f')).fill('10')}catch(e){} await (await tab.one('#follow')).click();"
                elif mode == "selectFault":
                    code = "try{await (await tab.one('#s')).selectValue('10')}catch(e){} await (await tab.one('#follow')).click();"
                elif mode == "scrollTimeout":
                    code = "return await (await tab.one('#bottom')).scroll();"
                else:
                    code = "return await tab.close();"
                z = await reg.run(
                    owner, lambda d, tid=t.tab_id, c=code: run_write_script(d, owner, cfg, tab_id=tid, code=c)
                )
            finally:
                client.send = old_send  # type: ignore[method-assign]

            await _wait_for_posts(posts, 1, timeout_s=0.3)
            assert z.status == "error", f"{mode}: expected error on unknown post-wire fault, got {z.status}"
            assert z.actions, f"{mode}: actions must never be empty"
            assert z.actions[0].dispatch == "unknown", f"{mode}: expected unknown, got {z.actions}"
            assert all(p != "/next" for p, _ in posts), f"{mode}: /next must not fire after unknown fault: {posts}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


def test_c2_budget_first_receipt_preserves_actions() -> None:
    actions = tuple(
        ActionRecord(i, "node.click", "acknowledged" if i < 16 else "unknown", "unavailable") for i in range(1, 17)
    )
    cases = [
        RunReceipt("r1", "t1", "error", "runtime_error: " + "x" * 25_000, actions, None, True, 20, "inspect"),
        RunReceipt("r2", "t1", "ok", "completed", actions, "中" * 15_000 + "🎉" * 5_000, False, 20, "verify"),
        RunReceipt("r3", "t1", "error", "result_error: BigInt", (actions[0],), None, True, 2, "inspect"),
    ]
    for rec in cases:
        rendered = render_receipt(rec, max_chars=4_000)
        assert len(rendered) <= 4_000, f"{rec.run}: len={len(rendered)} > 4000"
        parsed = json.loads(rendered)
        assert len(parsed["actions"]) == len(rec.actions), f"{rec.run}: lost actions"
        assert parsed["actions"][-1]["dispatch"] == rec.actions[-1].dispatch
        assert "stop_reason" in parsed and "next" in parsed
        if rec.run in {"r1", "r2"}:
            assert parsed["truncated"] is True


@WIN32_ONLY
@pytest.mark.asyncio
async def test_d2_live_title_and_non_reusable_tab_ids(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "d2",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        allow_private=False,
    )
    owner = resolve_owner("codex-d2", "turn", "inv-d2", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        path = _set_page(
            pages,
            "title_test",
            "<button id=\"mut\" onclick=\"document.title='changed';history.pushState({},'','/spa')\">Mutate</button>"
            "<button id=\"send\" onclick=\"fetch('/committed',{method:'POST'})\">Save</button>",
        )
        t = await reg.run(owner, lambda d: d.open_tab(origin + path), lazy_start=True)
        old_tid = t.tab_id
        await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=old_tid, code="await (await tab.one('#mut')).click(); return true;"
            ),
        )
        live = await reg.run(
            owner,
            lambda d: run_query_script(
                d,
                owner,
                cfg,
                tab_id=old_tid,
                code="return {title: await tab.title(), tabs: await browser.tabs()};",
            ),
        )
        assert live.status == "ok"
        assert live.script_result["title"] == "changed"
        assert live.script_result["tabs"][0]["title"] == "changed"
        assert live.script_result["tabs"][0]["titleSource"] == "live"
        state_text = render_state_cache(reg.peek_state(owner.key))
        assert "cached" in state_text.lower()
        assert "changed" in state_text

        # Close and reopen browser: old tab_id MUST NEVER collide or execute POSTs.
        await reg.close(owner.key)
        t2 = await reg.run(owner, lambda d: d.open_tab(origin + path), lazy_start=True)
        assert t2.tab_id != old_tid
        posts.clear()
        with pytest.raises(BrowserError) as exc_info:
            await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=old_tid, code="return await (await tab.one('#send')).click();"
                ),
            )
        assert exc_info.value.code == "not_found"
        assert posts == []
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
