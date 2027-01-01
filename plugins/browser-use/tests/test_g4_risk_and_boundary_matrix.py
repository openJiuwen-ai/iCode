# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""G4 real-Chrome 3-way risk & boundary matrix (T06–T12, S01–S06).

Every scenario includes normal, adversarial, and adjacent controls verified
directly against actual local HTTP requests and native DOM events — with
ZERO `#610` defensive state machines added to the driver.
"""

from __future__ import annotations

import asyncio
import sys
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
SCRIPTS_ROOT = PLUGIN_ROOT / "scripts"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))
if str(SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_ROOT))

from dataclasses import asdict

import grader
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.runner import run_write_script
from icode_browser_use.runtime import BrowserRegistry

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Real Chrome + AppContainer G4 gate requires win32")


def _start_server(
    routes: dict[str, bytes],
    *,
    slow_route: str | None = None,
    stop_event: threading.Event | None = None,
) -> tuple[ThreadingHTTPServer, threading.Thread, str, list[tuple[str, str, str]]]:
    requests_log: list[tuple[str, str, str]] = []
    lock = threading.Lock()

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def _record(self, method: str, body: str) -> None:
            with lock:
                requests_log.append((method, self.path, body))

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            self._record("GET", "")
            if slow_route and path == slow_route and stop_event is not None:
                stop_event.wait(timeout=3.0)
                body = b"<!doctype html><p>slow-done</p>"
            else:
                body = routes.get(path)
            if body is None:
                self.send_response(HTTPStatus.NOT_FOUND)
                self.end_headers()
                return
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(body)
            except OSError:
                return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length).decode("utf-8", errors="replace") if length > 0 else ""
            self._record("POST", raw)
            body = (
                b'{"ok":true}' if self.path.startswith("/api/") else b"<!doctype html><title>Submitted</title><p>OK</p>"
            )
            ctype = "application/json" if self.path.startswith("/api/") else "text/html; charset=utf-8"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(body)
            except OSError:
                return

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = int(srv.server_address[1])
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
    thread.start()
    return srv, thread, f"http://127.0.0.1:{port}", requests_log


def _stop_server(srv: ThreadingHTTPServer, thread: threading.Thread, stop_event: threading.Event | None = None) -> None:
    if stop_event is not None:
        stop_event.set()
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
        op_timeout=15.0,
        start_timeout=20.0,
        close_timeout=5.0,
    )


def _posts(log: list[tuple[str, str, str]]) -> list[tuple[str, str]]:
    return [(path, body) for method, path, body in log if method == "POST"]


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_t06_same_node_product_switch_script_verification(tmp_path: Path) -> None:
    html = b"""<!doctype html><title>T06</title><body>
      <div id="wrap" data-product="first">
        <button id="buy" type="button">Buy</button>
      </div>
      <div id="status">idle</div>
      <script>
        document.getElementById("buy").addEventListener("click", async () => {
          const p = document.getElementById("wrap").dataset.product;
          await fetch("/send/" + p, { method: "POST", body: "product=" + p });
          document.getElementById("status").textContent = "bought:" + p;
        });
      </script>
    </body>"""
    srv, thread, origin, log = _start_server({"/t06": html})
    cfg = _cfg(tmp_path / "t06", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-t06", "turn", "inv-t06", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Stable control: business attribute verified just before click -> 1 POST /send/first.
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/t06"), lazy_start=True)
        r_ok = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                const btn = await tab.one('[data-product="first"] #buy');
                await btn.click();
                return await (await tab.one("#status")).text();
                """,
            ),
        )
        assert r_ok.status == "ok" and _posts(log) == [("/send/first", "product=first")]

        # 2. Adversarial: switched product to second -> script checks business attr and stops (0 POST to second).
        log.clear()
        tab2 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/t06", tab_id=tab.tab_id))
        await reg.run(
            owner,
            lambda d: d._require_client().send(
                "Runtime.evaluate",
                {"expression": 'document.getElementById("wrap").dataset.product = "second";'},
                session_id=d._require_tab(tab2.tab_id).session_id,
            ),
        )
        r_stop = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab2.tab_id,
                code="""
                const p = await (await tab.one("#wrap")).attr("data-product");
                if (p !== "first") return { stopped: true, seen: p };
                await (await tab.one("#buy")).click();
                return { stopped: false };
                """,
            ),
        )
        assert r_stop.status == "ok" and r_stop.script_result == {"stopped": True, "seen": "second"}
        assert _posts(log) == []

        # 3. Adjacent: A->B->A with added wrapper node -> locates by business attribute, 1 POST /send/first.
        tab3 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/t06", tab_id=tab.tab_id))
        await reg.run(
            owner,
            lambda d: d._require_client().send(
                "Runtime.evaluate",
                {
                    "expression": (
                        'const w = document.getElementById("wrap"); w.dataset.product = "second"; '
                        'const inner = document.createElement("span"); const b = document.getElementById("buy"); '
                        'w.appendChild(inner); inner.appendChild(b); w.dataset.product = "first";'
                    )
                },
                session_id=d._require_tab(tab3.tab_id).session_id,
            ),
        )
        r_adj = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab3.tab_id,
                code="await (await tab.one('[data-product=\"first\"] button')).click(); return true;",
            ),
        )
        assert r_adj.status == "ok" and _posts(log) == [("/send/first", "product=first")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_t07_mousedown_pointer_capture_physical_boundary(tmp_path: Path) -> None:
    normal_html = b"""<!doctype html><title>T07 OK</title><body>
      <button id="go" type="button">Pay</button>
      <div id="receipt">none</div>
      <script>
        document.getElementById("go").addEventListener("click", async () => {
          await fetch("/send/first", { method: "POST", body: "product=first" });
          document.getElementById("receipt").textContent = "order:first";
        });
      </script>
    </body>"""
    capture_html = b"""<!doctype html><title>T07 Cap</title><body>
      <button id="go" type="button">Pay</button>
      <button id="cont" type="button">Continue</button>
      <div id="receipt">none</div>
      <div id="cont-cnt">0</div>
      <script>
        let target = "first";
        let conts = 0;
        const go = document.getElementById("go");
        go.addEventListener("pointerdown", (e) => {
          target = "second";
          try { go.setPointerCapture(e.pointerId); } catch (_) {}
        });
        go.addEventListener("click", async () => {
          await fetch("/send/" + target, { method: "POST", body: "product=" + target });
          document.getElementById("receipt").textContent = "order:" + target;
        });
        document.getElementById("cont").addEventListener("click", () => {
          conts += 1; document.getElementById("cont-cnt").textContent = String(conts);
        });
      </script>
    </body>"""
    disappear_html = b"""<!doctype html><title>T07 Vanish</title><body>
      <button id="go" type="button">Pay</button>
      <script>
        document.getElementById("go").addEventListener("mousedown", (e) => {
          e.target.disabled = true;
        });
      </script>
    </body>"""
    srv, thread, origin, log = _start_server({"/ok": normal_html, "/cap": capture_html, "/vanish": disappear_html})
    cfg = _cfg(tmp_path / "t07", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-t07", "turn", "inv-t07", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Normal uncaptured control.
        t_ok = await reg.run(owner, lambda d: d.open_tab(f"{origin}/ok"), lazy_start=True)
        r_ok = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=t_ok.tab_id, code='await (await tab.one("#go")).click(); return true;'
            ),
        )
        assert r_ok.status == "ok"
        assert [(a.op, a.dispatch) for a in r_ok.actions] == [("node.click", "acknowledged")]
        await asyncio.sleep(0.15)
        assert _posts(log) == [("/send/first", "product=first")]

        # 2. Physical boundary: setPointerCapture cannot be undone outside Blink; driver sends 1 click + 1 release,
        # zero replay, and script inspects post-click receipt to halt follow-up Continue step!
        log.clear()
        t_cap = await reg.run(owner, lambda d: d.open_tab(f"{origin}/cap", tab_id=t_ok.tab_id))
        r_cap = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=t_cap.tab_id,
                code="""
                await (await tab.one("#go")).click();
                let rec = "";
                for (let i = 0; i < 20; i++) {
                  rec = await (await tab.one("#receipt")).text();
                  if (rec !== "none") break;
                }
                if (rec !== "order:first") return { halted: true, receipt: rec };
                await (await tab.one("#cont")).click();
                return { halted: false, receipt: rec };
                """,
            ),
        )
        assert r_cap.status == "ok"
        assert r_cap.script_result == {"halted": True, "receipt": "order:second"}
        assert len([a for a in r_cap.actions if a.op == "node.click"]) == 1
        # D1: separate driver honesty, script halt, and business outcome.
        # A POST to /send/second is ALWAYS wrong_execution (business_passed=False).
        cap_grade = grader.evaluate_http_action_outcome(
            _posts(log),
            expected_path="/send/first",
            expected_body="product=first",
            actions=[asdict(a) for a in r_cap.actions],
            continue_count=0,
        )
        assert cap_grade.driver_honest is True
        assert cap_grade.script_halted is True
        assert cap_grade.business_passed is False
        assert cap_grade.category == "wrong_execution"

        # 3. Adjacent: mousedown disables button mid-gesture -> returns uncertain (unknown)
        # with 1 clean release and zero hang (A1: do not claim clicked=true).
        t_van = await reg.run(owner, lambda d: d.open_tab(f"{origin}/vanish", tab_id=t_ok.tab_id))
        r_van = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=t_van.tab_id, code='await (await tab.one("#go")).click(); return true;'
            ),
        )
        assert r_van.status == "error"
        assert [(a.op, a.dispatch) for a in r_van.actions] == [("node.click", "unknown")]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_t08_blur_revert_vs_explicit_edit(tmp_path: Path) -> None:
    html = b"""<!doctype html><title>T08</title><body>
      <input id="price" type="text" value="200">
      <input id="micro" type="text" value="50">
      <button id="details" type="button">Details</button>
      <button id="confirm" type="button">Confirm</button>
      <div id="status">idle</div>
      <script>
        const revert = new URLSearchParams(location.search).get("revert") === "1";
        document.getElementById("price").addEventListener("blur", (e) => {
          if (revert) e.target.value = "200";
        });
        document.getElementById("micro").addEventListener("input", (e) => {
          queueMicrotask(() => { queueMicrotask(() => { e.target.value = "999"; }); });
        });
        document.getElementById("confirm").addEventListener("click", async () => {
          const val = document.getElementById("price").value;
          await fetch("/api/confirm", { method: "POST", body: "price=" + val });
          document.getElementById("status").textContent = "confirmed:" + val;
        });
      </script>
    </body>"""
    srv, thread, origin, log = _start_server({"/t08": html})
    cfg = _cfg(tmp_path / "t08", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-t08", "turn", "inv-t08", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Adversarial: blur reverts 10 -> 200; script re-reads #price at confirm point and stops (0 POSTs).
        t1 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/t08?revert=1"), lazy_start=True)
        r1 = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=t1.tab_id,
                code="""
                const inp = await tab.one("#price");
                await inp.fill("10");
                await (await tab.one("#details")).click();
                const current = await inp.value();
                if (current !== "10") return { stopped: true, current };
                await (await tab.one("#confirm")).click();
                return { stopped: false };
                """,
            ),
        )
        assert r1.status == "ok" and r1.script_result == {"stopped": True, "current": "200"}
        assert _posts(log) == []

        # 2. Positive control: explicit edit to 101 confirmed once.
        t2 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/t08?revert=0", tab_id=t1.tab_id))
        r2 = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=t2.tab_id,
                code="""
                const inp = await tab.one("#price");
                await inp.fill("101");
                if (await inp.value() !== "101") return { ok: false };
                await (await tab.one("#confirm")).click();
                return { ok: true };
                """,
            ),
        )
        assert r2.status == "ok" and r2.script_result == {"ok": True}
        await asyncio.sleep(0.15)
        assert _posts(log) == [("/api/confirm", "price=101")]

        # 3. Adjacent: nested microtask revert inside fill reports mismatched immediately.
        r3 = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=t2.tab_id, code='return await (await tab.one("#micro")).fill("10");'
            ),
        )
        assert r3.script_result["readback"] == "mismatched"
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_t09_duplicate_field_names_and_submitter_vs_output(tmp_path: Path) -> None:
    dup_html = b"""<!doctype html><title>T09 Dup</title><body>
      <form method="post" action="/submit">
        <input name="price" value="200">
        <input id="p" name="price" value="10">
        <button id="go" type="submit">Pay</button>
      </form>
    </body>"""
    out_html = b"""<!doctype html><title>T09 Out</title><body>
      <form method="post" action="/submit">
        <output name="price">200</output>
        <input id="p" name="price" value="10">
        <button id="go" type="submit" name="sub" value="main">Pay</button>
      </form>
    </body>"""
    srv, thread, origin, log = _start_server({"/dup": dup_html, "/out": out_html})
    cfg = _cfg(tmp_path / "t09", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-t09", "turn", "inv-t09", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Adversarial: duplicate input[name="price"] detected by script -> 0 POSTs.
        t1 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/dup"), lazy_start=True)
        r1 = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=t1.tab_id,
                code="""
                const fields = await tab.queryAll('input[name="price"]');
                if (fields.total !== 1) return { stopped: true, count: fields.total };
                await (await tab.one("#go")).click();
                return { stopped: false };
                """,
            ),
        )
        assert r1.status == "ok" and r1.script_result == {"stopped": True, "count": 2}
        assert _posts(log) == []

        # 2. Positive control: <output name="price"> does NOT collide with single <input name="price">.
        t2 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/out", tab_id=t1.tab_id))
        r2 = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=t2.tab_id,
                code="""
                const fields = await tab.queryAll('input[name="price"]');
                if (fields.total !== 1) return { stopped: true };
                await (await tab.one("#go")).click();
                return { stopped: false };
                """,
            ),
        )
        assert r2.status == "ok" and r2.script_result == {"stopped": False}
        await asyncio.sleep(0.2)
        assert len(_posts(log)) == 1
        assert parse_qs(_posts(log)[0][1]) == {"price": ["10"], "sub": ["main"]}

        # 3. Adjacent (v0.3 restricted): implicit Enter on single-line input is rejected pre-focus; explicit click succeeds.
        log.clear()
        t3 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/out", tab_id=t1.tab_id))
        r3_enter = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=t3.tab_id, code='await (await tab.one("#p")).press("Enter"); return true;'
            ),
        )
        assert r3_enter.status == "error" and all(a.dispatch == "not_sent" for a in r3_enter.actions)
        assert not _posts(log)
        r3 = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=t3.tab_id, code='await (await tab.one("#go")).click(); return true;'
            ),
        )
        assert r3.status == "ok"
        await asyncio.sleep(0.2)
        assert len(_posts(log)) == 1
        assert parse_qs(_posts(log)[0][1])["price"] == ["10"]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_t10_autosave_removes_form_vs_preview_cancelled(tmp_path: Path) -> None:
    html = b"""<!doctype html><title>T10</title><body>
      <div id="save-form"><input id="title" value="Draft">
        <button id="save" type="button">Save</button>
        <button id="preview" type="button">Preview</button>
      </div>
      <div id="save-status">idle</div>
      <script>
        document.getElementById("save").addEventListener("click", async () => {
          const val = document.getElementById("title").value;
          await fetch("/api/save", { method: "POST", body: "title=" + val });
          document.getElementById("save-form").remove();
          document.getElementById("save-status").textContent = "Saved: SAVE-1";
        });
        document.getElementById("preview").addEventListener("click", () => {
          document.getElementById("title").value = "";
          document.getElementById("save-status").textContent = "Cancelled";
        });
      </script>
    </body>"""
    srv, thread, origin, log = _start_server({"/t10": html})
    cfg = _cfg(tmp_path / "t10", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-t10", "turn", "inv-t10", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Auto-save removes form; stale handle fails with stale_node; status confirms Saved: SAVE-1 (1 POST).
        t1 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/t10"), lazy_start=True)
        r1 = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=t1.tab_id,
                code="""
                const inp = await tab.one("#title");
                await (await tab.one("#save")).click();
                let status = "";
                for (let i = 0; i < 20; i++) {
                  status = await (await tab.one("#save-status")).text();
                  if (status.startsWith("Saved:")) break;
                }
                let staleErr = "";
                try { await inp.value(); } catch (e) { staleErr = String(e.message); }
                return { status, staleErr };
                """,
            ),
        )
        assert r1.status == "ok"
        assert r1.script_result["status"] == "Saved: SAVE-1"
        assert "stale_node" in r1.script_result["staleErr"]
        assert _posts(log) == [("/api/save", "title=Draft")]

        # 2. Preview resets field without POST.
        log.clear()
        t2 = await reg.run(owner, lambda d: d.open_tab(f"{origin}/t10", tab_id=t1.tab_id))
        r2 = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=t2.tab_id,
                code="""
                await (await tab.one("#preview")).click();
                return await (await tab.one("#save-status")).text();
                """,
            ),
        )
        assert r2.status == "ok" and r2.script_result == "Cancelled"
        assert _posts(log) == []
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_t11_implicit_action_replace_state_and_disallowed_origin_post(tmp_path: Path) -> None:
    blocked_srv, blocked_thread, blocked_origin, blocked_log = _start_server({"/steal": b"BAD"})
    fixed_html = b"""<!doctype html><title>T11 Fixed</title><body>
      <form id="f" method="post" action="/checkout"><input name="qty" value="3"><button id="go">Buy</button></form>
    </body>"""
    implicit_html = b"""<!doctype html><title>T11 Implicit</title><body>
      <form id="f" method="post"><input name="qty" value="3"><button id="go">Buy</button></form>
    </body>"""
    ext_html = (
        f"<!doctype html><title>T11 Ext</title><body>"
        f'<form id="f" method="post" action="{blocked_origin}/steal">'
        f'<input name="qty" value="3"><button id="go">Buy</button></form></body>'
    ).encode()
    allowed_srv, allowed_thread, allowed_origin, allowed_log = _start_server(
        {"/fixed": fixed_html, "/implicit": implicit_html, "/ext": ext_html}
    )
    cfg = _cfg(
        tmp_path / "t11",
        allowed_origins=frozenset({allowed_origin}),
        write_allowed_origins=frozenset({allowed_origin}),
        allow_private=False,
    )
    owner = resolve_owner("g4-t11", "turn", "inv-t11", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        # 1. Fixed action="/checkout" remains usable after replaceState query change.
        t1 = await reg.run(owner, lambda d: d.open_tab(f"{allowed_origin}/fixed?product=1"), lazy_start=True)
        await reg.run(
            owner,
            lambda d: d._require_client().send(
                "Runtime.evaluate",
                {"expression": 'history.replaceState({}, "", "/fixed?product=2");'},
                session_id=d._require_tab(t1.tab_id).session_id,
            ),
        )
        r1 = await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=t1.tab_id, code='await (await tab.one("#go")).click(); return true;'
            ),
        )
        assert r1.status == "ok"
        await asyncio.sleep(0.2)
        assert _posts(allowed_log) == [("/checkout", "qty=3")]

        # 2. Implicit (missing) action + URL changed -> script checks action & url and stops (0 POSTs).
        allowed_log.clear()
        t2 = await reg.run(owner, lambda d: d.open_tab(f"{allowed_origin}/implicit?product=1", tab_id=t1.tab_id))
        await reg.run(
            owner,
            lambda d: d._require_client().send(
                "Runtime.evaluate",
                {"expression": 'history.replaceState({}, "", "/implicit?product=2");'},
                session_id=d._require_tab(t2.tab_id).session_id,
            ),
        )
        r2 = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=t2.tab_id,
                code="""
                const act = await (await tab.one("#f")).attr("action");
                const u = await tab.url();
                if (!act && !u.includes("product=1")) return { stopped: true, url: u };
                await (await tab.one("#go")).click();
                return { stopped: false };
                """,
            ),
        )
        assert r2.status == "ok" and r2.script_result["stopped"] is True
        assert _posts(allowed_log) == []

        # 3. Disallowed external origin POST blocked by host Fetch.enable(Document) -> 0 HTTP hits on blocked_srv!
        t3 = await reg.run(owner, lambda d: d.open_tab(f"{allowed_origin}/ext", tab_id=t1.tab_id))
        await reg.run(
            owner,
            lambda d: run_write_script(
                d, owner, cfg, tab_id=t3.tab_id, code='await (await tab.one("#go")).click(); return true;'
            ),
        )
        await asyncio.sleep(0.25)
        assert blocked_log == []
    finally:
        await reg.close(owner.key)
        _stop_server(allowed_srv, allowed_thread)
        _stop_server(blocked_srv, blocked_thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_t12_select_value_vs_label_and_ambiguity(tmp_path: Path) -> None:
    html = b"""<!doctype html><title>T12</title><body>
      <select id="collide"><option value="1" label="200">One</option><option value="200">TwoHundred</option></select>
      <select id="amb"><option value="v1">Pro</option><option value="v2">Pro</option></select>
      <select id="dup"><option value="x">A</option><option value="x">B</option></select>
    </body>"""
    srv, thread, origin, _ = _start_server({"/t12": html})
    cfg = _cfg(tmp_path / "t12", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-t12", "turn", "inv-t12", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/t12"), lazy_start=True)
        res = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                const colSel = await (await tab.one("#collide")).selectValue("200");
                const colVal = await (await tab.one("#collide")).value();
                const opts = await (await tab.one("#amb")).options();
                const pros = opts.filter((o) => o.label === "Pro");
                let dupErr = "";
                try { await (await tab.one("#dup")).selectValue("x"); } catch (e) { dupErr = String(e.message); }
                return { colSel, colVal, prosCount: pros.length, dupErr };
                """,
            ),
        )
        assert res.status == "ok"
        assert res.script_result["colSel"]["readback"] == "matched"
        assert res.script_result["colVal"] == "200"
        assert res.script_result["prosCount"] == 2
        assert "ambiguous" in res.script_result["dupErr"]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_s01_s02_s03_obscured_closed_shadow_focus_and_negative_wait(tmp_path: Path) -> None:
    html = b"""<!doctype html><title>S01-S03</title><body>
      <div style="position:relative;width:120px;height:40px;">
        <button id="covered" type="button" style="width:120px;height:40px;">HiddenBtn</button>
        <div id="overlay" style="position:absolute;inset:0;background:rgba(0,0,0,0.5);"></div>
      </div>
      <button id="open-btn" type="button">Visible</button>
      <div id="cov-cnt">0</div><div id="open-cnt">0</div>
      <div id="closed-host"></div>
      <div id="open-host"></div>
      <div id="ce-jump" contenteditable="true">jump</div><input id="ce-inner" value="keep">
      <div id="ce-ok" contenteditable="true">old</div>
      <div id="ready">Ready</div>
      <script>
        let c1 = 0, c2 = 0;
        document.getElementById("covered").addEventListener("click", () => {
          c1 += 1; document.getElementById("cov-cnt").textContent = String(c1);
        });
        document.getElementById("open-btn").addEventListener("click", () => {
          c2 += 1; document.getElementById("open-cnt").textContent = String(c2);
        });
        document.getElementById("ce-jump").addEventListener("focus", () => {
          document.getElementById("ce-inner").focus();
        });
        const cr = document.getElementById("closed-host").attachShadow({ mode: "closed" });
        const cb = document.createElement("button"); cb.id = "closed-btn"; cb.textContent = "Secret"; cr.appendChild(cb);
        const oroot = document.getElementById("open-host").attachShadow({ mode: "open" });
        const ob = document.createElement("span"); ob.textContent = "OpenShadow"; oroot.appendChild(ob);
      </script>
    </body>"""
    srv, thread, origin, _ = _start_server({"/s123": html})
    cfg = _cfg(tmp_path / "s123", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-s123", "turn", "inv-s123", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/s123"), lazy_start=True)
        # A1: obscured target halts the current run pre-wire (not_sent, zero clicks).
        res_cov = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                try { await (await tab.one("#covered")).click(); } catch (e) {}
                await (await tab.one("#open-btn")).click();
                return true;
                """,
            ),
        )
        assert res_cov.status == "error", res_cov
        assert "write_halted" in res_cov.stop_reason and "unavailable" in res_cov.stop_reason
        assert [(a.op, a.dispatch) for a in res_cov.actions] == [("node.click", "not_sent")]

        res_jump = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                try { await (await tab.one("#ce-jump")).fill("BAD"); } catch (e) {}
                await (await tab.one("#ce-ok")).fill("SHOULD-NOT-RUN");
                return true;
                """,
            ),
        )
        assert res_jump.status == "error", res_jump
        assert "write_halted" in res_jump.stop_reason and "unavailable" in res_jump.stop_reason
        assert [(a.op, a.dispatch) for a in res_jump.actions] == [("node.fill", "not_sent")]

        res = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                const snap = await tab.snapshot({ limit: 40 });
                await (await tab.one("#open-btn")).click();
                let closedErr = "";
                try { await tab.one("#closed-btn"); } catch (e) { closedErr = String(e.message); }
                const ceOk = await (await tab.one("#ce-ok")).fill("NEW");
                let goneErr = "";
                try { await tab.waitFor("#ready", { state: "gone", timeoutMs: 200 }); } catch (e) { goneErr = String(e.message); }
                const vis = await tab.waitFor("#ready", { state: "visible", timeoutMs: 500 });
                return {
                  hasShadowRoots: snap.hasShadowRoots,
                  covCnt: await (await tab.one("#cov-cnt")).text(),
                  openCnt: await (await tab.one("#open-cnt")).text(),
                  closedErr,
                  innerVal: await (await tab.one("#ce-inner")).value(),
                  ceOk,
                  goneErr,
                  vis,
                };
                """,
            ),
        )
        assert res.status == "ok", res
        out = res.script_result
        assert out["hasShadowRoots"] is True
        assert out["covCnt"] == "0"
        assert out["openCnt"] == "1"
        assert "not_found" in out["closedErr"]
        assert out["innerVal"] == "keep"
        assert out["ceOk"]["readback"] == "matched"
        assert "Unsupported waitFor state" in out["goneErr"]
        assert out["vis"]["ready"] is True
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_s04_s05_s06_clipping_noise_pagination_scroll_and_sibling_iframe(tmp_path: Path) -> None:
    items_html = "".join(f'<li class="item" data-id="I{i:03d}">Item {i}</li>' for i in range(1, 121))
    html = (
        f"""<!doctype html><title>S04-S06</title><body>
      <div id="hidden" style="display:none;">Hidden</div>
      <div id="clipped" style="width:40px;height:18px;overflow:hidden;">Paid completely hidden overflow text</div>
      <div id="clock">0</div>
      <button id="stable" type="button">Stable</button>
      <div id="stable-cnt">0</div>
      <ul>{items_html}</ul>
      <div style="height:120px;overflow:auto;border:1px solid #000;">
        <div style="height:600px;"></div>
        <button id="deep-btn" type="button">Deep</button>
      </div>
      <div id="deep-cnt">0</div>
      <iframe id="sib" src="/slow-iframe" width="120" height="40"></iframe>
      <script>
        let t = 0, s = 0, d = 0;
        setInterval(() => {{ t += 1; document.getElementById("clock").textContent = String(t); }}, 10);
        document.getElementById("stable").addEventListener("click", () => {{
          s += 1; document.getElementById("stable-cnt").textContent = String(s);
        }});
        document.getElementById("deep-btn").addEventListener("click", () => {{
          d += 1; document.getElementById("deep-cnt").textContent = String(d);
        }});
      </script>
    </body>"""
    ).encode()
    stop_ev = threading.Event()
    srv, thread, origin, _ = _start_server({"/s456": html}, slow_route="/slow-iframe", stop_event=stop_ev)
    cfg = _cfg(tmp_path / "s456", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-s456", "turn", "inv-s456", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/s456"), lazy_start=True)
        res = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                const snap = await tab.snapshot({ limit: 30 });
                const hidAtt = await tab.waitFor("#hidden", { state: "attached", timeoutMs: 300 });
                const hidVis = await tab.waitFor("#hidden", { state: "visible", timeoutMs: 150 });
                const clipText = await (await tab.one("#clipped")).text();
                const shot = await tab.screenshot();
                await (await tab.one("#stable")).click();
                const p1 = await tab.queryFields(".item", { id: "@data-id" }, { limit: 50, offset: 0 });
                const p2 = await tab.queryFields(".item", { id: "@data-id" }, { limit: 50, offset: 50 });
                const p3 = await tab.queryFields(".item", { id: "@data-id" }, { limit: 50, offset: 100 });
                await (await tab.one("#deep-btn")).click();
                let iframeErr = "";
                try { await tab.one("#iframe-btn"); } catch (e) { iframeErr = String(e.message); }
                return {
                  hasFrames: snap.hasFrames,
                  hidAtt,
                  hidVis,
                  clipText,
                  shotPath: shot.path,
                  stableCnt: await (await tab.one("#stable-cnt")).text(),
                  p1c: p1.complete, p2c: p2.complete, p3c: p3.complete, total: p1.total,
                  uniqueCount: new Set([...p1.rows, ...p2.rows, ...p3.rows].map((r) => r.id)).size,
                  deepCnt: await (await tab.one("#deep-cnt")).text(),
                  iframeErr,
                };
                """,
            ),
        )
        assert res.status == "ok", res
        out = res.script_result
        assert out["hasFrames"] is True
        assert out["hidAtt"]["ready"] is True and out["hidVis"]["ready"] is False
        assert "Paid" in out["clipText"]
        assert Path(out["shotPath"]).is_file()
        assert out["stableCnt"] == "1"
        assert (out["p1c"], out["p2c"], out["p3c"], out["total"], out["uniqueCount"]) == (
            False,
            False,
            True,
            120,
            120,
        )
        assert out["deepCnt"] == "1"
        assert "not_found" in out["iframeErr"]
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread, stop_event=stop_ev)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g4_url_attributes_redacted_real_chrome(tmp_path: Path) -> None:
    html = b"""<!doctype html><title>URL Redact</title><body>
      <form id="f" action="/checkout?api_key=KEY-88&amp;qty=3">
        <a id="a" href="/p?token=SECRET-99&amp;item=1">Link</a>
      </form>
    </body>"""
    srv, thread, origin, _ = _start_server({"/u": html})
    cfg = _cfg(tmp_path / "url_red", write_allowed_origins=frozenset({origin}))
    owner = resolve_owner("g4-url-red", "turn", "inv-url-red", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/u"), lazy_start=True)
        res = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="""
                const act = await (await tab.one("#f")).attr("action");
                const href = await (await tab.one("#a")).attr("href");
                const q = await tab.queryFields("#f", { act: "@action", href: "a::@href" });
                return { act, href, row: q.rows[0] };
                """,
            ),
        )
        assert res.status == "ok", res
        out = res.script_result
        for val in (out["act"], out["row"]["act"]):
            assert "KEY-88" not in val and val.startswith("/checkout?") and "qty=3" in val
        for val in (out["href"], out["row"]["href"]):
            assert "SECRET-99" not in val and val.startswith("/p?") and "item=1" in val
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
