# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Acceptance matrix for Browser Use v0.3 three-mechanisms remediation (P01-P04, I01-I09, R01-R06).

Tests real Chrome + real AppContainer Boa helper + local loopback HTTP server with
strict per-test ``write_allowed_origins`` and explicit server event/POST verification.
"""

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

from icode_browser_use.egress import render_state_cache
from icode_browser_use.policy import BrowserConfig, parse_strict_origin, resolve_owner, validate_write_origin
from icode_browser_use.protocol import BrowserError, BrowserStateCache, TabSummary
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


def _cfg(
    shot_dir: Path,
    *,
    allowed_origins: frozenset[str] = frozenset(),
    write_allowed_origins: frozenset[str] = frozenset(),
    allow_private: bool = False,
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


async def _wait_for_posts(posts: list[tuple[str, str]], count: int, timeout_s: float = 0.6) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    while len(posts) < count and loop.time() < deadline:
        await asyncio.sleep(0.02)


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>untouched</title><body>{body}</body>".encode()
    return path


def test_p01_p02_default_deny_and_strict_write_origins() -> None:
    # P01: empty write_allowed_origins MUST deny writes even with allowed_origins or allow_private_origins=True!
    cfg_allow_only = BrowserConfig(
        allow_private_origins=True,
        allowed_origins=frozenset({"http://127.0.0.1:8080"}),
        write_allowed_origins=frozenset(),
    )
    with pytest.raises(BrowserError) as exc1:
        validate_write_origin("http://127.0.0.1:8080/page", cfg_allow_only)
    assert exc1.value.code == "policy_denied"

    cfg_private_only = BrowserConfig(allow_private_origins=True)
    with pytest.raises(BrowserError) as exc2:
        validate_write_origin("http://127.0.0.1:8080/page", cfg_private_only)
    assert exc2.value.code == "policy_denied"

    # P02: strict origin parser rejects wildcards, paths, queries, fragments, credentials.
    for bad in (
        "http://127.0.0.1:*",
        "http://*.example.com",
        "http://127.0.0.1:8080/path",
        "http://127.0.0.1:8080?x=1",
        "http://user:pw@127.0.0.1:8080",
        "ftp://127.0.0.1:8080",
    ):
        with pytest.raises(BrowserError):
            parse_strict_origin(bad)

    assert parse_strict_origin("http://127.0.0.1:8080") == "http://127.0.0.1:8080"
    cfg_exact = BrowserConfig(write_allowed_origins=frozenset({"http://127.0.0.1:8080"}))
    assert validate_write_origin("http://127.0.0.1:8080/x", cfg_exact) == "http://127.0.0.1:8080"
    with pytest.raises(BrowserError):
        validate_write_origin("http://127.0.0.1:9090/x", cfg_exact)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_i01_i02_i03_i04_native_activator_and_destroy_only(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "m1",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
    )
    owner = resolve_owner("tm-m1", "turn", "inv-m1", cfg)
    reg = BrowserRegistry(config=cfg)
    base_dom = (
        "<style>.b{position:absolute;left:230px;top:190px;width:220px;height:60px}</style>"
        '<form method="post" id="first" action="/first"><input name="price" value="10"></form>'
        '<form method="post" id="second" action="/second"><input name="price" value="200"></form>'
        '<button id="next" onclick="document.title+=\':next\'">Continue</button>'
        "<script>for(const k of ['mousedown','mouseup','click','submit'])"
        "document.addEventListener(k,e=>document.title+=':'+k+'-'+(e.target.id||'-'),true)</script>"
    )
    code = "const b=await tab.one('#go'); const x=await b.click(); await (await tab.one('#next')).click(); return x;"
    try:
        # I01: stable & decoration controls submit /first once.
        for name, html in [
            ("plain", '<button class="b" id="go" form="first">Pay</button>'),
            (
                "staticDecoration",
                '<button class="b" id="go" form="first"><span style="position:absolute;inset:0">Buy</span></button>',
            ),
            (
                "labelStable",
                '<label class="b" for="buy" id="go">Pay</label><button id="buy" form="first">First</button>',
            ),
        ]:
            path = _set_page(pages, name, base_dom + html)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(owner, lambda d, tid=t.tab_id: run_write_script(d, owner, cfg, tab_id=tid, code=code))
            await _wait_for_posts(posts, 1)
            assert z.status == "ok", f"{name}: {z.stop_reason}"
            assert posts == [("/first", "price=10")], f"{name}: got {posts}"

        # I02 & I03: hoverOwner (form change), hoverMove (moved off prepared coords),
        # labelChange (htmlFor switch), labelChild (nested label for other button) -> ZERO press, ZERO POST, ZERO Next!
        pre_conflicts = [
            (
                "hoverOwner",
                '<button class="b" id="go" form="first" onmouseenter="this.setAttribute(\'form\',\'second\')">Pay</button>',
            ),
            (
                "hoverFormAction",
                '<button class="b" id="go" form="first" onmouseenter="this.setAttribute(\'formaction\',\'/second\')">Pay</button>',
            ),
            (
                "hoverMove",
                '<button class="b" id="go" form="first" onmouseenter="this.style.top=\'340px\'">Pay</button>',
            ),
            (
                "labelChange",
                (
                    '<label class="b" for="buy" id="go" onmouseenter="this.htmlFor=\'other\'">Pay</label>'
                    '<button id="buy" form="first">First</button><button id="other" form="second">Second</button>'
                ),
            ),
            (
                "labelChild",
                (
                    '<div class="b" role="button" id="go" onmouseenter="lbl.hidden=false">'
                    '<label style="position:absolute;inset:0" id="lbl" for="other" hidden>Other</label></div>'
                    '<button id="other" form="second">Other</button>'
                ),
            ),
        ]
        for name, html in pre_conflicts:
            path = _set_page(pages, name, base_dom + html)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(owner, lambda d, tid=t.tab_id: run_write_script(d, owner, cfg, tab_id=tid, code=code))
            await _wait_for_posts(posts, 1, timeout_s=0.2)
            assert posts == [], f"{name}: expected 0 POSTs, got {posts}"
            assert z.status == "error", f"{name}: expected error halt, got {z.status}"
            assert all(a.dispatch == "not_sent" for a in z.actions), f"{name}: {z.actions}"
            tq = await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_query_script(d, owner, cfg, tab_id=tid, code="return await tab.title()"),
            )
            assert ":mousedown-" not in str(tq.script_result), f"{name}: unexpected mousedown: {tq.script_result}"
            assert ":next" not in str(tq.script_result), f"{name}: unexpected Continue: {tq.script_result}"

        # I04: afterPressParent -> mousedown reveals overlay over #go; driver MUST NOT emit mouseReleased!
        # Zero POST /card, zero POST /second, instance destroyed, owner ledger retains unknown!
        card_html = (
            "<div id=\"card\" onclick=\"if(event.target===this)fetch('/card',{method:'POST'})\">"
            '<button class="b" id="go" form="first" onmousedown="other.hidden=false">First</button>'
            '<button hidden class="b" id="other" form="second">Other</button></div>'
        )
        path = _set_page(pages, "afterPressParent", base_dom + card_html)
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
        old_send = client.send
        wire: list[str] = []

        async def _rec_wire(method: str, params: dict[str, Any] | None = None, **kw: Any) -> Any:
            t_ev = (params or {}).get("type", "")
            if t_ev in {"mousePressed", "mouseReleased"}:
                wire.append(t_ev)
            return await old_send(method, params, **kw)

        client.send = _rec_wire  # type: ignore[method-assign]
        posts.clear()
        try:
            z = await reg.run(owner, lambda d, tid=t.tab_id: run_write_script(d, owner, cfg, tab_id=tid, code=code))
        finally:
            client.send = old_send  # type: ignore[method-assign]
        await _wait_for_posts(posts, 1, timeout_s=0.3)
        assert wire == ["mousePressed"], f"afterPressParent MUST NOT emit mouseReleased, got {wire}"
        assert posts == [], f"afterPressParent MUST NOT trigger /card or /second, got {posts}"
        assert z.status == "error" and any(a.dispatch == "unknown" for a in z.actions)
        state = reg.peek_state(owner.key)
        assert state is not None and state.open_tabs == (), "quarantined instance must be closed"
        assert state.unknown_actions, "owner ledger MUST retain unknown action after destroy"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_i06_i07_dialog_interruption_vs_completed_dialog(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "dlg",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
    )
    owner = resolve_owner("tm-dlg", "turn", "inv-dlg", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # I06: mouseDownDlg & keyDownDlg -> NEVER return clicked=true/acknowledged; isolate & record unknown!
        for mode, tag_html, js in [
            (
                "mouseDownDlg",
                "<button id=\"go\" onmousedown='alert(1)'>Test</button>",
                "return await (await tab.one('#go')).click();",
            ),
            (
                "keyDownDlg",
                '<input id="go" type="text" onkeydown=\'alert(2)\'>',
                "return await (await tab.one('#go')).press('Escape');",
            ),
        ]:
            path = _set_page(
                pages,
                mode,
                f"{tag_html}<button id=\"n\" onclick=\"fetch('/n',{{method:'POST'}})\">N</button>",
            )
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(owner, lambda d, tid=t.tab_id, c=js: run_write_script(d, owner, cfg, tab_id=tid, code=c))
            assert z.status == "error", f"{mode}: must fail as interrupted, got {z}"
            assert any(a.dispatch == "unknown" for a in z.actions), f"{mode}: {z.actions}"
            st = reg.peek_state(owner.key)
            assert st is not None and st.open_tabs == (), f"{mode}: instance must be destroyed/quarantined"
            assert st.unknown_actions, f"{mode}: owner ledger must retain unknown"

        # I07: clickDlg (dialog opens after mouseReleased/click) -> acknowledged, respondDialog works!
        path = _set_page(
            pages,
            "clickDlg",
            "<button id=\"go\" onclick=\"alert(3);fetch('/ok',{method:'POST'})\">Go</button>",
        )
        t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
        posts.clear()
        z = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
            ),
        )
        assert z.status == "ok" and z.script_result["dialogOpened"] is True
        r = await reg.run(
            owner,
            lambda d, tid=t.tab_id: run_write_script(
                d, owner, cfg, tab_id=tid, code="return await tab.respondDialog(true);"
            ),
        )
        await _wait_for_posts(posts, 1)
        assert r.status == "ok" and posts == [("/ok", "")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r01_r02_cancel_release_persists_owner_ledger_and_isolates_owners(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "r01",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
    )
    owner_a = resolve_owner("tm-owner-a", "turn", "inv-a", cfg)
    owner_b = resolve_owner("tm-owner-b", "turn", "inv-b", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        path = _set_page(
            pages,
            "cancelRelease",
            "<button id=\"go\" onclick=\"fetch('/go',{method:'POST'})\">Go</button>",
        )
        t = await reg.run(owner_a, lambda d: d.open_tab(origin + path), lazy_start=True)
        client = await reg.run(owner_a, lambda d: asyncio.sleep(0, result=d._client))
        old_send = client.send
        signal = asyncio.Event()

        async def _wrap(method: str, params: dict[str, Any] | None = None, **kw: Any) -> Any:
            ans = await old_send(method, params, **kw)
            if (params or {}).get("type") == "mouseReleased":
                signal.set()
                await asyncio.sleep(9)
            return ans

        client.send = _wrap  # type: ignore[method-assign]
        posts.clear()
        try:
            task = asyncio.create_task(
                reg.run(
                    owner_a,
                    lambda d: run_write_script(
                        d, owner_a, cfg, tab_id=t.tab_id, code="return await (await tab.one('#go')).click();"
                    ),
                )
            )
            await asyncio.wait_for(signal.wait(), 5.0)
            await asyncio.sleep(0.05)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            client.send = old_send  # type: ignore[method-assign]

        await _wait_for_posts(posts, 1)
        assert posts == [("/go", "")]
        # Immediate peek_state after quarantine/close MUST STILL expose unknown action to owner_a!
        st_imm = reg.peek_state(owner_a.key)
        assert st_imm is not None and st_imm.unknown_actions
        assert "unknown" in render_state_cache(st_imm).lower()
        # Cross-owner isolation: owner_b sees NOTHING from owner_a!
        assert reg.peek_state(owner_b.key) is None
        # Reopening browser for owner_a MUST STILL retain the unresolved unknown action!
        await reg.run(owner_a, lambda d: d.open_tab(origin + path), lazy_start=True)
        st_reopen = reg.peek_state(owner_a.key)
        assert st_reopen is not None and st_reopen.unknown_actions
        assert "unknown" in render_state_cache(st_reopen).lower()
    finally:
        await reg.close(owner_a.key)
        await reg.close(owner_b.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r03_r04_malformed_inner_replies_halt_writes(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "r03",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
    )
    owner = resolve_owner("tm-r03", "turn", "inv-r03", cfg)
    reg = BrowserRegistry(config=cfg)
    dom = (
        '<button id="go">Go</button>'
        "<button id=\"next\" onclick=\"fetch('/next',{method:'POST'})\">Next</button>"
        "<input id=\"f\" oninput=\"fetch('/edited',{method:'POST',body:this.value})\">"
        '<select id="s"><option value="200">Old</option><option value="10">Ten</option></select>'
        '<div style="height:1800px"></div><button id="bot">Bot</button>'
    )
    cases = [
        (
            "malformedPostCheck",
            "verifyClickAfterPress",
            "await (await tab.one('#go')).click(); await (await tab.one('#next')).click();",
        ),
        (
            "malformedFill",
            "applyFill",
            "await (await tab.one('#f')).fill('10'); await (await tab.one('#next')).click();",
        ),
        (
            "malformedSelect",
            "applySelectValue",
            "await (await tab.one('#s')).selectValue('10'); await (await tab.one('#next')).click();",
        ),
        (
            "malformedScroll",
            "scrollNode",
            "await (await tab.one('#bot')).scroll(); await (await tab.one('#next')).click();",
        ),
        ("closeFalse", "Target.closeTarget", "return await tab.close();"),
    ]
    try:
        for mode, match_tok, code in cases:
            path = _set_page(pages, mode, dom)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
            old_send = client.send

            async def _fault(
                method: str,
                params: dict[str, Any] | None = None,
                _m: str = mode,
                _tok: str = match_tok,
                _old: Any = old_send,
                **kw: Any,
            ) -> Any:
                ans = await _old(method, params, **kw)
                exp = (params or {}).get("expression", "")
                if _m == "closeFalse" and method == _tok:
                    return {"success": False}
                if _m != "closeFalse" and _tok in exp and len(exp) < 1400:
                    return {"result": {"type": "object", "value": {"ok": True}}}
                return ans

            client.send = _fault  # type: ignore[method-assign]
            posts.clear()
            try:
                z = await reg.run(
                    owner, lambda d, tid=t.tab_id, c=code: run_write_script(d, owner, cfg, tab_id=tid, code=c)
                )
            finally:
                client.send = old_send  # type: ignore[method-assign]
            await _wait_for_posts(posts, 1, timeout_s=0.2)
            assert z.status == "error", f"{mode}: malformed reply must fail, got {z}"
            assert z.actions and z.actions[-1].dispatch == "unknown", f"{mode}: {z.actions}"
            assert all(p != "/next" for p, _ in posts), f"{mode}: /next must NOT fire: {posts}"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@pytest.mark.asyncio
async def test_i09_unconfirmed_close_retains_quota_and_blocks_overwrite() -> None:
    class _StuckDriver:
        is_open = True
        is_tainted = False
        exit_confirmed = False

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(open_tabs=(TabSummary("t1", "http://127.0.0.1/", "T", True, 1),))

        async def start(self) -> None:
            return

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            raise RuntimeError("close hung")

        def terminate_sync(self) -> None:
            # Simulates failure to confirm process exit.
            return

    cfg = BrowserConfig(max_instances=2)
    owner_stuck = resolve_owner("stuck", "turn", "i1", cfg)
    owner_other = resolve_owner("other", "turn", "i2", cfg)
    reg = BrowserRegistry(factory=lambda o, c: _StuckDriver(), config=cfg)  # type: ignore[arg-type]
    await reg.run(owner_stuck, lambda d: asyncio.sleep(0), lazy_start=True)
    await reg.close(owner_stuck.key)
    assert reg.active_quota_count == 1, "unconfirmed close MUST retain quota"
    with pytest.raises(BrowserError) as exc:
        await reg.run(owner_stuck, lambda d: asyncio.sleep(0), lazy_start=True)
    assert exc.value.code == "unavailable", "must not overwrite unclosed instance slot"
    # Other owner remains independent within remaining quota!
    await reg.run(owner_other, lambda d: asyncio.sleep(0), lazy_start=True)
    assert reg.active_quota_count == 2


@pytest.mark.asyncio
async def test_r02_owner_ledger_capacity_dedup_and_write_refusal() -> None:
    from icode_browser_use.broker import PROTOCOL_VERSION, RunBroker
    from icode_browser_use.protocol import ActionRecord
    from icode_browser_use.runtime import OWNER_LEDGER_CAPACITY, OwnerActionLedger

    ledger = OwnerActionLedger()
    # Same seq across DIFFERENT run_ids MUST stay distinct.
    ledger.record_unknown(ActionRecord(1, "node.click", "unknown", run_id="r1", tab_id="t1", reason="timeout"))
    ledger.record_unknown(ActionRecord(1, "node.click", "unknown", run_id="r2", tab_id="t1", reason="timeout"))
    assert len(ledger.unresolved()) == 2
    # Same (run_id, seq) deduplicates in place.
    ledger.record_unknown(ActionRecord(1, "node.click", "unknown", run_id="r1", tab_id="t1", reason="updated"))
    assert len(ledger.unresolved()) == 2
    # Fill to exact capacity and verify 33rd does NOT silently evict existing records.
    for i in range(3, OWNER_LEDGER_CAPACITY + 1):
        ledger.record_unknown(ActionRecord(i, "node.fill", "unknown", run_id=f"r{i}", tab_id="t1", reason="lost"))
    assert ledger.is_full is True
    first_keys = {(r.run_id, r.seq) for r in ledger.unresolved()}
    ledger.record_unknown(ActionRecord(99, "node.press", "unknown", run_id="overflow", tab_id="t1", reason="lost"))
    assert len(ledger.unresolved()) == OWNER_LEDGER_CAPACITY
    assert {(r.run_id, r.seq) for r in ledger.unresolved()} == first_keys

    # Broker refuses new writes when owner ledger is full.
    class _NoopDriver:
        is_open = True
        is_tainted = False
        exit_confirmed = False

        async def tab_info(self, tab_id: str) -> TabSummary:
            return TabSummary(tab_id, "http://127.0.0.1:8080/", "T", True, 1)

    broker = RunBroker(
        driver=_NoopDriver(),  # type: ignore[arg-type]
        owner_key=("s", "b"),
        run_id="r-full",
        tab_id="t1",
        doc_epoch=1,
        readonly=False,
        initial_origin="http://127.0.0.1:8080",
        initial_tab_ids=frozenset({"t1"}),
        config=BrowserConfig(write_allowed_origins=frozenset({"http://127.0.0.1:8080"})),
        ledger_is_full=lambda: ledger.is_full,
    )
    with pytest.raises(BrowserError) as exc:
        await broker.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r-full", "seq": 1, "method": "tab.close", "handle": None, "args": {}}
        )
    assert exc.value.code == "write_halted"
    assert "ledger" in exc.value.message.lower()


@WIN32_ONLY
@pytest.mark.asyncio
async def test_c4f_span_label_base_target_focus_and_unverified_release(tmp_path: Path) -> None:
    from icode_browser_use.cdp import CDPTimeout

    srv, thread, origin, pages, posts = _start_server()
    cfg = _cfg(
        tmp_path / "c4f",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
    )
    owner = resolve_owner("tm-c4f", "turn", "inv-c4f", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. spanStable / swapSpan / swapLabel / baseDefault / baseExplicit / baseSwitch
        for name, html, sel, expect_ok, expect_path, expect_title_tok in [
            (
                "spanStable",
                (
                    '<form id="f1" method="post" action="/first"><input name="price" value="10"></form>'
                    '<button id="buy" form="f1"><span id="txt">Pay</span></button>'
                ),
                "#txt",
                True,
                "/first",
                "",
            ),
            (
                "swapSpan",
                (
                    '<form id="f1" method="post" action="/first"><input name="price" value="10"></form>'
                    '<form id="f2" method="post" action="/second"><input name="price" value="200"></form>'
                    '<button id="buy" form="f1" onmouseenter="this.setAttribute(\'form\',\'f2\')"><span id="txt">Pay</span></button>'
                ),
                "#txt",
                False,
                "",
                "",
            ),
            (
                "swapLabel",
                (
                    '<form id="f1" method="post" action="/first"><input name="price" value="10"></form>'
                    '<form id="f2" method="post" action="/second"><input name="price" value="200"></form>'
                    '<button id="buy" form="f1">One</button><button id="other" form="f2">Two</button>'
                    '<label for="buy" onmouseenter="this.htmlFor=\'other\'"><span id="txt">Go</span></label>'
                ),
                "#txt",
                False,
                "",
                "",
            ),
            (
                "baseDefault",
                (
                    '<base target="a"><iframe name="a"></iframe><iframe name="b"></iframe>'
                    '<form id="f1" method="post" action="/receipt"><input name="price" value="10"></form>'
                    '<button id="buy" form="f1">Pay</button>'
                    '<script>for(const f of document.querySelectorAll("iframe"))f.onload=()=>{if(f.contentWindow.location.pathname==="/receipt")document.title+=":recv-"+f.name}</script>'
                ),
                "#buy",
                True,
                "/receipt",
                ":recv-a",
            ),
            (
                "baseExplicit",
                (
                    '<base target="a"><iframe name="a"></iframe><iframe name="b"></iframe>'
                    '<form id="f1" method="post" action="/receipt" target="a"><input name="price" value="10"></form>'
                    '<button id="buy" form="f1" onmouseenter="document.querySelector(\'base\').target=\'b\'">Pay</button>'
                    '<script>for(const f of document.querySelectorAll("iframe"))f.onload=()=>{if(f.contentWindow.location.pathname==="/receipt")document.title+=":recv-"+f.name}</script>'
                ),
                "#buy",
                True,
                "/receipt",
                ":recv-a",
            ),
            (
                "baseSwitch",
                (
                    '<base target="a"><iframe name="a"></iframe><iframe name="b"></iframe>'
                    '<form id="f1" method="post" action="/receipt"><input name="price" value="10"></form>'
                    '<button id="buy" form="f1" onmouseenter="document.querySelector(\'base\').target=\'b\'">Pay</button>'
                ),
                "#buy",
                False,
                "",
                "",
            ),
        ]:
            path = _set_page(pages, name, html)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(
                owner,
                lambda d, tid=t.tab_id, s=sel: run_write_script(
                    d, owner, cfg, tab_id=tid, code=f"return await (await tab.one('{s}')).click();"
                ),
            )
            await _wait_for_posts(posts, 1, timeout_s=0.3)
            if expect_ok:
                assert z.status == "ok", f"{name}: {z.stop_reason}"
                assert [p for p, _ in posts] == [expect_path], f"{name}: {posts}"
                if expect_title_tok:
                    tq = await reg.run(
                        owner,
                        lambda d, tid=t.tab_id: run_query_script(
                            d, owner, cfg, tab_id=tid, code="return await tab.title()"
                        ),
                    )
                    assert expect_title_tok in str(tq.script_result), f"{name}: {tq.script_result}"
            else:
                assert z.status == "error", f"{name}: expected error halt"
                assert all(a.dispatch == "not_sent" for a in z.actions), f"{name}: {z.actions}"
                assert posts == [], f"{name}: unexpected POST {posts}"

        # 2. focusNormal (v0.3: button Enter rejected pre-focus, explicit click succeeds) / focusMicro / focusMicroFill
        for name, html, js, expect_ok in [
            (
                "focusNormalExplicit",
                (
                    '<form id="f1" method="post" action="/first"><input name="price" value="10">'
                    '<button id="buy">Pay</button></form>'
                ),
                "return await (await tab.one('#buy')).click();",
                True,
            ),
            (
                "focusNormalEnterRestricted",
                (
                    '<form id="f1" method="post" action="/first"><input name="price" value="10">'
                    '<button id="buy">Pay</button></form>'
                ),
                "return await (await tab.one('#buy')).press('Enter');",
                False,
            ),
            (
                "focusMicro",
                (
                    '<form id="f1" method="post" action="/first"><input name="price" value="10"></form>'
                    '<form id="f2" method="post" action="/second"><input name="price" value="200"></form>'
                    '<button id="buy" form="f1" onfocus="Promise.resolve().then(()=>other.focus())">Buy</button>'
                    '<button id="other" form="f2">Other</button>'
                ),
                "return await (await tab.one('#buy')).press('Enter');",
                False,
            ),
            (
                "focusMicroFill",
                '<input id="buy" onfocus="Promise.resolve().then(()=>other.focus())"><input id="other">',
                "return await (await tab.one('#buy')).fill('10');",
                False,
            ),
        ]:
            path = _set_page(pages, name, html)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            posts.clear()
            z = await reg.run(owner, lambda d, tid=t.tab_id, c=js: run_write_script(d, owner, cfg, tab_id=tid, code=c))
            await _wait_for_posts(posts, 1, timeout_s=0.3)
            if expect_ok:
                assert z.status == "ok" and posts == [("/first", "price=10")], f"{name}: {z} {posts}"
            else:
                assert z.status == "error" and all(a.dispatch == "not_sent" for a in z.actions), f"{name}: {z}"
                assert posts == [], f"{name}: unexpected POST {posts}"

        # 3. cardCancel & cardTimeout while mousePressed is unverified -> ZERO mouseReleased, ZERO /card, quarantined!
        card_html = (
            "<div id=\"card\" onclick=\"if(event.target===this)fetch('/card',{method:'POST'})\">"
            '<button style="position:absolute;left:200px;top:200px;width:180px;height:50px" id="go" '
            'onmousedown="other.hidden=false">Go</button>'
            '<button hidden style="position:absolute;left:200px;top:200px;width:180px;height:50px" id="other">Other</button></div>'
        )
        for mode in ("cardCancel", "cardTimeout"):
            path = _set_page(pages, mode, card_html)
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
            old_send = client.send
            wire: list[str] = []
            sig = asyncio.Event()

            async def _wrap(
                method: str,
                params: dict[str, Any] | None = None,
                _m: str = mode,
                _old: Any = old_send,
                _wire: list[str] = wire,
                _sig: asyncio.Event = sig,
                **kw: Any,
            ) -> Any:
                ev_t = (params or {}).get("type", "")
                if ev_t in {"mousePressed", "mouseReleased"}:
                    _wire.append(ev_t)
                ans = await _old(method, params, **kw)
                if ev_t == "mousePressed":
                    if _m == "cardTimeout":
                        raise CDPTimeout(method, 1.0)
                    _sig.set()
                    await asyncio.sleep(10)
                return ans

            client.send = _wrap  # type: ignore[method-assign]
            posts.clear()
            try:
                if mode == "cardCancel":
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
                else:
                    z = await reg.run(
                        owner,
                        lambda d, tid=t.tab_id: run_write_script(
                            d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
                        ),
                    )
                    assert z.status == "error"
            finally:
                client.send = old_send  # type: ignore[method-assign]
            await _wait_for_posts(posts, 1, timeout_s=0.2)
            assert wire == ["mousePressed"], f"{mode}: must NOT emit mouseReleased, got {wire}"
            assert posts == [], f"{mode}: must NOT trigger /card, got {posts}"
            st = reg.peek_state(owner.key)
            assert st is not None and st.open_tabs == () and st.unknown_actions
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_c4f_four_run_dialog_and_close_preserve_all_unknowns(tmp_path: Path) -> None:
    from icode_browser_use.cdp import CDPTimeout

    srv, thread, origin, pages, _posts = _start_server()
    cfg = _cfg(
        tmp_path / "ledger4",
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
    )
    owner = resolve_owner("tm-ledger4", "turn", "inv-ledger4", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        for idx in range(2):
            path = _set_page(
                pages,
                f"entry{idx}",
                f"<button id='go' onclick=\"if(confirm('Send'))fetch('/saved',{{"
                f"method:'POST',body:'/entry{idx}'}})\">Send</button>",
            )
            t = await reg.run(owner, lambda d, p=path: d.open_tab(origin + p), lazy_start=True)
            await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_write_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#go')).click();"
                ),
            )
            client = await reg.run(owner, lambda d: asyncio.sleep(0, result=d._client))
            old_send = client.send

            async def _fault(method: str, params: dict[str, Any] | None = None, _old: Any = old_send, **kw: Any) -> Any:
                ans = await _old(method, params, **kw)
                if method in {"Page.handleJavaScriptDialog", "Target.closeTarget"}:
                    raise CDPTimeout(method, 1.0)
                return ans

            client.send = _fault  # type: ignore[method-assign]
            try:
                z1 = await reg.run(
                    owner,
                    lambda d, tid=t.tab_id: run_write_script(
                        d, owner, cfg, tab_id=tid, code="return await tab.respondDialog(true);"
                    ),
                )
                z2 = await reg.run(
                    owner,
                    lambda d, tid=t.tab_id: run_write_script(
                        d, owner, cfg, tab_id=tid, code="return await tab.close();"
                    ),
                )
            finally:
                client.send = old_send  # type: ignore[method-assign]
            assert z1.actions and z1.actions[0].run_id == z1.run
            assert z2.actions and z2.actions[0].run_id == z2.run
        unresolved = reg.ledger_for(owner.key).unresolved()
        assert len(unresolved) == 4, f"Expected 4 distinct unknown records, got {len(unresolved)}: {unresolved}"
        assert len({(u.run_id, u.seq) for u in unresolved}) == 4
        assert all(u.run_id for u in unresolved)
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
