# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""G1 real Windows Chrome vertical slice tests (3 consecutive independent reset rounds)."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path
from typing import Any

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
SCRIPTS_ROOT = PLUGIN_ROOT / "scripts"
for _p in (BUNDLE_ROOT, SCRIPTS_ROOT):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import testbed as tb_mod
from icode_browser_use.cdp.process import pid_alive
from icode_browser_use.driver import create_chrome_driver
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.runner import run_query_script
from icode_browser_use.runtime import BrowserRegistry

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="G1 AppContainer vertical slice requires win32")


def _make_config(shot_dir: Path) -> BrowserConfig:
    return BrowserConfig(
        headless=True,
        allow_private_origins=True,
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(shot_dir),
        op_timeout=15.0,
        start_timeout=20.0,
        close_timeout=5.0,
    )


def _snapshot_temp_sandboxes() -> set[str]:
    tmp = Path(tempfile.gettempdir())
    return {p.name for p in tmp.glob("icode-bjs-sbx-*")}


@WIN32_ONLY
@pytest.mark.parametrize("round_idx", [1, 2, 3])
@pytest.mark.asyncio
async def test_g1_real_chrome_independent_round(tmp_path: Path, round_idx: int) -> None:
    assert HELPER_EXE.is_file(), f"Missing helper binary: {HELPER_EXE}"
    expected_sku, expected_spec = tb_mod.expected_l3_sku(42)
    before_sbx = _snapshot_temp_sandboxes()

    shot_dir = tmp_path / f"round-{round_idx}"
    cfg = _make_config(shot_dir)
    owner = resolve_owner(f"g1-session-{round_idx}", "turn", f"inv-{round_idx}", cfg)
    created_pids: list[int] = []
    created_profiles: list[Path] = []

    def _factory(o: Any, c: BrowserConfig) -> Any:
        drv = create_chrome_driver(o, c)
        orig_start = drv.start

        async def _wrapped_start() -> None:
            await orig_start()
            if drv._launch is not None:
                created_pids.append(drv._launch.child.pid)
                if drv._launch.profile_dir is not None:
                    created_profiles.append(Path(drv._launch.profile_dir))

        drv.start = _wrapped_start  # type: ignore[method-assign]
        return drv

    reg = BrowserRegistry(factory=_factory, config=cfg)
    with tb_mod.TestbedServer(seed=round_idx, run_token=f"G1R{round_idx}") as tb:
        try:
            tab = await reg.run(owner, lambda d: d.open_tab(tb.url("/l3-catalog")), lazy_start=True)
            assert tab.tab_id.startswith("tab-")

            # 1. Exact raw row 42 SKU (\xa0) & Memory (double spaces) + password redaction.
            row42_script = """
            const rows = await tab.queryAll("#spec-table tbody .spec-row", { limit: 60 });
            if (!rows.complete) return { outcome: "incomplete", total: rows.total };
            if (rows.items.length < 42) return { outcome: "missing", total: rows.total };
            const row = rows.items[41];
            const sku = await (await row.one(".sku")).text();
            const memory = await (await row.one(".spec-val")).text();
            const pw = await (await tab.one("#vault-password")).value();
            return { outcome: "ok", sku, memory, pw };
            """
            r1 = await reg.run(owner, lambda d: run_query_script(d, owner, cfg, tab_id=tab.tab_id, code=row42_script))
            assert r1.status == "ok", r1
            assert r1.script_result["outcome"] == "ok"
            assert r1.script_result["sku"] == expected_sku
            assert r1.script_result["memory"] == expected_spec
            assert r1.script_result["pw"] == "[REDACTED]"

            # 2. Capped queryAll MUST report complete=false (incomplete).
            cap_script = """
            const rows = await tab.queryAll("#spec-table tbody .spec-row", { limit: 30 });
            return { complete: rows.complete, count: rows.items.length, total: rows.total };
            """
            r_cap = await reg.run(owner, lambda d: run_query_script(d, owner, cfg, tab_id=tab.tab_id, code=cap_script))
            assert r_cap.status == "ok"
            assert r_cap.script_result == {"complete": False, "count": 30, "total": 60}

            # 3. 300-row batch queryFields MUST complete in <= 3 proxy calls (vs 128 cap).
            batch_script = """
            const list = await tab.queryFields(
              "#catalog-list .card",
              { id: "@data-product-id", category: "@data-category", price: "@data-price", name: ".name" },
              { limit: 300 }
            );
            return { complete: list.complete, total: list.total, count: list.rows.length, first: list.rows[0] };
            """
            r_batch = await reg.run(
                owner, lambda d: run_query_script(d, owner, cfg, tab_id=tab.tab_id, code=batch_script)
            )
            assert r_batch.status == "ok", r_batch
            assert r_batch.calls_used <= 3, f"Expected <=3 proxy calls for 300 rows, got {r_batch.calls_used}"
            assert r_batch.script_result["complete"] is True
            assert r_batch.script_result["total"] == 300
            assert r_batch.script_result["count"] == 300

            # 4. snapshot() selector clues + boundary flags (plain page -> false/false).
            snap_plain = await reg.run(
                owner,
                lambda d: run_query_script(
                    d, owner, cfg, tab_id=tab.tab_id, code="return await tab.snapshot({ limit: 40 });"
                ),
            )
            assert snap_plain.status == "ok"
            sp = snap_plain.script_result
            assert sp["hasFrames"] is False
            assert sp["hasShadowRoots"] is False
            assert len(sp["items"]) > 0
            sample = sp["items"][0]
            for key in ("tag", "id", "classes", "role", "name", "dataAttrs", "text", "disabled", "checked"):
                assert key in sample
            assert "SHOULD-BE-REDACTED-PW" not in json.dumps(sp)

            # 5. Atomic viewport screenshot.
            shot_res = await reg.run(
                owner,
                lambda d: run_query_script(d, owner, cfg, tab_id=tab.tab_id, code="return await tab.screenshot();"),
            )
            assert shot_res.status == "ok", shot_res
            assert len(shot_res.screenshots) == 1
            shot_path = Path(shot_res.screenshots[0].path)
            assert shot_path.is_file()
            assert shot_path.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
            assert not list(shot_dir.glob("*.part"))

            # 6. Short catalog (< 42 rows) MUST report missing (distinct from incomplete).
            tab_short = await reg.run(owner, lambda d: d.open_tab(tb.url("/l3-catalog-short"), tab_id=tab.tab_id))
            r_short = await reg.run(
                owner, lambda d: run_query_script(d, owner, cfg, tab_id=tab_short.tab_id, code=row42_script)
            )
            assert r_short.status == "ok"
            assert r_short.script_result == {"outcome": "missing", "total": 20}

            # 7. Boundary flags page (iframe + open shadow DOM -> true/true).
            tab_bnd = await reg.run(owner, lambda d: d.open_tab(tb.url("/l3-boundary"), tab_id=tab.tab_id))
            snap_bnd = await reg.run(
                owner,
                lambda d: run_query_script(
                    d, owner, cfg, tab_id=tab_bnd.tab_id, code="return await tab.snapshot({ limit: 20 });"
                ),
            )
            assert snap_bnd.status == "ok"
            assert snap_bnd.script_result["hasFrames"] is True
            assert snap_bnd.script_result["hasShadowRoots"] is True

            # 8. Script exception, infinite loop, and mid-run cancel MUST leave zero residue.
            r_exc = await reg.run(
                owner,
                lambda d: run_query_script(d, owner, cfg, tab_id=tab_bnd.tab_id, code="throw new Error('boom');"),
            )
            assert r_exc.status == "error" and "boom" in r_exc.stop_reason

            r_loop = await reg.run(
                owner, lambda d: run_query_script(d, owner, cfg, tab_id=tab_bnd.tab_id, code="while (true) {}")
            )
            assert r_loop.status in {"error", "interrupted"}

            cancel_task = asyncio.create_task(
                reg.run(
                    owner,
                    lambda d: run_query_script(
                        d,
                        owner,
                        cfg,
                        tab_id=tab_bnd.tab_id,
                        code="while (true) { await tab.title(); }",
                    ),
                )
            )
            await asyncio.sleep(0.15)
            cancel_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await cancel_task
        finally:
            await reg.close(owner.key)

    await asyncio.sleep(0.1)
    assert reg.active_quota_count == 0
    for pid in created_pids:
        assert not pid_alive(pid), f"Round {round_idx} leaked Chrome PID {pid}"
    for prof in created_profiles:
        assert not prof.exists(), f"Round {round_idx} leaked Chrome profile {prof}"

    after_sbx = _snapshot_temp_sandboxes()
    assert after_sbx - before_sbx == set(), f"Leaked sandbox temp dirs: {after_sbx - before_sbx}"


@WIN32_ONLY
@pytest.mark.asyncio
async def test_g1_real_chrome_redirect_to_disallowed_origin_blocked(tmp_path: Path) -> None:
    import threading
    from http import HTTPStatus
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from icode_browser_use.policy import validate_url
    from icode_browser_use.protocol import BrowserError

    # Also verify IPv4-mapped IPv6 loopback is blocked when allow_private_origins=False.
    with pytest.raises(BrowserError) as exc_v6:
        validate_url("http://[::ffff:127.0.0.1]:8080/x", BrowserConfig(allow_private_origins=False))
    assert exc_v6.value.code == "policy_denied"

    blocked_hits: list[str] = []

    class _BlockedHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            blocked_hits.append(self.path)
            self.send_response(HTTPStatus.OK)
            self.end_headers()
            self.wfile.write(b"SECRET")

    blocked_srv = ThreadingHTTPServer(("127.0.0.1", 0), _BlockedHandler)
    blocked_port = int(blocked_srv.server_address[1])
    blocked_origin = f"http://127.0.0.1:{blocked_port}"
    blocked_thread = threading.Thread(target=blocked_srv.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
    blocked_thread.start()

    class _AllowedHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            if self.path == "/redirect-blocked":
                self.send_response(HTTPStatus.FOUND)
                self.send_header("Location", f"{blocked_origin}/secret")
                self.end_headers()
                return
            body = b"<!doctype html><title>Allowed</title><h1>OK</h1>"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    allowed_srv = ThreadingHTTPServer(("127.0.0.1", 0), _AllowedHandler)
    allowed_port = int(allowed_srv.server_address[1])
    allowed_origin = f"http://127.0.0.1:{allowed_port}"
    allowed_thread = threading.Thread(target=allowed_srv.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
    allowed_thread.start()

    cfg = BrowserConfig(
        headless=True,
        allow_private_origins=False,
        allowed_origins=frozenset({allowed_origin}),
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(tmp_path / "redir-shots"),
        op_timeout=15.0,
        start_timeout=20.0,
        close_timeout=5.0,
    )
    owner = resolve_owner("g1-redir-session", "turn", "inv-redir", cfg)
    created_pids: list[int] = []
    created_profiles: list[Path] = []

    def _factory(o: Any, c: BrowserConfig) -> Any:
        drv = create_chrome_driver(o, c)
        orig_start = drv.start

        async def _wrapped_start() -> None:
            await orig_start()
            if drv._launch is not None:
                created_pids.append(drv._launch.child.pid)
                if drv._launch.profile_dir is not None:
                    created_profiles.append(Path(drv._launch.profile_dir))

        drv.start = _wrapped_start  # type: ignore[method-assign]
        return drv

    reg = BrowserRegistry(factory=_factory, config=cfg)
    try:
        # Negative proof: 302 redirect to disallowed origin MUST be blocked with 0 HTTP requests reaching it.
        with pytest.raises(BrowserError) as exc_redir:
            await reg.run(owner, lambda d: d.open_tab(f"{allowed_origin}/redirect-blocked"), lazy_start=True)
        assert exc_redir.value.code == "policy_denied"
        assert blocked_hits == [], f"Disallowed origin received requests: {blocked_hits}"

        # Positive control: allowed origin still loads normally under Fetch.enable guard.
        ok_tab = await reg.run(owner, lambda d: d.open_tab(f"{allowed_origin}/ok"), lazy_start=True)
        assert ok_tab.title == "Allowed"
        assert blocked_hits == []
    finally:
        await reg.close(owner.key)
        allowed_srv.shutdown()
        allowed_srv.server_close()
        blocked_srv.shutdown()
        blocked_srv.server_close()
        allowed_thread.join(timeout=3.0)
        blocked_thread.join(timeout=3.0)

    await asyncio.sleep(0.1)
    assert reg.active_quota_count == 0
    for pid in created_pids:
        assert not pid_alive(pid), f"Redirect test leaked Chrome PID {pid}"
    for prof in created_profiles:
        assert not prof.exists(), f"Redirect test leaked Chrome profile {prof}"
