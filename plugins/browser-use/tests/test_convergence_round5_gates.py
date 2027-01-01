# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""3-control convergence verification for Browser Use v0.3 core problem families."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
SCRIPTS_ROOT = PLUGIN_ROOT / "scripts"
for _p in (str(BUNDLE_ROOT), str(SCRIPTS_ROOT)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import g5_benchmark
import grader
from icode_browser_use.broker import RunBroker, _split_top_level_field
from icode_browser_use.cdp import launcher as cdp_launcher
from icode_browser_use.driver.chrome import ChromeDriver
from icode_browser_use.driver.tabs import TabRecord, compose_frame_url, create_target_owned, poll_wait_for
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import BrowserError, BrowserStateCache, ScreenshotOutcome, TabSummary
from icode_browser_use.runner import run_query_script, run_write_script
from icode_browser_use.runtime import BrowserRegistry

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Real Chrome + AppContainer gate requires win32")


def _start_server() -> tuple[ThreadingHTTPServer, threading.Thread, str, dict[str, bytes], list[tuple[str, str]]]:
    pages: dict[str, bytes] = {}
    posts: list[tuple[str, str]] = []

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

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode("utf-8", "replace")
            posts.append((self.path, body))
            resp = b"<!doctype html><body><div id='submitted'>ok</div></body>"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, thread, f"http://127.0.0.1:{srv.server_port}", pages, posts


def _stop_server(srv: ThreadingHTTPServer, thread: threading.Thread) -> None:
    srv.shutdown()
    srv.server_close()
    thread.join(timeout=3.0)


def _cfg(shot_dir: Path, *, origin: str, op_timeout: float = 15.0) -> BrowserConfig:
    return BrowserConfig(
        headless=True,
        allow_private_origins=False,
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(shot_dir),
        op_timeout=op_timeout,
        start_timeout=20.0,
        close_timeout=5.0,
    )


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>R5-{name}</title><body>{body}</body>".encode()
    return path


class _FakeChild:
    def __init__(self, *, exit_on_terminate: bool = True) -> None:
        self.pid = 51515
        self.alive = True
        self.exit_on_terminate = exit_on_terminate
        self.terminate_calls = 0

    async def terminate_tree(self, *, timeout: float = 5.0) -> None:
        del timeout
        self.terminate_calls += 1
        if self.exit_on_terminate:
            self.alive = False

    def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
        del timeout
        self.terminate_calls += 1
        if self.exit_on_terminate:
            self.alive = False


# ---------------------------------------------------------------------------
# Family 1: Async lifecycle invariants (#1 P1, #4, #5, #6)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_f1_cancel_close_during_stale_sweep_never_releases_quota_early(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sweep_entered = asyncio.Event()
    sweep_release = asyncio.Event()
    spawn_count = 0
    children: list[_FakeChild] = []

    monkeypatch.setattr(cdp_launcher, "_stale_sweep_done", False)
    monkeypatch.setattr(cdp_launcher, "discover_chrome", lambda _c="": "/fake/chrome")

    orig_to_thread = asyncio.to_thread

    async def _slow_sweep(fn: Any, *args: Any, **kwargs: Any) -> Any:
        if fn is cdp_launcher.sweep_stale_profiles:
            sweep_entered.set()
            await sweep_release.wait()
            return None
        return await orig_to_thread(fn, *args, **kwargs)

    def _spawn(*_a: Any, **_kw: Any) -> Any:
        nonlocal spawn_count
        spawn_count += 1
        ch = _FakeChild(exit_on_terminate=False)
        children.append(ch)
        return ch

    async def _timeout_port(*_a: Any, **_kw: Any) -> int:
        raise BrowserError("timeout", "DevTools port timeout")

    monkeypatch.setattr(cdp_launcher.asyncio, "to_thread", _slow_sweep)
    monkeypatch.setattr(cdp_launcher, "spawn_browser", _spawn)
    monkeypatch.setattr(cdp_launcher, "_await_devtools_port", _timeout_port)

    # Case A (negative): terminate_all_sync() called while STARTING + stubborn live child -> quota retained & atexit registered.
    # Shield launch_chrome once so we deterministically exercise the late-spawn-after-terminate_all_sync race.
    terminate_sync_calls = 0

    class _LateSpawnDriver(ChromeDriver):
        async def start(self) -> None:
            self._starting = True
            launch_task = asyncio.create_task(
                cdp_launcher.launch_chrome(
                    executable=self._config.chrome_path,
                    headless=True,
                    ready_timeout=0.5,
                    on_spawn=self._on_process_spawned,
                    should_abort=None,
                )
            )
            try:
                self._launch = await asyncio.shield(launch_task)
            except asyncio.CancelledError:
                await sweep_release.wait()
                try:
                    self._launch = await launch_task
                except BrowserError:
                    pass
                raise
            finally:
                self._starting = False

        def terminate_sync(self) -> None:
            nonlocal terminate_sync_calls
            terminate_sync_calls += 1
            super().terminate_sync()

    cfg = BrowserConfig(max_instances=1, screenshot_dir=str(tmp_path), start_timeout=5.0, close_timeout=1.0)
    reg = BrowserRegistry(factory=lambda o, c: _LateSpawnDriver(o, c), config=cfg)
    owner = resolve_owner("s-f1-1", "turn", "i1", cfg, binding_id="b")

    open_task = asyncio.create_task(reg.run(owner, lambda d: d.list_tabs(), lazy_start=True))
    await sweep_entered.wait()
    reg.terminate_all_sync()
    assert reg.active_quota_count == 1
    assert reg._atexit_registered is True
    sweep_release.set()
    with pytest.raises((BrowserError, asyncio.CancelledError)):
        await open_task

    assert spawn_count == 1
    assert children[0].alive is True
    assert reg.active_quota_count == 1
    assert reg._atexit_registered is True
    closed_ok, warn = await reg.close(owner.key, timeout_s=0.3)
    assert closed_ok is False and "Unconfirmed" in warn
    assert reg.active_quota_count == 1
    with pytest.raises(BrowserError, match="Unconfirmed|confirmed exited"):
        await reg.run(owner, lambda d: d.list_tabs(), lazy_start=True)

    # Confirm cleanup once stubborn child exits.
    children[0].alive = False
    ok_final, _ = await reg.close(owner.key, timeout_s=0.5)
    assert ok_final is True and reg.active_quota_count == 0
    assert reg._atexit_registered is False

    # Case B (positive): async close() cancels start_task non-blockingly WITHOUT calling terminate_sync().
    sweep_entered.clear()
    sweep_release.clear()
    monkeypatch.setattr(cdp_launcher, "_stale_sweep_done", False)
    spawn_count = 0
    sync_calls_b = 0

    class _CountingChromeDriver(ChromeDriver):
        def terminate_sync(self) -> None:
            nonlocal sync_calls_b
            sync_calls_b += 1
            super().terminate_sync()

    reg_real = BrowserRegistry(factory=lambda o, c: _CountingChromeDriver(o, c), config=cfg)
    open_task2 = asyncio.create_task(reg_real.run(owner, lambda d: d.list_tabs(), lazy_start=True))
    await sweep_entered.wait()
    close_task2 = asyncio.create_task(reg_real.close(owner.key, timeout_s=1.0))
    await asyncio.sleep(0.02)
    sweep_release.set()
    with pytest.raises(BrowserError) as exc_abort:
        await open_task2
    assert exc_abort.value.code == "cancelled"
    ok2, _ = await close_task2
    assert ok2 is True
    assert sync_calls_b == 0
    assert spawn_count == 0
    assert reg_real.active_quota_count == 0


@pytest.mark.asyncio
async def test_f1_recycle_disconnect_checks_entry_close_epoch(tmp_path: Path) -> None:
    term_entered = asyncio.Event()
    term_release = asyncio.Event()
    started: list[str] = []
    navigated: list[str] = []

    class _MockDriver:
        def __init__(self, tag: str, *, initially_dead: bool = False) -> None:
            self.tag = tag
            self._open = not initially_dead
            self._alive = True
            self.is_tainted = False

        @property
        def is_open(self) -> bool:
            return self._open

        @property
        def exit_confirmed(self) -> bool:
            return not self._alive

        def bind_owner_ledger(self, _cb: Any, _gen: int) -> None:
            return

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(open_tabs=(), browser_open=self._open)

        async def start(self) -> None:
            started.append(self.tag)
            self._open = True

        async def open_tab(self, url: str, *, tab_id: str | None = None) -> TabSummary:
            del tab_id
            navigated.append(f"{self.tag}:{url}")
            return TabSummary("t1", url, "ok", True, 1)

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            if self.tag == "A":
                term_entered.set()
                await term_release.wait()
            self._open = False
            self._alive = False

        def terminate_sync(self) -> None:
            self._open = False
            self._alive = False

    made = 0

    def _factory(_o: Any, _c: Any) -> Any:
        nonlocal made
        made += 1
        return _MockDriver("A" if made == 1 else "B", initially_dead=(made == 1))

    cfg_r = BrowserConfig(screenshot_dir=str(tmp_path), close_timeout=2.0)
    reg = BrowserRegistry(factory=_factory, config=cfg_r)
    owner = resolve_owner("s-f1-4", "turn", "i1", cfg_r, binding_id="b")
    # Seed dead-but-alive instance A directly in slot.
    first = _factory(owner, reg.config)
    from icode_browser_use.runtime import _Instance, _Slot

    slot = _Slot()
    inst_a = _Instance(owner=owner, driver=first, instance_gen=1, state="READY", created_at_epoch=0)
    slot.current = inst_a
    reg._slots[owner.key] = slot
    reg._quota.add(inst_a)

    open_b = asyncio.create_task(reg.run(owner, lambda d: d.open_tab("http://127.0.0.1/b"), lazy_start=True))
    await term_entered.wait()
    close_t = asyncio.create_task(reg.close(owner.key, timeout_s=1.0))
    await asyncio.sleep(0.02)
    close_t.cancel()
    with pytest.raises(asyncio.CancelledError):
        await close_t
    term_release.set()
    with pytest.raises(BrowserError, match="closed while recycling"):
        await open_b
    assert started == []
    assert navigated == []
    assert reg.active_quota_count == 0


@pytest.mark.asyncio
async def test_f1_create_target_owned_settles_or_quarantines_on_timeout() -> None:
    late_gate = asyncio.Event()

    class _LateClient:
        def __init__(self, *, deliver_late: bool) -> None:
            self.deliver_late = deliver_late
            self.closed = False

        async def send(self, method: str, params: dict[str, Any], **kw: Any) -> dict[str, Any]:
            del method, params, kw
            if self.deliver_late:
                await late_gate.wait()
                return {"targetId": "late-tid"}
            await asyncio.sleep(5.0)
            return {"targetId": "never"}

    # Timeout with late arrival within settle window -> returns ("late-tid", "timeout") for rollback.
    t = asyncio.create_task(create_target_owned(_LateClient(deliver_late=True), timeout_s=0.05, settle_s=0.5))  # type: ignore[arg-type]
    await asyncio.sleep(0.08)
    late_gate.set()
    tid, outcome = await t
    assert (tid, outcome) == ("late-tid", "timeout")

    # Timeout with no reply past settle window -> returns ("", "timeout") so caller quarantines.
    tid2, outcome2 = await create_target_owned(_LateClient(deliver_late=False), timeout_s=0.04, settle_s=0.05)  # type: ignore[arg-type]
    assert (tid2, outcome2) == ("", "timeout")


@pytest.mark.asyncio
async def test_f1_close_lock_wait_bounded_and_drained_by_inflight_op(tmp_path: Path) -> None:
    op_entered = asyncio.Event()
    op_release = asyncio.Event()
    closed_tags: list[str] = []

    class _SlowOpDriver:
        def __init__(self) -> None:
            self._open = False
            self._alive = True
            self.is_tainted = False

        @property
        def is_open(self) -> bool:
            return self._open

        @property
        def exit_confirmed(self) -> bool:
            return not self._alive

        def bind_owner_ledger(self, _cb: Any, _gen: int) -> None:
            return

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(open_tabs=(), browser_open=self._open)

        async def start(self) -> None:
            self._open = True

        async def slow_op(self) -> str:
            op_entered.set()
            await op_release.wait()
            return "done"

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            closed_tags.append("closed")
            self._open = False
            self._alive = False

        def terminate_sync(self) -> None:
            closed_tags.append("sync")
            self._open = False
            self._alive = False

    cfg_s = BrowserConfig(screenshot_dir=str(tmp_path))
    reg = BrowserRegistry(factory=lambda _o, _c: _SlowOpDriver(), config=cfg_s)
    owner = resolve_owner("s-f1-6", "turn", "i1", cfg_s, binding_id="b")
    op_task = asyncio.create_task(reg.run(owner, lambda d: d.slow_op(), lazy_start=True))
    await op_entered.wait()
    t0 = time.monotonic()
    ok, warn = await reg.close(owner.key, timeout_s=0.12)
    elapsed = time.monotonic() - t0
    assert ok is False and "in_flight" in warn
    assert elapsed < 0.5
    assert reg.active_quota_count == 1
    op_release.set()
    assert await op_task == "done"
    assert closed_tags == ["closed"]
    assert reg.active_quota_count == 0


# ---------------------------------------------------------------------------
# Family 2 & 3: Real Chrome checks (#2, #3, #8, #9, #12, #13) + Family 4 (#7, #14, #15)
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_f2_f3_f4_real_chrome_three_control_matrix(tmp_path: Path) -> None:
    srv, thread, origin, pages, posts = _start_server()
    try:
        # #3 formatted inputs (positive + negative + onfocus perturbation)
        fmt_path = _set_page(
            pages,
            "fmt",
            '<input id="dt" type="date" value="2026-01-02">'
            '<input id="rg" type="range" min="0" max="100" value="20">'
            '<input id="cl" type="color" value="#ff00aa">'
            '<input id="nm" type="number" value="7">'
            '<input id="rgm" type="range" min="0" max="10" value="2" onfocus="this.max=\'3\'">'
            '<script>window.__ev=[];for(const id of ["dt","rg","cl","nm","rgm"]){'
            "const el=document.getElementById(id);"
            'el.addEventListener("input",()=>window.__ev.push(id+":input"));'
            'el.addEventListener("change",()=>window.__ev.push(id+":change"));}</script>',
        )
        # #13 visibility delegation
        vis_path = _set_page(
            pages,
            "vis",
            '<article id="h0-text" style="height:0">Camera $100</article>'
            '<table><tr id="tr-cv" style="content-visibility:hidden"><td>RowCV</td></tr></table>'
            '<a id="a-cv" href="/fmt" style="content-visibility:hidden">LinkCV</a>'
            '<div id="cnt-cv" role="status" style="display:contents;content-visibility:hidden">PaidCV</div>'
            '<div id="vis-rec" role="status" style="visibility:hidden"><span style="visibility:visible">Recovered</span></div>'
            '<div id="dn" role="status" style="display:none">HiddenDN</div>'
            '<div id="blk-cv" role="status" style="content-visibility:hidden">HiddenBlk</div>'
            '<div id="blk-wrap" style="content-visibility:hidden"><div id="cnt-in-blk" role="status" style="display:contents">HiddenWrap</div></div>'
            '<div id="h0-empty" role="status" style="height:0">   </div>'
            '<div id="cnt-empty" role="status" style="display:contents"><span></span><span hidden>Old</span></div>',
        )
        # #12 CSS escapes
        esc_path = _set_page(
            pages,
            "esc",
            '<article><span id="O\'Neil" data-price="15">P1</span>'
            '<span id="end(" data-price="25">P2</span>'
            '<span id="end[" data-price="35">P3</span>'
            '<span id="end:" data-price="45">P4</span>'
            '<span id="end " data-price="65">P6</span></article>'
            '<div class="item" data-k="a::b" data-price="55">P5</div>',
        )
        # #2 dialog + formNoValidate regression
        dlg_path = _set_page(
            pages,
            "dlg",
            '<dialog open id="d1"><form id="f1" method="dialog"><input required><button id="q1" value="yes">Save</button></form></dialog>'
            '<dialog open id="d2"><form id="f2" method="dialog"><button id="q2" value="ok">Close</button></form></dialog>'
            "<script>q1.onmouseenter=()=>{q1.formNoValidate=true};</script>",
        )
        # #8 submit input default value vs explicit empty string
        sub_path = _set_page(
            pages,
            "sub",
            '<form method="post" action="/post-sub">'
            '<input id="s-bad" type="submit" name="choice">'
            "</form>"
            '<form method="post" action="/post-ok">'
            '<input id="s-ok" type="submit" name="choice" value="go">'
            "</form>"
            '<script>document.getElementById("s-bad").onmouseenter=function(){this.value=""};</script>',
        )
        # #9 range reverse label hit vs checkbox label positive
        lbl_path = _set_page(
            pages,
            "lbl",
            '<input id="rng" type="range" min="0" max="100" value="20" style="position:absolute;left:40px;top:40px;width:200px;height:40px;margin:0">'
            '<label id="rlbl" for="rng" style="position:absolute;left:40px;top:40px;width:200px;height:40px;display:none">R</label>'
            '<label id="clbl" style="position:absolute;left:40px;top:120px;width:200px;height:40px">'
            '<input id="chk" type="checkbox" style="position:absolute;left:85px;top:5px;width:30px;height:30px;margin:0">C</label>'
            '<script>rng.onmouseenter=()=>{rlbl.style.display="block"};</script>',
        )
        # #7 busy main thread waitFor
        busy_path = _set_page(
            pages,
            "busy",
            "<button id=\"go-busy\" onclick=\"setTimeout(()=>{const end=performance.now()+350;while(performance.now()<end){}const d=document.createElement('div');d.id='done';d.textContent='done';document.body.appendChild(d)},10)\">Go</button>"
            "<button id=\"go-slow-ok\" onclick=\"setTimeout(()=>{const end=performance.now()+100;while(performance.now()<end){}const d=document.createElement('div');d.id='done-ok';d.textContent='ok';document.body.appendChild(d)},10)\">Go2</button>",
        )
        # #14 & #15 popup focus and fragment preservation
        pop_path = _set_page(
            pages,
            "pop",
            f'<a id="go-frag" href="/next?section=order#receipt">Next</a>'
            f"<button id=\"open-pop\" onclick=\"window.open('{origin}/popup#frag', 'p1')\">Pop</button>",
        )
        _set_page(pages, "next", '<div id="at-next">next</div>')
        _set_page(pages, "popup", '<div id="at-pop">popup</div>')

        cfg = _cfg(tmp_path, origin=origin)
        reg = BrowserRegistry(config=cfg)
        owner = resolve_owner("s-r5", "turn", "i1", cfg, binding_id="b-r5")
        try:
            # --- #3 ---
            t = await reg.run(owner, lambda d: d.open_tab(f"{origin}{fmt_path}"), lazy_start=True)
            for sel in ("#dt", "#rg", "#cl", "#nm"):
                r = await reg.run(
                    owner,
                    lambda d, s=sel: run_write_script(
                        d,
                        owner,
                        cfg,
                        tab_id=t.tab_id,
                        code=f'const n=await tab.one("{s}"); return await n.fill("hello");',
                    ),
                )
                assert r.status != "ok" and "invalid_input" in r.stop_reason
                assert all(a.dispatch == "not_sent" for a in r.actions)
            # Values unchanged & zero events.
            vals = await reg.run(
                owner,
                lambda d: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t.tab_id,
                    code=(
                        'return [await (await tab.one("#dt")).value(), await (await tab.one("#rg")).value(), '
                        'await (await tab.one("#cl")).value(), await (await tab.one("#nm")).value()];'
                    ),
                ),
            )
            assert vals.script_result == ["2026-01-02", "20", "#ff00aa", "7"]
            # Positive formatted fills succeed.
            ok_fmt = await reg.run(
                owner,
                lambda d: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t.tab_id,
                    code=(
                        "return ["
                        '(await (await tab.one("#dt")).fill("2026-05-01")).readback,'
                        '(await (await tab.one("#rg")).fill("4")).readback,'
                        '(await (await tab.one("#cl")).fill("#112233")).readback,'
                        '(await (await tab.one("#nm")).fill("42")).readback];'
                    ),
                ),
            )
            assert ok_fmt.status == "ok" and ok_fmt.script_result == ["matched", "matched", "matched", "matched"]
            # Perturbation: onfocus changes max="3" before fill("4") -> rejected pre-mutation.
            pert = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t.tab_id, code='return await (await tab.one("#rgm")).fill("4");'
                ),
            )
            assert pert.status != "ok" and all(a.dispatch == "not_sent" for a in pert.actions)

            # --- #13 ---
            t_vis = await reg.run(owner, lambda d: d.open_tab(f"{origin}{vis_path}"))
            snap = await reg.run(
                owner,
                lambda d: run_query_script(d, owner, cfg, tab_id=t_vis.tab_id, code="return await tab.snapshot();"),
            )
            ids = {it["id"] for it in snap.script_result["items"]}
            assert {"h0-text", "tr-cv", "a-cv", "cnt-cv", "vis-rec"} <= ids
            assert not ({"dn", "blk-cv", "cnt-in-blk", "h0-empty", "cnt-empty"} & ids)

            # --- #12 ---
            t_esc = await reg.run(owner, lambda d: d.open_tab(f"{origin}{esc_path}"))
            q_esc = await reg.run(
                owner,
                lambda d: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t_esc.tab_id,
                    code=r"""return await tab.queryFields("article", {
                      v1: "#O\\'Neil::@data-price",
                      v2: "#end\\(::@data-price",
                      v3: "#end\\[::@data-price",
                      v4: "#end\\:::@data-price",
                      v5: "#end\\3a ::@data-price",
                      v6: "#end\\ ::@data-price"
                    });""",
                ),
            )
            assert q_esc.status == "ok"
            assert q_esc.script_result["rows"] == [
                {"v1": "15", "v2": "25", "v3": "35", "v4": "45", "v5": "45", "v6": "65"}
            ]
            q_attr = await reg.run(
                owner,
                lambda d: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t_esc.tab_id,
                    code='return await tab.queryFields("body", {v: "[data-k=\\"a::b\\"]::@data-price"});',
                ),
            )
            assert q_attr.script_result["rows"] == [{"v": "55"}]

            # --- #2 ---
            t_dlg = await reg.run(owner, lambda d: d.open_tab(f"{origin}{dlg_path}"))
            r_d1 = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_dlg.tab_id, code='return await (await tab.one("#q1")).click();'
                ),
            )
            assert r_d1.status != "ok" and all(a.dispatch == "not_sent" for a in r_d1.actions)
            r_d2 = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_dlg.tab_id, code='return await (await tab.one("#q2")).click();'
                ),
            )
            assert r_d2.status == "ok" and r_d2.script_result["clicked"] is True

            # --- #8 ---
            t_sub = await reg.run(owner, lambda d: d.open_tab(f"{origin}{sub_path}"))
            r_sb = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_sub.tab_id, code='return await (await tab.one("#s-bad")).click();'
                ),
            )
            assert r_sb.status != "ok" and all(a.dispatch == "not_sent" for a in r_sb.actions)
            assert not posts
            r_so = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_sub.tab_id, code='return await (await tab.one("#s-ok")).click();'
                ),
            )
            assert r_so.status == "ok"
            for _ in range(20):
                if posts:
                    break
                await asyncio.sleep(0.05)
            assert posts == [("/post-ok", "choice=go")]

            # --- #9 ---
            t_lbl = await reg.run(owner, lambda d: d.open_tab(f"{origin}{lbl_path}"))
            r_rng = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_lbl.tab_id, code='return await (await tab.one("#rng")).click();'
                ),
            )
            assert r_rng.status != "ok" and all(a.dispatch == "not_sent" for a in r_rng.actions)
            r_chk = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_lbl.tab_id, code='return await (await tab.one("#clbl")).click();'
                ),
            )
            assert r_chk.status == "ok"
            chk_val = await reg.run(
                owner,
                lambda d: run_query_script(
                    d, owner, cfg, tab_id=t_lbl.tab_id, code='return await (await tab.one("#chk")).checked();'
                ),
            )
            assert chk_val.script_result is True

            # --- #7 ---
            t_busy = await reg.run(owner, lambda d: d.open_tab(f"{origin}{busy_path}"))
            r_late = await reg.run(
                owner,
                lambda d: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t_busy.tab_id,
                    code='await (await tab.one("#go-busy")).click(); return await tab.waitFor("#done", {timeoutMs: 120});',
                ),
            )
            assert r_late.status == "ok" and r_late.script_result == {"ready": False}
            # Slow-within-budget positive control.
            r_ok_slow = await reg.run(
                owner,
                lambda d: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t_busy.tab_id,
                    code='await (await tab.one("#go-slow-ok")).click(); return await tab.waitFor("#done-ok", {timeoutMs: 1200});',
                ),
            )
            assert r_ok_slow.status == "ok" and r_ok_slow.script_result == {"ready": True}

            # --- #14 & #15 ---
            t_pop = await reg.run(owner, lambda d: d.open_tab(f"{origin}{pop_path}"))
            await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_pop.tab_id, code='await (await tab.one("#open-pop")).click();'
                ),
            )
            await asyncio.sleep(0.35)
            tabs_after_pop = await reg.run(owner, lambda d: d.list_tabs())
            old_tab = next(x for x in tabs_after_pop if x.tab_id == t_pop.tab_id)
            pop_tab = next(x for x in tabs_after_pop if "/popup" in x.url)
            assert old_tab.active is False
            assert pop_tab.url.endswith("/popup#frag")
            # Explicit reactivation restores active=True on old tab.
            await reg.run(owner, lambda d: d.open_tab(f"{origin}{pop_path}", tab_id=t_pop.tab_id))
            await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_pop.tab_id, code='await (await tab.one("#go-frag")).click();'
                ),
            )
            await asyncio.sleep(0.25)
            url_frag = await reg.run(
                owner, lambda d: run_query_script(d, owner, cfg, tab_id=t_pop.tab_id, code="return await tab.url();")
            )
            assert url_frag.script_result.endswith("/next?section=order#receipt")
            tabs_frag = await reg.run(owner, lambda d: d.list_tabs())
            assert next(x for x in tabs_frag if x.tab_id == t_pop.tab_id).url.endswith("/next?section=order#receipt")
        finally:
            await reg.close(owner.key, timeout_s=5.0)
    finally:
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Family 2/4/5 unit parity (#12 Python, #10 runner, #11 grader, #16 g5, #15 helper)
# ---------------------------------------------------------------------------


def test_f2_python_split_top_level_field_css_escapes() -> None:
    assert _split_top_level_field(r"#O\'Neil::@data-price") == (r"#O\'Neil", "@data-price")
    assert _split_top_level_field(r"#end\(::@data-price") == (r"#end\(", "@data-price")
    assert _split_top_level_field(r"#end\[::@data-price") == (r"#end\[", "@data-price")
    assert _split_top_level_field(r"#end\:::@data-price") == (r"#end\:", "@data-price")
    assert _split_top_level_field(r"#end\3a ::@data-price") == (r"#end\3a", "@data-price")
    assert _split_top_level_field(r"#end\ ::@data-price") == (r"#end\ ", "@data-price")
    assert _split_top_level_field(r'[data-k="a\"b::c"]::@data-price') == (r'[data-k="a\"b::c"]', "@data-price")
    assert _split_top_level_field("#trailing\\") == ("#trailing\\", "")
    assert _split_top_level_field(r"#escaped\:") == (r"#escaped\:", "")


@pytest.mark.asyncio
async def test_f4_broker_wait_for_rejects_late_ready_past_run_deadline() -> None:
    class _LateReadyDriver:
        async def tab_info(self, tab_id: str) -> TabSummary:
            return TabSummary(tab_id, "http://127.0.0.1/", "T", True, 1)

        async def wait_for(self, *_a: Any, **_kw: Any) -> bool:
            await asyncio.sleep(0.12)
            return True

    broker = RunBroker(
        driver=_LateReadyDriver(),  # type: ignore[arg-type]
        owner_key=("s", "default"),
        run_id="r-dl",
        tab_id="t1",
        doc_epoch=1,
        readonly=True,
        max_calls=128,
        max_writes=16,
        initial_origin="http://127.0.0.1",
        initial_tab_ids=frozenset({"t1"}),
        config=BrowserConfig(),
        run_deadline=time.monotonic() + 0.05,
    )
    with pytest.raises(BrowserError) as exc_info:
        await broker.handle_call_frame(
            {
                "v": 1,
                "op": "call",
                "run": "r-dl",
                "seq": 1,
                "method": "tab.waitFor",
                "handle": None,
                "args": {"css": "#x", "timeoutMs": 500},
            }
        )
    assert exc_info.value.code == "timeout"


@pytest.mark.asyncio
async def test_f4_poll_wait_for_rejects_ready_after_deadline() -> None:
    t = TabRecord("t1", "tid", "sid", doc_epoch=1)
    now = 0.0

    def _mono() -> float:
        return now

    async def _slow_eval(*_a: Any, **_kw: Any) -> dict[str, Any]:
        nonlocal now
        now = 0.25
        return {"ok": True, "value": {"ready": True}}

    orig = sys.modules["icode_browser_use.driver.tabs"].call_isolated_dom
    sys.modules["icode_browser_use.driver.tabs"].call_isolated_dom = _slow_eval  # type: ignore[attr-defined]
    try:
        ready = await poll_wait_for(
            None,  # type: ignore[arg-type]
            lambda _tid: t,
            "t1",
            runtime_source="",
            runtime_sha256="",
            css="#x",
            state="visible",
            timeout_s=0.1,
            expected_doc_epoch=1,
            monotonic=_mono,
        )
    finally:
        sys.modules["icode_browser_use.driver.tabs"].call_isolated_dom = orig  # type: ignore[attr-defined]
    assert ready is False


@pytest.mark.asyncio
async def test_f4_readonly_runner_preserves_screenshots_on_broken_pipe(monkeypatch: pytest.MonkeyPatch) -> None:
    from icode_browser_use import runner as runner_mod
    from icode_browser_use.sandbox_win32 import SandboxError

    class _FakeProc:
        def __init__(self) -> None:
            self._frames = [
                {"v": 1, "op": "hello", "engine": "boa", "version": "0.22.0"},
                {
                    "v": 1,
                    "op": "call",
                    "run": "r-shot",
                    "seq": 1,
                    "method": "tab.screenshot",
                    "handle": None,
                    "args": {},
                },
                {"v": 1, "op": "call", "run": "r-shot", "seq": 2, "method": "tab.title", "handle": None, "args": {}},
            ]
            self._idx = 0

        def write_stdin(self, data: bytes) -> None:
            if b'"seq":2' in data or b'"seq": 2' in data:
                raise SandboxError("broken pipe")

        def poll_read_pipe(self, *, stderr: bool = False, max_bytes: int = 65536) -> tuple[bytes, bool]:
            del stderr, max_bytes
            if self._idx >= len(self._frames):
                return b"", True
            frame = self._frames[self._idx]
            self._idx += 1
            return (json.dumps(frame) + "\n").encode("utf-8"), False

        async def akill_and_cleanup(self, **_kw: Any) -> bool:
            return True

        def kill_and_cleanup(self, **_kw: Any) -> bool:
            return True

    class _ShotDriver:
        def __init__(self) -> None:
            self.is_tainted = False

        async def tab_info(self, tab_id: str) -> TabSummary:
            return TabSummary(tab_id, "http://127.0.0.1/", "T", True, 1)

        async def list_tabs(self) -> list[TabSummary]:
            return [TabSummary("t1", "http://127.0.0.1/", "T", True, 1)]

        async def screenshot(self, _tab_id: str) -> ScreenshotOutcome:
            return ScreenshotOutcome(path="shot-1.png", data=b"", width=10, height=10)

        async def read_tab_title(self, _tab_id: str) -> str:
            return "T"

        async def release_input_if_pressed(self) -> bool:
            return True

    cfg = BrowserConfig(helper_path="fake.exe")
    owner = resolve_owner("s-shot", "turn", "i1", cfg)
    monkeypatch.setattr(runner_mod, "validate_helper_binary", lambda *_a, **_kw: Path("fake.exe"))
    monkeypatch.setattr(runner_mod, "spawn_sandboxed", lambda *_a, **_kw: _FakeProc())
    receipt = await run_query_script(_ShotDriver(), owner, cfg, tab_id="t1", code="return 1;", run_id="r-shot")  # type: ignore[arg-type]
    assert receipt.status == "interrupted"
    assert receipt.partial is True
    assert [s.path for s in receipt.screenshots] == ["shot-1.png"]


def test_f4_compose_frame_url_no_duplicate_hash() -> None:
    assert compose_frame_url({"url": "http://x/a", "urlFragment": "#b"}) == "http://x/a#b"
    assert compose_frame_url({"url": "http://x/a#old", "urlFragment": "#b"}) == "http://x/a#old"
    assert compose_frame_url({"url": "http://x/a", "urlFragment": ""}) == "http://x/a"


def test_f5_grader_lowercase_expected_tasks_matches_uppercase() -> None:
    from test_two_mechanisms_eval_gates import _build_full_72_batch

    base_prov, rows = _build_full_72_batch()
    _ok_u, reason_u, stats_u = grader.recompute_release_batch_from_facts(rows, provenance=base_prov)
    lower_tasks = tuple(f"m{i:02d}" for i in range(1, 13))
    _ok_l, reason_l, stats_l = grader.recompute_release_batch_from_facts(
        rows, provenance=base_prov, expected_groups=("a", "c"), expected_tasks=lower_tasks
    )
    assert _ok_u == _ok_l
    assert stats_u["summary"] == stats_l["summary"]
    assert reason_u == reason_l
    assert stats_l["summary"]["A"]["dev_total"] == 30
    assert stats_l["summary"]["C"]["dev_total"] == 30


def test_f5_g5_benchmark_rejects_empty_chrome_version_before_run() -> None:
    with pytest.raises(RuntimeError, match="browser version"):
        g5_benchmark._validate_provenance_for_run({"chrome_version": ""})
    with pytest.raises(RuntimeError, match="browser version"):
        g5_benchmark._validate_provenance_for_run({"chrome_version": "   "})
    g5_benchmark._validate_provenance_for_run({"chrome_version": "159.0.0.0"})
    assert g5_benchmark._detect_chrome_version(Path(__file__).with_name("missing-chrome-bin.exe")) == ""
    detected = g5_benchmark._detect_chrome_version()
    if sys.platform == "win32":
        assert detected != ""


# ---------------------------------------------------------------------------
# Round-6 closures (C1–C5): native value probe, waitFor timeoutMs, minimal receipt screenshots,
# tabs helpers, grader normalization dedup
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r6_c1_native_value_probe_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages, _posts = _start_server()
    try:
        page_path = _set_page(
            pages,
            "c1",
            '<input id="tx" type="text" value="init">'
            '<input id="em" type="email" value="old@example.com">'
            '<input id="ur" type="url" value="https://old.example.com/">'
            '<input id="cl" type="color" value="#112233">'
            '<textarea id="ta">line0</textarea>'
            '<script>for(const id of ["tx","em","ur","cl","ta"]){'
            "const el=document.getElementById(id);"
            'el.addEventListener("input",()=>{document.body.dataset.ev=(document.body.dataset.ev||"")+id+":input,";});'
            'el.addEventListener("change",()=>{document.body.dataset.ev=(document.body.dataset.ev||"")+id+":change,";});}</script>',
        )
        cfg = _cfg(tmp_path, origin=origin)
        reg = BrowserRegistry(config=cfg)
        owner = resolve_owner("s-r6-c1", "turn", "i1", cfg, binding_id="b-c1")
        try:
            t = await reg.run(owner, lambda d: d.open_tab(f"{origin}{page_path}"), lazy_start=True)
            for sel, bad_val in (
                ("#tx", "a\\nb"),
                ("#em", " a@b.com "),
                ("#ur", " https://example.com "),
                ("#cl", "#FF00AA"),
                ("#ta", "a\\r\\nb"),
            ):
                r = await reg.run(
                    owner,
                    lambda d, s=sel, v=bad_val: run_write_script(
                        d, owner, cfg, tab_id=t.tab_id, code=f'return await (await tab.one("{s}")).fill("{v}");'
                    ),
                )
                assert r.status != "ok" and "invalid_input" in r.stop_reason, (sel, r)
                assert all(a.dispatch == "not_sent" for a in r.actions), (sel, r.actions)
            state_before = await reg.run(
                owner,
                lambda d: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t.tab_id,
                    code=(
                        'return {ev: await (await tab.one("body")).attr("data-ev"), '
                        'vals:[await (await tab.one("#tx")).value(), await (await tab.one("#em")).value(), '
                        'await (await tab.one("#ur")).value(), await (await tab.one("#cl")).value(), '
                        'await (await tab.one("#ta")).value()]};'
                    ),
                ),
            )
            assert state_before.script_result["ev"] is None
            assert state_before.script_result["vals"] == [
                "init",
                "old@example.com",
                "https://old.example.com/",
                "#112233",
                "line0",
            ]
            # Positive verbatim fills succeed and emit events.
            ok_r = await reg.run(
                owner,
                lambda d: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t.tab_id,
                    code=(
                        "return ["
                        '(await (await tab.one("#tx")).fill(" a ")).readback,'
                        '(await (await tab.one("#em")).fill("a@b.com")).readback,'
                        '(await (await tab.one("#ta")).fill("a\\nb")).readback];'
                    ),
                ),
            )
            assert ok_r.status == "ok" and ok_r.script_result == ["matched", "matched", "matched"]
        finally:
            await reg.close(owner.key, timeout_s=5.0)
    finally:
        _stop_server(srv, thread)


@pytest.mark.asyncio
async def test_r6_c2_broker_wait_for_timeout_ms_validation_and_zero() -> None:
    seen_timeouts: list[float] = []

    class _ReadyDriver:
        async def tab_info(self, tab_id: str) -> TabSummary:
            return TabSummary(tab_id, "http://127.0.0.1/", "T", True, 1)

        async def wait_for(self, *_a: Any, timeout_s: float = 5.0, **_kw: Any) -> bool:
            seen_timeouts.append(timeout_s)
            return True

    def _broker() -> RunBroker:
        return RunBroker(
            driver=_ReadyDriver(),  # type: ignore[arg-type]
            owner_key=("s", "default"),
            run_id="r-tmo",
            tab_id="t1",
            doc_epoch=1,
            readonly=True,
            max_calls=128,
            max_writes=16,
            initial_origin="http://127.0.0.1",
            initial_tab_ids=frozenset({"t1"}),
            config=BrowserConfig(),
            run_deadline=time.monotonic() + 2.0,
        )

    for bad in (-1, float("nan"), float("inf")):
        with pytest.raises(BrowserError) as exc_info:
            await _broker().handle_call_frame(
                {
                    "v": 1,
                    "op": "call",
                    "run": "r-tmo",
                    "seq": 1,
                    "method": "tab.waitFor",
                    "handle": None,
                    "args": {"css": "#x", "timeoutMs": bad},
                }
            )
        assert exc_info.value.code == "invalid_input"

    res = await _broker().handle_call_frame(
        {
            "v": 1,
            "op": "call",
            "run": "r-tmo",
            "seq": 1,
            "method": "tab.waitFor",
            "handle": None,
            "args": {"css": "#x", "timeoutMs": 0},
        }
    )
    assert res == {"ready": True}
    assert len(seen_timeouts) == 1 and 0.0 < seen_timeouts[0] <= 0.05


def test_r6_c3_render_receipt_minimal_preserves_screenshots() -> None:
    from icode_browser_use.egress import render_receipt
    from icode_browser_use.protocol import ActionRecord, RunReceipt

    receipt = RunReceipt(
        run="r-min",
        tab="t1",
        status="interrupted",
        stop_reason="e" * 500,
        actions=(ActionRecord(seq=1, op="node.click", dispatch="acknowledged"),),
        script_result="x" * 2000,
        partial=True,
        calls_used=2,
        next="Inspect state and retry carefully after reviewing every single action.",
        screenshots=(ScreenshotOutcome(path="shot.png", data=b"", width=1, height=1),),
    )
    rendered = render_receipt(receipt, max_chars=220)
    parsed = json.loads(rendered)
    assert parsed["next"] == "Inspect actions before retrying."
    assert parsed["screenshots"] == ["shot.png"]
    assert parsed["actions"] == [{"seq": 1, "op": "node.click", "dispatch": "acknowledged"}]


@pytest.mark.asyncio
async def test_r6_c4_compose_frame_url_and_dialog_focus_probe_skip() -> None:
    from icode_browser_use.driver.tabs import sync_active_tab_focus

    assert compose_frame_url({"url": "http://a.test/p", "urlFragment": "sec"}) == "http://a.test/p#sec"

    calls: list[str] = []

    class _DlgClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any], **_kw: Any) -> dict[str, Any]:
            calls.append(f"{method}:{params.get('contextId')}")
            return {"result": {"value": {"ok": True, "value": {"visible": True, "focused": False}}}}

    t_dlg = TabRecord("t-dlg", "tid1", "sid1", isolated_context_id=10, runtime_sha256="sha")
    t_dlg.pending_dialog = {"type": "alert", "message": "hi"}
    t_ok = TabRecord("t-ok", "tid2", "sid2", isolated_context_id=20, runtime_sha256="sha")
    active = await sync_active_tab_focus(
        _DlgClient(),  # type: ignore[arg-type]
        {"t-dlg": t_dlg, "t-ok": t_ok},
        "t-dlg",
        runtime_source="",
        runtime_sha256="sha",
        force_verify=True,
    )
    assert active == ""
    assert all("10" not in c for c in calls)
    assert any("20" in c for c in calls)


def test_r6_c5_grader_normalizes_allowed_tools_and_dedups_groups() -> None:
    from test_two_mechanisms_eval_gates import _build_full_72_batch

    base_prov, rows = _build_full_72_batch()
    ok_u, reason_u, stats_u = grader.recompute_release_batch_from_facts(rows, provenance=base_prov)
    lower_allowed = {k.lower(): v for k, v in grader.DEFAULT_ALLOWED_TOOLS_BY_GROUP.items()}
    ok_l, reason_l, stats_l = grader.recompute_release_batch_from_facts(
        rows,
        provenance=base_prov,
        allowed_tools_by_group=lower_allowed,
        expected_groups=("a", "A", "c"),
    )
    assert ok_l == ok_u
    assert reason_l == reason_u
    assert stats_l["summary"] == stats_u["summary"]


# ---------------------------------------------------------------------------
# Round-7 closures (R7-1..R7-4): dialog/inert attrs, dead idle_timeout removal,
# canonical allowed_origins, screenshot max bytes cap
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r7_dialog_snapshot_and_modal_inert_attrs_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages, _posts = _start_server()
    try:
        page_path = _set_page(
            pages,
            "r7",
            '<dialog id="d-open" open aria-modal="true"><p>Modal</p></dialog>'
            '<dialog id="d-closed"><p>Hidden</p></dialog>'
            '<fieldset id="fs-inert" inert><input id="req-inp" required></fieldset>'
            '<div id="x" custom-secret="nope" data-ok="yes"></div>',
        )
        cfg = _cfg(tmp_path, origin=origin)
        reg = BrowserRegistry(config=cfg)
        owner = resolve_owner("s-r7", "turn", "i1", cfg, binding_id="b-r7")
        try:
            t = await reg.run(owner, lambda d: d.open_tab(f"{origin}{page_path}"), lazy_start=True)
            snap = await reg.run(
                owner,
                lambda d: run_query_script(d, owner, cfg, tab_id=t.tab_id, code="return await tab.snapshot();"),
            )
            by_id = {it["id"]: it for it in snap.script_result["items"] if it["id"]}
            assert "d-open" in by_id and by_id["d-open"]["tag"] == "dialog"
            assert "d-closed" not in by_id

            attrs = await reg.run(
                owner,
                lambda d: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t.tab_id,
                    code=(
                        "return {"
                        'open: await (await tab.one("#d-open")).attr("open"),'
                        'modal: await (await tab.one("#d-open")).attr("aria-modal"),'
                        'inert: await (await tab.one("#fs-inert")).attr("inert"),'
                        'req: await (await tab.one("#req-inp")).attr("required"),'
                        'dataOk: await (await tab.one("#x")).attr("data-ok")'
                        "};"
                    ),
                ),
            )
            assert attrs.status == "ok" and attrs.script_result == {
                "open": "",
                "modal": "true",
                "inert": "",
                "req": "",
                "dataOk": "yes",
            }
            denied = await reg.run(
                owner,
                lambda d: run_query_script(
                    d, owner, cfg, tab_id=t.tab_id, code='return await (await tab.one("#x")).attr("custom-secret");'
                ),
            )
            assert denied.status != "ok" and "policy_denied" in denied.stop_reason
        finally:
            await reg.close(owner.key, timeout_s=5.0)
    finally:
        _stop_server(srv, thread)


def test_r7_no_dead_idle_timeout_and_canonical_allowed_origins() -> None:
    from icode_browser_use.policy import validate_url

    assert not hasattr(BrowserConfig(), "idle_timeout")
    assert validate_url("http://127.0.0.1:80/a", BrowserConfig(allowed_origins=frozenset({"http://127.0.0.1/"}))) == (
        "http://127.0.0.1:80/a"
    )
    assert validate_url(
        "http://127.0.0.1:8080/a", BrowserConfig(allowed_origins=frozenset({"HTTP://127.0.0.1:8080/"}))
    ) == ("http://127.0.0.1:8080/a")
    with pytest.raises(BrowserError) as exc_port:
        validate_url("http://127.0.0.1:8081/a", BrowserConfig(allowed_origins=frozenset({"HTTP://127.0.0.1:8080/"})))
    assert exc_port.value.code == "policy_denied"
    with pytest.raises(BrowserError) as exc_wild:
        validate_url("http://127.0.0.1:8080/a", BrowserConfig(allowed_origins=frozenset({"*"})))
    assert exc_wild.value.code == "policy_denied"


@pytest.mark.asyncio
async def test_r7_screenshot_max_bytes_enforced(tmp_path: Path) -> None:
    import base64

    from icode_browser_use.policy import DEFAULT_SCREENSHOT_MAX_BYTES

    big_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * (DEFAULT_SCREENSHOT_MAX_BYTES + 1)).decode("ascii")

    class _HugeShotClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any], **_kw: Any) -> dict[str, Any]:
            assert method == "Page.captureScreenshot"
            del params
            return {"data": big_b64}

    cfg = BrowserConfig(screenshot_dir=str(tmp_path))
    owner = resolve_owner("s-r7-shot", "turn", "i1", cfg)
    drv = ChromeDriver(owner, cfg)
    drv._launch = type("_L", (), {"child": type("_C", (), {"alive": True})()})()  # type: ignore[assignment]
    drv._client = _HugeShotClient()  # type: ignore[assignment]
    drv._tabs["t1"] = TabRecord("t1", "tid1", "sid1")
    with pytest.raises(BrowserError) as exc_info:
        await drv.screenshot("t1")
    assert exc_info.value.code == "frame_too_large"
    assert list(tmp_path.rglob("*")) == []


@pytest.mark.asyncio
async def test_r8_press_dialog_opened_reflects_pending_dialog() -> None:
    from icode_browser_use.driver.dispatch import InputDispatcher

    tab = TabRecord("t1", "tid1", "sid1", doc_epoch=1, isolated_context_id=1, runtime_sha256="sha")

    class _KeyupDlgClient:
        closed = False

        async def send(
            self,
            method: str,
            params: dict[str, Any],
            *,
            on_before_wire: Any = None,
            **_kw: Any,
        ) -> dict[str, Any]:
            if on_before_wire is not None:
                on_before_wire()
            if method == "Target.getTargets":
                return {"targetInfos": [{"targetId": "tid1", "type": "page"}]}
            if method == "Page.getFrameTree":
                return {"frameTree": {"frame": {"id": "f1", "parentId": "", "loaderId": "l1"}, "childFrames": []}}
            if method == "Page.createIsolatedWorld":
                return {"executionContextId": 2}
            if method == "Runtime.evaluate":
                expr = str(params.get("expression") or "")
                if "prepareFocus" in expr:
                    return {"result": {"value": {"ok": True, "value": True}}}
                if "verifyKeyAfterDown" in expr:
                    return {"result": {"value": {"ok": True, "value": {"intact": True, "reason": ""}}}}
                return {"result": {"value": {"hasFocus": True, "activeTag": "input", "nFrames": 0}}}
            if method == "Input.dispatchKeyEvent":
                if params.get("type") == "keyUp":
                    tab.pending_dialog = {"type": "alert", "message": "from-keyup"}
                return {}
            raise AssertionError(f"Unexpected CDP method: {method}")

    rec, payload = await InputDispatcher().press(
        _KeyupDlgClient(),  # type: ignore[arg-type]
        tab,
        runtime_source="",
        runtime_sha256="sha",
        run_id="r8",
        doc_epoch=1,
        handle=1,
        key="Escape",
        seq=1,
    )
    assert rec.dispatch == "acknowledged"
    assert payload == {"pressed": "Escape", "dialogOpened": True}


# ---------------------------------------------------------------------------
# Round-9 closures (R9-1, R9-2): sensitive textarea redaction, strict origin
# default-port trailing slash & allowed_origins path-widening prevention
# ---------------------------------------------------------------------------


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r9_sensitive_textarea_redacted_across_snapshot_text_and_query_fields(tmp_path: Path) -> None:
    srv, thread, origin, pages, _posts = _start_server()
    try:
        page_path = _set_page(
            pages,
            "r9-ta",
            '<dialog open id="d"><form>'
            '<textarea id="pw-ta" name="password">SUPERSECRET_TA_999</textarea>'
            '<textarea id="ok-ta" name="notes">SAFE_NOTE</textarea>'
            "<button>OK</button>"
            "</form></dialog>",
        )
        cfg = _cfg(tmp_path, origin=origin)
        reg = BrowserRegistry(config=cfg)
        owner = resolve_owner("s-r9-ta", "turn", "i1", cfg, binding_id="b-r9-ta")
        try:
            t = await reg.run(owner, lambda d: d.open_tab(f"{origin}{page_path}"), lazy_start=True)
            res = await reg.run(
                owner,
                lambda d: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t.tab_id,
                    code=(
                        "return {"
                        "snap: await tab.snapshot(),"
                        'pwText: await (await tab.one("#pw-ta")).text(),'
                        'dlgText: await (await tab.one("#d")).text(),'
                        'okText: await (await tab.one("#ok-ta")).text(),'
                        'qf: await tab.queryFields("form", {t: "#pw-ta::$text"})'
                        "};"
                    ),
                ),
            )
            assert res.status == "ok"
            data = res.script_result
            snap_json = json.dumps(data["snap"])
            assert "SUPERSECRET_TA_999" not in snap_json
            assert "SUPERSECRET_TA_999" not in data["pwText"]
            assert "SUPERSECRET_TA_999" not in data["dlgText"]
            assert "SUPERSECRET_TA_999" not in json.dumps(data["qf"])
            assert data["pwText"] == "[REDACTED]"
            assert data["qf"]["rows"] == [{"t": "[REDACTED]"}]
            assert data["okText"] == "SAFE_NOTE"
            assert "SAFE_NOTE" in snap_json
        finally:
            await reg.close(owner.key, timeout_s=5.0)
    finally:
        _stop_server(srv, thread)


def test_r9_strict_origin_default_port_slash_and_no_allowed_origins_path_widening() -> None:
    from icode_browser_use.policy import parse_strict_origin, validate_url

    assert parse_strict_origin("http://127.0.0.1:80/") == "http://127.0.0.1"
    assert parse_strict_origin("https://Example.COM:443/") == "https://example.com"
    assert validate_url(
        "http://127.0.0.1/a",
        BrowserConfig(allowed_origins=frozenset({"http://127.0.0.1:80/"})),
    ) == ("http://127.0.0.1/a")
    with pytest.raises(BrowserError) as exc_path:
        validate_url(
            "http://127.0.0.1:8080/other",
            BrowserConfig(allowed_origins=frozenset({"http://127.0.0.1:8080/only"})),
        )
    assert exc_path.value.code == "policy_denied"
    for bad in ("http://127.0.0.1:abc", "http://127.0.0.1:/"):
        with pytest.raises(BrowserError) as exc_bad:
            parse_strict_origin(bad)
        assert exc_bad.value.code == "policy_denied"


# ---------------------------------------------------------------------------
# Round-10 closures (R10-1..R10-5): malformed URL/origin fail-closed, dialog
# fast-fail & ghost tab skip, empty tabindex, <summary>, boolean limit,
# and sole remaining tab focus verification
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_r10_policy_malformed_url_and_strict_origin_delimiters() -> None:
    from icode_browser_use.driver.security import handle_fetch_paused
    from icode_browser_use.policy import parse_strict_origin, url_origin, validate_url

    assert url_origin("https://Example.COM:443/x") == "https://example.com"
    assert parse_strict_origin("http://127.0.0.1:80/") == "http://127.0.0.1"
    assert validate_url(
        "http://127.0.0.1:8080/a",
        BrowserConfig(allowed_origins=frozenset({"http://127.0.0.1:8080"})),
    ) == ("http://127.0.0.1:8080/a")

    assert url_origin("http://127.0.0.1:abc/a") == ""
    assert url_origin("http://[bad/a") == ""
    for bad_url in ("http://127.0.0.1:abc/", "http://[bad/", "http://127.0.0.1:/"):
        with pytest.raises(BrowserError) as exc_inv:
            validate_url(bad_url, BrowserConfig())
        assert exc_inv.value.code == "invalid_input"
    with pytest.raises(BrowserError) as exc_cred:
        validate_url("http://@127.0.0.1:8080/a", BrowserConfig(allow_private_origins=True))
    assert exc_cred.value.code == "policy_denied"
    for bad_origin in ("http://@127.0.0.1:8080", "http://127.0.0.1:8080?", "http://127.0.0.1:8080#"):
        with pytest.raises(BrowserError) as exc_orig:
            parse_strict_origin(bad_origin)
        assert exc_orig.value.code == "policy_denied"

    sent: list[tuple[str, dict[str, Any]]] = []

    class _FetchClient:
        async def send(self, method: str, params: dict[str, Any], **_kw: Any) -> dict[str, Any]:
            sent.append((method, params))
            return {}

    tab = TabRecord("t1", "tid1", "sid1", main_frame_id="f1")
    await handle_fetch_paused(
        _FetchClient(),  # type: ignore[arg-type]
        {"requestId": "req-1", "frameId": "f1", "request": {"url": "http://127.0.0.1:abc/"}},
        "sid1",
        tab,
        BrowserConfig(),
    )
    assert tab.nav_error is not None and tab.nav_error[0] == "invalid_input"
    assert sent == [("Fetch.failRequest", {"requestId": "req-1", "errorReason": "BlockedByClient"})]


@pytest.mark.asyncio
async def test_r10_dialog_fast_fail_and_ghost_tab_skip(tmp_path: Path) -> None:
    from icode_browser_use.driver.tabs import read_tab_title_live

    class _NoCallClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any], **_kw: Any) -> dict[str, Any]:
            raise AssertionError(f"Unexpected CDP call while dialog is open: {method} {params}")

    t_dlg = TabRecord("t1", "tid1", "sid1", pending_dialog={"type": "alert", "message": "hi"})
    with pytest.raises(BrowserError) as exc_title:
        await read_tab_title_live(_NoCallClient(), t_dlg, runtime_source="", runtime_sha256="sha")  # type: ignore[arg-type]
    assert exc_title.value.code == "dialog_open"

    cfg = BrowserConfig(screenshot_dir=str(tmp_path))
    owner = resolve_owner("s-r10-dlg", "turn", "i1", cfg)
    drv = ChromeDriver(owner, cfg)
    drv._launch = type("_L", (), {"child": type("_C", (), {"alive": True})()})()  # type: ignore[assignment]
    drv._client = _NoCallClient()  # type: ignore[assignment]
    drv._tabs["t1"] = t_dlg
    with pytest.raises(BrowserError) as exc_shot:
        await drv.screenshot("t1")
    assert exc_shot.value.code == "dialog_open"

    class _GhostTabsDriver:
        async def list_tabs(self) -> list[TabSummary]:
            return [
                TabSummary("t1", "http://127.0.0.1/1", "Cached1", False, 1),
                TabSummary("t2", "http://127.0.0.1/2", "Cached2", True, 1),
                TabSummary("t3", "http://127.0.0.1/3", "Cached3", False, 1),
            ]

        async def read_tab_title(self, tab_id: str) -> str:
            if tab_id == "t1":
                return "Live1"
            if tab_id == "t2":
                raise BrowserError("dialog_open", "dialog open")
            raise BrowserError("not_found", "tab closed mid-call")

    broker = RunBroker(
        driver=_GhostTabsDriver(),  # type: ignore[arg-type]
        owner_key=("s", "default"),
        run_id="r-r10",
        tab_id="t1",
        doc_epoch=1,
        readonly=True,
        max_calls=128,
        max_writes=16,
        initial_origin="http://127.0.0.1",
        initial_tab_ids=frozenset({"t1", "t2", "t3"}),
        config=cfg,
    )
    res = await broker.handle_call_frame(
        {
            "v": 1,
            "op": "call",
            "run": "r-r10",
            "seq": 1,
            "method": "browser.tabs",
            "handle": None,
            "args": {},
        }
    )
    assert res == [
        {"tabId": "t1", "url": "http://127.0.0.1/1", "title": "Live1", "titleSource": "live", "active": False},
        {"tabId": "t2", "url": "http://127.0.0.1/2", "title": "Cached2", "titleSource": "cache", "active": True},
    ]


@WIN32_ONLY
@pytest.mark.asyncio
async def test_r10_real_chrome_empty_tabindex_summary_boolean_limit_and_dialog_fast_fail(
    tmp_path: Path,
) -> None:
    srv, thread, origin, pages, _posts = _start_server()
    try:
        page_path = _set_page(
            pages,
            "r10",
            '<button id="b-ti"><span tabindex="">Empty</span></button>'
            '<button id="b-neg"><span tabindex="-1">Neg</span></button>'
            '<button id="b-zero"><span tabindex="0">Focus</span></button>'
            '<details id="det"><summary id="sum">Toggle</summary><button id="det-btn">Hidden</button></details>',
        )
        dlg_path = _set_page(
            pages,
            "r10-dlg",
            '<button id="pop-dlg" onclick="setTimeout(()=>alert(\'hi\'), 20)">Alert</button>',
        )
        cfg = _cfg(tmp_path, origin=origin)
        reg = BrowserRegistry(config=cfg)
        owner = resolve_owner("s-r10-chrome", "turn", "i1", cfg, binding_id="b-r10")
        try:
            t1 = await reg.run(owner, lambda d: d.open_tab(f"{origin}{page_path}"), lazy_start=True)

            # tabindex positive / perturbation / negative
            r_empty = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t1.tab_id, code='return await (await tab.one("#b-ti")).click();'
                ),
            )
            assert r_empty.status == "ok" and r_empty.script_result["clicked"] is True
            r_neg = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t1.tab_id, code='return await (await tab.one("#b-neg")).click();'
                ),
            )
            assert r_neg.status == "ok" and r_neg.script_result["clicked"] is True
            r_zero = await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t1.tab_id, code='return await (await tab.one("#b-zero")).click();'
                ),
            )
            assert r_zero.status != "ok" and "unavailable" in r_zero.stop_reason
            assert all(a.dispatch == "not_sent" for a in r_zero.actions)

            # <summary> in snapshot, hidden details child excluded, boolean limit not coerced to 0/1
            r_q = await reg.run(
                owner,
                lambda d: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=t1.tab_id,
                    code=(
                        "const snap = await tab.snapshot();"
                        "const qa = await tab.queryAll('button', {limit: false});"
                        "return {"
                        "snapIds: snap.items.map(i => i.id).filter(Boolean),"
                        "len: qa.items.length, total: qa.total, complete: qa.complete"
                        "};"
                    ),
                ),
            )
            assert r_q.status == "ok"
            assert "sum" in r_q.script_result["snapIds"]
            assert "det-btn" not in r_q.script_result["snapIds"]
            assert r_q.script_result["len"] > 1
            assert r_q.script_result["len"] == r_q.script_result["total"]
            assert r_q.script_result["complete"] is True

            # Dialog-blocked tab: browser.tabs() returns quickly with titleSource=="cache", screenshot fails fast.
            t_dlg = await reg.run(owner, lambda d: d.open_tab(f"{origin}{dlg_path}"))
            await reg.run(
                owner,
                lambda d: run_write_script(
                    d, owner, cfg, tab_id=t_dlg.tab_id, code='return await (await tab.one("#pop-dlg")).click();'
                ),
            )
            await asyncio.sleep(0.25)
            t0 = time.monotonic()
            r_tabs = await reg.run(
                owner, lambda d: run_query_script(d, owner, cfg, tab_id=t1.tab_id, code="return await browser.tabs();")
            )
            dt_tabs = time.monotonic() - t0
            assert r_tabs.status == "ok" and dt_tabs < 1.5
            dlg_entry = next(x for x in r_tabs.script_result if x["tabId"] == t_dlg.tab_id)
            assert dlg_entry["titleSource"] == "cache"

            t1_shot = time.monotonic()
            r_shot = await reg.run(
                owner,
                lambda d: run_query_script(d, owner, cfg, tab_id=t_dlg.tab_id, code="return await tab.screenshot();"),
            )
            dt_shot = time.monotonic() - t1_shot
            assert r_shot.status != "ok" and "dialog_open" in r_shot.stop_reason and dt_shot < 1.0
        finally:
            await reg.close(owner.key, timeout_s=5.0)
    finally:
        _stop_server(srv, thread)


# ---------------------------------------------------------------------------
# Round-11 closures (R11-1..R11-3): loopback WS URL guard, partial WriteFile
# loop + zero-progress check, and fail-closed grader URL/JSON parsing
# ---------------------------------------------------------------------------


def test_r11_ws_parse_loopback_only_and_malformed_url_fail_closed() -> None:
    from icode_browser_use.cdp.websocket import _parse_ws_url

    assert _parse_ws_url("ws://127.0.0.1:9222/devtools/browser/1") == ("127.0.0.1", 9222, "/devtools/browser/1")
    assert _parse_ws_url("ws://[::1]:9222/x") == ("::1", 9222, "/x")
    assert _parse_ws_url("ws://localhost:9222/x") == ("localhost", 9222, "/x")
    for bad in (
        "ws://evil.example:9222/x",
        "ws://127.0.0.1:abc/x",
        "ws://[bad/x",
        "wss://127.0.0.1:9222/x",
    ):
        with pytest.raises(BrowserError) as exc_info:
            _parse_ws_url(bad)
        assert exc_info.value.code == "unavailable"


@WIN32_ONLY
def test_r11_sandbox_write_stdin_partial_writes_and_zero_progress(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from icode_browser_use import sandbox_win32 as sbx

    buf = bytearray()
    calls = 0

    class _PartialK32:
        def WriteFile(self, _h: Any, chunk: bytes, length: int, written_ptr: Any, _ov: Any) -> int:
            nonlocal calls
            calls += 1
            n = min(7, length)
            buf.extend(chunk[:n])
            written_ptr._obj.value = n
            return 1

    monkeypatch.setattr(sbx, "k32", lambda: _PartialK32())
    proc = sbx.SandboxProcess(
        pid=1,
        process_handle=0,
        job_handle=0,
        stdin_write=99,
        stdout_read=None,
        stderr_read=None,
        temp_dir=tmp_path,
    )
    payload = b"0123456789abcdefghij"
    proc.write_stdin(payload)
    assert bytes(buf) == payload
    assert calls == 3

    class _ZeroProgressK32:
        def WriteFile(self, _h: Any, _chunk: bytes, _length: int, written_ptr: Any, _ov: Any) -> int:
            written_ptr._obj.value = 0
            return 1

    monkeypatch.setattr(sbx, "k32", lambda: _ZeroProgressK32())
    with pytest.raises(sbx.SandboxError, match="zero progress"):
        proc.write_stdin(b"abc")


def test_r11_grader_malformed_m07_url_and_corrupt_trace_file(tmp_path: Path) -> None:
    st = {
        "events": [],
        "closed": True,
        "sealed": True,
        "incomplete": False,
        "in_flight": 0,
        "origin": "http://127.0.0.1:9999",
    }
    ans = json.dumps({"sku": "DYN-RUN0-07", "spec": "32GB DDR5", "price": 372, "source_url": "http://[bad/m07-dynamic"})
    res = grader.grade_m07(st, ans, seed=1, run_token="RUN0")
    assert res.passed is False
    assert "malformed" in res.reason

    bad_trace = tmp_path / "bad.jsonl"
    bad_trace.write_text("{not-json\n", encoding="utf-8")
    ok, facts, err = grader._recompute_trace_from_raw(
        {"trajectory_path": str(bad_trace), "exchanges": []}, allowed=frozenset()
    )
    assert ok is False and facts is None
    assert "invalid raw trajectory file" in err
