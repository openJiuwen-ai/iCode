# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read consistency gates: visibility, boundary scan, atomic handles, offsets, field DSL, doc_epoch, active tab."""

from __future__ import annotations

import asyncio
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
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use.broker import _spec_attr_name
from icode_browser_use.driver.chrome import ChromeDriver
from icode_browser_use.driver.tabs import TabRecord, poll_wait_for
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import BrowserError
from icode_browser_use.runner import run_query_script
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
        close_timeout=5.0,
    )


def _set_page(pages: dict[str, bytes], name: str, body: str) -> str:
    path = f"/{name}"
    pages[path] = f"<!doctype html><meta charset=utf-8><title>RC-{name}</title><body>{body}</body>".encode()
    return path


@WIN32_ONLY
@pytest.mark.asyncio
async def test_visibility_inline_cv_and_zero_height_cards_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "rc_vis", origin=origin)
    owner = resolve_owner("rc-vis", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        html = (
            '<a id="inl-cv" href="#x" style="content-visibility:hidden">InlineLink</a>'
            '<div id="blk-cv" role="status" style="content-visibility:hidden">BlockHidden</div>'
            '<div id="blk-cv-sz" role="status" style="content-visibility:hidden;width:100px;height:20px">BlockSized</div>'
            '<article id="flt-card" data-product-id="1"><div style="float:left">Camera $100</div></article>'
            '<article id="abs-card" data-product-id="2" style="height:0;position:relative">'
            '<span style="position:absolute">AbsText</span></article>'
            '<article id="hid-card" data-product-id="3" style="height:0"><span hidden>NoShow</span></article>'
        )
        p = _set_page(pages, "vis", html)
        t = await reg.run(owner, lambda d: d.open_tab(origin + p), lazy_start=True)
        q = await reg.run(
            owner,
            lambda d: run_query_script(
                d,
                owner,
                cfg,
                tab_id=t.tab_id,
                code=(
                    "const snap = await tab.snapshot({ limit: 80 });"
                    "const waits = {};"
                    "for (const id of ['inl-cv','blk-cv','blk-cv-sz','flt-card','abs-card','hid-card']) {"
                    "  waits[id] = (await tab.waitFor('#' + id, { state: 'visible', timeoutMs: 120 })).ready;"
                    "}"
                    "return { ids: snap.items.map(x => x.id).filter(Boolean), waits };"
                ),
            ),
        )
        assert q.status == "ok", q
        ids = set(q.script_result["ids"])
        waits = q.script_result["waits"]
        assert "inl-cv" in ids and waits["inl-cv"] is True
        assert "blk-cv" not in ids and waits["blk-cv"] is False
        assert "blk-cv-sz" not in ids and waits["blk-cv-sz"] is False
        # Zero-height semantic cards enter snapshot via visible descendants, while waitFor("visible") checks own box.
        assert "flt-card" in ids and waits["flt-card"] is False
        assert "abs-card" in ids and waits["abs-card"] is False
        assert "hid-card" not in ids and waits["hid-card"] is False
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_snapshot_boundary_counts_and_root_iframe_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "rc_bnd", origin=origin)
    owner = resolve_owner("rc-bnd", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        cases = [
            ("c79", "".join(f"<button>B{i}</button>" for i in range(79)), 79, True),
            ("c80", "".join(f"<button>B{i}</button>" for i in range(80)), 80, True),
            (
                "c80hid",
                "".join(f"<button>B{i}</button>" for i in range(80))
                + "".join(f"<button hidden>H{i}</button>" for i in range(10)),
                80,
                True,
            ),
            ("c81", "".join(f"<button>B{i}</button>" for i in range(81)), 80, False),
        ]
        for name, body, exp_len, exp_complete in cases:
            p = _set_page(pages, name, body)
            t = await reg.run(owner, lambda d, path=p: d.open_tab(origin + path), lazy_start=True)
            q = await reg.run(
                owner,
                lambda d, tid=t.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await tab.snapshot({ limit: 80 });"
                ),
            )
            assert q.status == "ok", f"{name}: {q}"
            assert len(q.script_result["items"]) == exp_len, name
            assert q.script_result["complete"] is exp_complete, name

        # 5,000 visible items + tail iframe + tail open Shadow DOM.
        big_body = (
            "".join(f"<button>B{i}</button>" for i in range(5000))
            + '<iframe id="tail-frame" srcdoc="<p>in</p>"></iframe>'
            + '<div id="sh-host"></div>'
            + '<script>document.getElementById("sh-host").attachShadow({mode:"open"}).innerHTML="<p>s</p>";</script>'
        )
        p_big = _set_page(pages, "c5000", big_body)
        t_big = await reg.run(owner, lambda d, path=p_big: d.open_tab(origin + path))
        q_big = await reg.run(
            owner,
            lambda d, tid=t_big.tab_id: run_query_script(
                d,
                owner,
                cfg,
                tab_id=tid,
                code=(
                    "const full = await tab.snapshot({ limit: 80 });"
                    "const frameRoot = await tab.snapshot({ rootCss: '#tail-frame' });"
                    "return { full, frameRoot };"
                ),
            ),
        )
        assert q_big.status == "ok", q_big
        full = q_big.script_result["full"]
        assert len(full["items"]) == 80 and full["complete"] is False
        assert full["hasFrames"] is True and full["hasShadowRoots"] is True
        assert q_big.script_result["frameRoot"]["hasFrames"] is True
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_atomic_handles_offset_validation_and_field_dsl_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "rc_pag", origin=origin)
    owner = resolve_owner("rc-pag", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        items = "".join(f'<span class="it">{i}</span>' for i in range(200))
        cards = (
            '<div class="card">'
            '<a data-x="a::b" href="/go?token=SECRET123&amp;ok=1">Quoted</a>'
            '<a href="/single?x=::&amp;token=SECRET456">Single</a>'
            "</div>"
        )
        p = _set_page(pages, "pag", items + cards)
        t = await reg.run(owner, lambda d: d.open_tab(origin + p), lazy_start=True)

        # Atomic handle limit: consume 2,000 handles (48 left), fail on 49 (leaving 48 intact),
        # queryFields consumes 0 handles, request 4 succeeds, refill to 48 left, request 48 succeeds.
        res_handles = await reg.run(
            owner,
            lambda d: run_query_script(
                d,
                owner,
                cfg,
                tab_id=t.tab_id,
                code=(
                    "for (let i = 0; i < 10; i++) await tab.queryAll('.it', { limit: 200, offset: 0 });"
                    "let err49 = '';"
                    "try { await tab.queryAll('.it', { limit: 49, offset: 0 }); } catch (e) { err49 = String(e.message || e); }"
                    "const fields = await tab.queryFields('.card', {"
                    "  quoted: 'a[data-x=\"a::b\"]::$text',"
                    "  href: 'a[href*=\"::\"]::@href',"
                    "  nested: 'a[data-x=\"a::b\"]::@href',"
                    "});"
                    "const got4 = await tab.queryAll('.it', { limit: 4, offset: 0 });"
                    "let err45 = '';"
                    "try { await tab.queryAll('.it', { limit: 45, offset: 0 }); } catch (e) { err45 = String(e.message || e); }"
                    "const got44 = await tab.queryAll('.it', { limit: 44, offset: 0 });"
                    "return { err49, err45, n4: got4.items.length, n44: got44.items.length, rows: fields.rows };"
                ),
            ),
        )
        assert res_handles.status == "ok", res_handles
        data = res_handles.script_result
        assert "handle_limit_exceeded" in data["err49"] or "capacity" in data["err49"].lower()
        assert data["n4"] == 4
        assert "handle_limit_exceeded" in data["err45"] or "capacity" in data["err45"].lower()
        assert data["n44"] == 44
        row = data["rows"][0]
        assert row["quoted"] == "Quoted"
        assert "SECRET456" not in row["href"] and "REDACTED" in row["href"]
        assert "SECRET123" not in row["nested"] and "REDACTED" in row["nested"]

        # Offset validation: >100000 returns empty page with complete=True; invalid values reject cleanly.
        res_off = await reg.run(
            owner,
            lambda d: run_query_script(
                d,
                owner,
                cfg,
                tab_id=t.tab_id,
                code=(
                    "const farAll = await tab.queryAll('.it', { limit: 10, offset: 150000 });"
                    "const farFld = await tab.queryFields('.card', { t: '$text' }, { limit: 10, offset: 150000 });"
                    "const bad = {};"
                    "for (const [k, v] of [['neg', -1], ['flt', 1.5], ['str', '1'], ['bool', true], ['null', null], ['nan', NaN], ['inf', Infinity]]) {"
                    "  try { await tab.queryAll('.it', { offset: v }); bad['qa_' + k] = 'ok'; } catch (e) { bad['qa_' + k] = String(e.message || e); }"
                    "  try { await tab.queryFields('.card', { t: '$text' }, { offset: v }); bad['qf_' + k] = 'ok'; } catch (e) { bad['qf_' + k] = String(e.message || e); }"
                    "}"
                    "const omitAll = await tab.queryAll('.it', { limit: 2 });"
                    "const omitFld = await tab.queryFields('.card', { t: '$text' }, { limit: 2 });"
                    "return { farAll, farFld, bad, omitAllLen: omitAll.items.length, omitFldLen: omitFld.rows.length };"
                ),
            ),
        )
        assert res_off.status == "ok", res_off
        off_data = res_off.script_result
        assert off_data["farAll"]["items"] == [] and off_data["farAll"]["complete"] is True
        assert off_data["farFld"]["rows"] == [] and off_data["farFld"]["complete"] is True
        assert off_data["omitAllLen"] == 2 and off_data["omitFldLen"] == 1
        for k, msg in off_data["bad"].items():
            assert "invalid_input" in msg or "non-negative" in msg, f"{k}: {msg}"

        # Also verify NaN / Infinity directly inside the Isolated World (JSON cannot encode NaN/Infinity).
        nan_check = await reg.run(
            owner,
            lambda d: d._require_client().send(
                "Runtime.evaluate",
                {
                    "expression": (
                        "(() => {"
                        "  const qaN = globalThis.__icodeV3Call({runId:'r',docEpoch:"
                        + str(t.doc_epoch)
                        + ",op:'queryAll',payload:{css:'.it',offset:NaN}});"
                        "  const qfI = globalThis.__icodeV3Call({runId:'r',docEpoch:"
                        + str(t.doc_epoch)
                        + ",op:'queryFields',payload:{css:'.card',spec:{t:'$text'},offset:Infinity}});"
                        "  return { qaN: qaN.error, qfI: qfI.error };"
                        "})()"
                    ),
                    "contextId": d._require_tab(t.tab_id).isolated_context_id,
                    "returnByValue": True,
                },
                session_id=d._require_tab(t.tab_id).session_id,
            ),
        )
        assert nan_check["result"]["value"] == {"qaN": "invalid_input", "qfI": "invalid_input"}

        # Broker _spec_attr_name matches nested/quoted :: expressions.
        assert _spec_attr_name('.card::a[data-x="1::2"]::@href') == "href"
        assert _spec_attr_name("a[href*='::']::@href") == "href"
        assert _spec_attr_name(':is(a[title="x::y"])::span::$text') == ""
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)


@pytest.mark.asyncio
async def test_poll_wait_for_pins_doc_epoch_mid_await(monkeypatch: pytest.MonkeyPatch) -> None:
    from icode_browser_use.driver import tabs as tabs_mod

    tab = TabRecord("tab-1", "tgt-1", "sess-1", url="http://127.0.0.1/a", title="A", doc_epoch=1)

    async def _nav_during_check(*_a: Any, **_kw: Any) -> dict[str, Any]:
        tab.doc_epoch = 2
        return {"ok": True, "value": {"ready": True}}

    monkeypatch.setattr(tabs_mod, "call_isolated_dom", _nav_during_check)
    with pytest.raises(BrowserError) as exc:
        await poll_wait_for(
            object(),  # type: ignore[arg-type]
            lambda _tid: tab,
            "tab-1",
            runtime_source="",
            runtime_sha256="",
            css="#target",
            state="visible",
            timeout_s=1.0,
            expected_doc_epoch=1,
            monotonic=time.monotonic,
        )
    assert exc.value.code == "doc_changed"


@WIN32_ONLY
@pytest.mark.asyncio
async def test_wait_for_doc_epoch_and_active_tab_semantics_real_chrome(tmp_path: Path) -> None:
    srv, thread, origin, pages = _start_server()
    cfg = _cfg(tmp_path / "rc_tab", origin=origin)
    owner = resolve_owner("rc-tab", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        p1 = _set_page(pages, "a", '<div id="box">A</div>')
        p2 = _set_page(pages, "b", '<div id="target">B</div>')
        t1 = await reg.run(owner, lambda d: d.open_tab(origin + p1), lazy_start=True)
        t2 = await reg.run(owner, lambda d: d.open_tab(origin + p2))

        # Closing active t2 does NOT fabricate active=True on t1 via dict order.
        await reg.run(owner, lambda d: d.close_tab(t2.tab_id, seq=1, run_id="r-close"))
        tabs_after_close = await reg.run(owner, lambda d: d.list_tabs())
        assert [t.tab_id for t in tabs_after_close] == [t1.tab_id]
        assert tabs_after_close[0].active is False

        # Reusing t1 explicitly activates it via Target.activateTarget and marks active=True.
        t1_reused = await reg.run(owner, lambda d: d.open_tab(origin + p1, tab_id=t1.tab_id))
        assert t1_reused.active is True
        tabs_reused = await reg.run(owner, lambda d: d.list_tabs())
        assert tabs_reused[0].active is True

        # Wait on doc A fails with doc_changed if doc A navigates to doc B that contains #target.
        async def _wait_and_nav(d: ChromeDriver) -> None:
            wait_task = asyncio.create_task(
                d.wait_for(
                    t1.tab_id, css="#target", state="visible", timeout_s=3.0, expected_doc_epoch=t1_reused.doc_epoch
                )
            )
            await asyncio.sleep(0.05)
            await d.open_tab(origin + p2, tab_id=t1.tab_id)
            with pytest.raises(BrowserError) as exc:
                await wait_task
            assert exc.value.code == "doc_changed"

        await reg.run(owner, _wait_and_nav)
    finally:
        await reg.close(owner.key)
        _stop_server(srv, thread)
