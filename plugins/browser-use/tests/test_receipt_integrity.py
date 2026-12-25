# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Receipt integrity gates: post-action transport failure, deadline clamping, compact JSON, oversize frame."""

from __future__ import annotations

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
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use import runner as runner_mod
from icode_browser_use.egress import render_receipt
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import ActionRecord, BrowserStateCache, RunReceipt, TabSummary
from icode_browser_use.runner import run_query_script, run_write_script
from icode_browser_use.runtime import BrowserRegistry
from icode_browser_use.sandbox_win32 import SandboxError

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Real Chrome + AppContainer gate requires win32")


class _StubSandboxProc:
    """Scripted pipe peer driving exact runner frame sequences without spawning a child."""

    def __init__(self, incoming: list[dict[str, Any]], *, fail_on_result_seq: int | None = None) -> None:
        self._incoming = [json.dumps(frame).encode("utf-8") + b"\n" for frame in incoming]
        self._fail_on_result_seq = fail_on_result_seq
        self.sent: list[dict[str, Any]] = []
        self.killed = False

    def write_stdin(self, data: bytes) -> None:
        frame = json.loads(data.decode("utf-8"))
        self.sent.append(frame)
        if frame.get("op") == "result" and self._fail_on_result_seq == frame.get("seq"):
            raise SandboxError("broken pipe")

    def poll_read_pipe(self, *, stderr: bool = False, max_bytes: int = 65536) -> tuple[bytes, bool]:
        del stderr, max_bytes
        if self._incoming:
            return self._incoming.pop(0), False
        return b"", True

    async def akill_and_cleanup(self, *, timeout_s: float = 3.0) -> None:
        del timeout_s
        self.killed = True

    def kill_and_cleanup(self, *, timeout_s: float = 1.0) -> None:
        del timeout_s
        self.killed = True


class _ScrollWaitDriver:
    def __init__(self, *, wait_sleep_s: float = 0.0) -> None:
        self.is_open = True
        self.is_tainted = False
        self.exit_confirmed = False
        self._wait_sleep_s = wait_sleep_s
        self.wait_timeouts: list[float] = []

    def peek_state(self) -> BrowserStateCache:
        return BrowserStateCache(open_tabs=(TabSummary("tab-1", "http://127.0.0.1:9/p", "P", True, 1),))

    def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
        del on_unknown, instance_gen

    async def tab_info(self, tab_id: str) -> TabSummary:
        return TabSummary(tab_id, "http://127.0.0.1:9/p", "P", True, 1)

    async def list_tabs(self) -> list[TabSummary]:
        return [TabSummary("tab-1", "http://127.0.0.1:9/p", "P", True, 1)]

    async def get_dialog(self, tab_id: str) -> dict[str, Any] | None:
        del tab_id
        return None

    async def eval_dom_op(self, tab_id: str, **kwargs: Any) -> dict[str, Any]:
        del tab_id, kwargs
        return {"ok": True, "value": {"handle": 1}}

    async def scroll_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]:
        del doc_epoch, handle
        return ActionRecord(seq, "node.scroll", "acknowledged", run_id=run_id, tab_id=tab_id), {"scrolled": True}

    async def wait_for(
        self,
        tab_id: str,
        *,
        css: str,
        state: str = "visible",
        timeout_s: float = 5.0,
        expected_doc_epoch: int | None = None,
    ) -> bool:
        del tab_id, css, state, expected_doc_epoch
        self.wait_timeouts.append(timeout_s)
        if self._wait_sleep_s > 0:
            import asyncio

            await asyncio.sleep(min(self._wait_sleep_s, timeout_s))
        return False

    async def release_input_if_pressed(self) -> bool:
        return False

    async def close(self, *, deadline: float | None = None) -> None:
        del deadline
        self.is_open = False
        self.exit_confirmed = True

    def terminate_sync(self) -> None:
        self.is_open = False
        self.exit_confirmed = True


@pytest.mark.asyncio
async def test_post_action_broken_pipe_preserves_acknowledged_actions(monkeypatch: pytest.MonkeyPatch) -> None:
    proc = _StubSandboxProc(
        [
            {"v": 1, "op": "hello"},
            {
                "v": 1,
                "op": "call",
                "run": "r-pipe",
                "seq": 1,
                "method": "tab.one",
                "handle": None,
                "args": {"css": "#a"},
            },
            {"v": 1, "op": "call", "run": "r-pipe", "seq": 2, "method": "node.scroll", "handle": 1, "args": {}},
        ],
        fail_on_result_seq=2,
    )
    monkeypatch.setattr(runner_mod, "validate_helper_binary", lambda *_a, **_kw: Path("fake-helper.exe"))
    monkeypatch.setattr(runner_mod, "spawn_sandboxed", lambda *_a, **_kw: proc)
    cfg = BrowserConfig(
        allowed_origins=frozenset({"http://127.0.0.1:9"}),
        write_allowed_origins=frozenset({"http://127.0.0.1:9"}),
        op_timeout=5.0,
    )
    owner = resolve_owner("s-pipe", "turn", "inv-1", cfg)
    receipt = await run_write_script(
        _ScrollWaitDriver(),  # type: ignore[arg-type]
        owner,
        cfg,
        tab_id="tab-1",
        code="await (await tab.one('#a')).scroll(); return true;",
        run_id="r-pipe",
    )
    assert receipt.status == "interrupted"
    assert receipt.partial is True
    assert "sandbox_error" in receipt.stop_reason
    assert [(a.seq, a.op, a.dispatch) for a in receipt.actions] == [(2, "node.scroll", "acknowledged")]
    assert proc.killed is True


@pytest.mark.asyncio
async def test_wait_for_clamps_to_run_deadline_and_preserves_actions(monkeypatch: pytest.MonkeyPatch) -> None:
    proc = _StubSandboxProc(
        [
            {"v": 1, "op": "hello"},
            {"v": 1, "op": "call", "run": "r-dl", "seq": 1, "method": "tab.one", "handle": None, "args": {"css": "#a"}},
            {"v": 1, "op": "call", "run": "r-dl", "seq": 2, "method": "node.scroll", "handle": 1, "args": {}},
            {
                "v": 1,
                "op": "call",
                "run": "r-dl",
                "seq": 3,
                "method": "tab.waitFor",
                "handle": None,
                "args": {"css": "#never", "timeoutMs": 10000},
            },
        ]
    )
    monkeypatch.setattr(runner_mod, "validate_helper_binary", lambda *_a, **_kw: Path("fake-helper.exe"))
    monkeypatch.setattr(runner_mod, "spawn_sandboxed", lambda *_a, **_kw: proc)
    cfg = BrowserConfig(
        allowed_origins=frozenset({"http://127.0.0.1:9"}),
        write_allowed_origins=frozenset({"http://127.0.0.1:9"}),
        op_timeout=0.18,
    )
    owner = resolve_owner("s-dl", "turn", "inv-1", cfg)
    drv = _ScrollWaitDriver(wait_sleep_s=5.0)
    t0 = time.monotonic()
    receipt = await run_write_script(
        drv,  # type: ignore[arg-type]
        owner,
        cfg,
        tab_id="tab-1",
        code="await (await tab.one('#a')).scroll(); await tab.waitFor('#never', { timeoutMs: 10000 });",
        run_id="r-dl",
    )
    elapsed = time.monotonic() - t0
    assert elapsed < 1.5
    assert drv.wait_timeouts and drv.wait_timeouts[0] <= 0.2
    assert receipt.status == "interrupted"
    assert "timeout" in receipt.stop_reason
    assert [(a.seq, a.op, a.dispatch) for a in receipt.actions] == [(2, "node.scroll", "acknowledged")]


@pytest.mark.asyncio
async def test_operation_level_wait_timeout_returns_ready_false_without_ending_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proc = _StubSandboxProc(
        [
            {"v": 1, "op": "hello"},
            {
                "v": 1,
                "op": "call",
                "run": "r-opw",
                "seq": 1,
                "method": "tab.waitFor",
                "handle": None,
                "args": {"css": "#never", "timeoutMs": 80},
            },
            {"v": 1, "op": "done", "run": "r-opw", "value": {"ready": False}},
        ]
    )
    monkeypatch.setattr(runner_mod, "validate_helper_binary", lambda *_a, **_kw: Path("fake-helper.exe"))
    monkeypatch.setattr(runner_mod, "spawn_sandboxed", lambda *_a, **_kw: proc)
    cfg = BrowserConfig(allowed_origins=frozenset({"http://127.0.0.1:9"}), op_timeout=10.0)
    owner = resolve_owner("s-opw", "turn", "inv-1", cfg)
    drv = _ScrollWaitDriver(wait_sleep_s=0.05)
    receipt = await run_query_script(
        drv,  # type: ignore[arg-type]
        owner,
        cfg,
        tab_id="tab-1",
        code="return await tab.waitFor('#never', { timeoutMs: 80 });",
        run_id="r-opw",
    )
    assert receipt.status == "ok"
    assert receipt.script_result == {"ready": False}
    reply = next(f for f in proc.sent if f.get("op") == "result" and f.get("seq") == 1)
    assert reply["ok"] is True and reply["value"] == {"ready": False}


def test_egress_tries_compact_json_before_preview_truncation() -> None:
    payload = {"items": [{"id": i, "label": f"row-{i}"} for i in range(18)]}
    rec = RunReceipt(
        run="r-cmp",
        tab="tab-1",
        status="ok",
        stop_reason="completed",
        actions=(ActionRecord(1, "node.scroll", "acknowledged", "unavailable"),),
        script_result=payload,
        partial=False,
        calls_used=2,
        next="Verify receipt.",
    )
    base_obj = {
        "run": rec.run,
        "tab": rec.tab,
        "status": rec.status,
        "stop_reason": rec.stop_reason,
        "partial": rec.partial,
        "calls_used": rec.calls_used,
        "truncated": False,
        "actions": [{"seq": 1, "op": "node.scroll", "dispatch": "acknowledged", "readback": "unavailable"}],
        "script_result": payload,
        "next": rec.next,
    }
    pretty_len = len(json.dumps(base_obj, ensure_ascii=False, indent=2))
    compact_len = len(json.dumps(base_obj, ensure_ascii=False, separators=(",", ":")))
    assert compact_len < pretty_len
    mid_cap = (compact_len + pretty_len) // 2

    out = render_receipt(rec, max_chars=mid_cap)
    assert len(out) <= mid_cap
    parsed = json.loads(out)
    assert parsed["truncated"] is False
    assert parsed["script_result"] == payload

    # Truly oversize result truncates with preview while preserving all actions and redacting secrets.
    huge_rec = RunReceipt(
        run="r-huge",
        tab="tab-1",
        status="ok",
        stop_reason="completed",
        actions=tuple(ActionRecord(i, "node.click", "acknowledged", "unavailable") for i in range(1, 13)),
        script_result={"token": "sk-secret1234567890123456", "blob": "A" * 5000},
        partial=False,
        calls_used=12,
        next="Inspect.",
    )
    out_huge = render_receipt(huge_rec, max_chars=1200)
    parsed_huge = json.loads(out_huge)
    assert parsed_huge["truncated"] is True
    assert len(parsed_huge["actions"]) == 12
    assert "sk-secret1234567890123456" not in out_huge


@WIN32_ONLY
@pytest.mark.asyncio
async def test_real_windows_helper_oversize_final_frame_emits_frame_too_large(tmp_path: Path) -> None:
    pages = {"/big": b"<!doctype html><title>Big</title><body><div id='x'>Hi</div></body>"}

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            del format, args

        def do_GET(self) -> None:
            data = pages.get(self.path, b"")
            self.send_response(HTTPStatus.OK if data else HTTPStatus.NOT_FOUND)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{srv.server_port}"
    cfg = BrowserConfig(
        headless=True,
        allow_private_origins=False,
        allowed_origins=frozenset({origin}),
        write_allowed_origins=frozenset({origin}),
        helper_path=str(HELPER_EXE),
        screenshot_dir=str(tmp_path / "shots"),
        op_timeout=15.0,
        start_timeout=20.0,
        close_timeout=5.0,
    )
    owner = resolve_owner("rc-big-frame", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    try:
        tab = await reg.run(owner, lambda d: d.open_tab(f"{origin}/big"), lazy_start=True)
        receipt = await reg.run(
            owner,
            lambda d: run_write_script(
                d,
                owner,
                cfg,
                tab_id=tab.tab_id,
                code="await (await tab.one('#x')).scroll(); return 'x'.repeat(300000);",
            ),
        )
        assert receipt.status == "error"
        assert "frame_too_large" in receipt.stop_reason
        assert "helper_exited" not in receipt.stop_reason
        assert [(a.op, a.dispatch) for a in receipt.actions] == [("node.scroll", "acknowledged")]
    finally:
        await reg.close(owner.key)
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=3.0)


@pytest.mark.asyncio
async def test_wait_for_clamped_by_run_deadline_raises_timeout_even_on_early_false() -> None:
    from icode_browser_use.broker import PROTOCOL_VERSION, RunBroker
    from icode_browser_use.protocol import BrowserError

    cfg = BrowserConfig(allowed_origins=frozenset({"http://127.0.0.1:9"}))
    owner = resolve_owner("s-clamp", "turn", "inv-1", cfg)
    drv = _ScrollWaitDriver(wait_sleep_s=0.0)

    # Negative: requested 10s exceeds remaining 0.2s; fast False must raise timeout (not ready:False).
    br_clamped = RunBroker(
        driver=drv,  # type: ignore[arg-type]
        owner_key=owner.key,
        run_id="r-clamped",
        tab_id="tab-1",
        doc_epoch=1,
        readonly=True,
        run_deadline=time.monotonic() + 0.2,
    )
    with pytest.raises(BrowserError) as exc:
        await br_clamped.handle_call_frame(
            {
                "v": PROTOCOL_VERSION,
                "op": "call",
                "run": "r-clamped",
                "seq": 1,
                "method": "tab.waitFor",
                "handle": None,
                "args": {"css": "#never", "timeoutMs": 10000},
            }
        )
    assert exc.value.code == "timeout"

    # Control: requested 50ms fits well inside remaining 5s; False returns ready=False normally.
    br_ok = RunBroker(
        driver=drv,  # type: ignore[arg-type]
        owner_key=owner.key,
        run_id="r-unclamped",
        tab_id="tab-1",
        doc_epoch=1,
        readonly=True,
        run_deadline=time.monotonic() + 5.0,
    )
    res = await br_ok.handle_call_frame(
        {
            "v": PROTOCOL_VERSION,
            "op": "call",
            "run": "r-unclamped",
            "seq": 1,
            "method": "tab.waitFor",
            "handle": None,
            "args": {"css": "#never", "timeoutMs": 50},
        }
    )
    assert res == {"ready": False}


@pytest.mark.asyncio
async def test_egress_redacts_secrets_on_fast_path_truncated_and_adapter_outputs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from icode_browser_use import adapter as adapter_mod
    from icode_browser_use.runtime import BrowserRegistry

    secrets = ("eyJSECRETTOKEN999", "sk-1234567890abcdef123456", "ghp_12345678901234567890")
    stop_text = f"Failed: Bearer {secrets[0]} / {secrets[1]} / {secrets[2]}"

    # 1. Positive control: normal non-secret stop_reason stays intact.
    ok_rec = RunReceipt(
        run="r-ok",
        tab="t1",
        status="ok",
        stop_reason="completed\u00a0cleanly",
        actions=(),
        script_result={"ok": True},
        partial=False,
        calls_used=1,
        next="Done.",
    )
    assert json.loads(render_receipt(ok_rec, max_chars=16_000))["stop_reason"] == "completed\u00a0cleanly"

    # 2. Target negative: pretty fast path, compact fast path, and truncated path all redact stop_reason.
    sec_rec = RunReceipt(
        run="r-sec",
        tab="t1",
        status="error",
        stop_reason=stop_text,
        actions=(ActionRecord(1, "node.click", "acknowledged"),),
        script_result={"msg": "x" * 40},
        partial=False,
        calls_used=1,
        next="Inspect.",
    )
    base_len = len(
        json.dumps(
            {
                "run": sec_rec.run,
                "tab": sec_rec.tab,
                "status": sec_rec.status,
                "stop_reason": "Failed: [REDACTED] / [REDACTED] / [REDACTED]",
                "partial": False,
                "calls_used": 1,
                "truncated": False,
                "actions": [{"seq": 1, "op": "node.click", "dispatch": "acknowledged", "readback": "unavailable"}],
                "script_result": sec_rec.script_result,
                "next": "Inspect.",
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )
    )
    for cap in (16_000, base_len + 8, 220):
        out = render_receipt(sec_rec, max_chars=cap)
        parsed = json.loads(out)
        for secret in secrets:
            assert secret not in out, f"cap={cap}: leaked {secret}"
        if cap >= base_len + 8:
            assert parsed["truncated"] is False
            assert "[REDACTED]" in parsed["stop_reason"]

    # 3. Target negative + positive control: adapter browser_open title & browser_close warning redact secrets.
    cfg = BrowserConfig(
        headless=True,
        allow_private_origins=True,
        allowed_origins=frozenset({"http://127.0.0.1:9"}),
    )

    class _RedactionDriver:
        is_open = True
        is_tainted = False
        exit_confirmed = False

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(cleanup_warning=f"pid alive with Bearer {secrets[0]} kept-detail")

        async def start(self) -> None:
            return

        async def open_tab(self, url: str, *, tab_id: str | None = None) -> TabSummary:
            del tab_id
            return TabSummary("t1", url, f"SKU\u00a0-01 {secrets[1]}", True, 1)

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline

        def terminate_sync(self) -> None:
            return

    reg = BrowserRegistry(factory=lambda _o, _c: _RedactionDriver(), config=cfg)  # type: ignore[arg-type]
    monkeypatch.setattr(adapter_mod, "_fallback_registry", reg)
    ctx = SimpleNamespace(
        runtime=None,
        inputs={},
        session_id="s-redact",
        invocation_type="turn",
        invocation_id="inv-1",
        binding_id="default",
    )
    opened = json.loads(await adapter_mod.browser_open(ctx, "http://127.0.0.1:9/page"))  # type: ignore[arg-type]
    assert "SKU\u00a0-01" in opened["title"]
    assert "[REDACTED]" in opened["title"]
    assert secrets[1] not in opened["title"]

    closed = json.loads(await adapter_mod.browser_close(ctx))  # type: ignore[arg-type]
    assert closed["closed"] is False
    assert "kept-detail" in closed["cleanup_warning"]
    assert "[REDACTED]" in closed["cleanup_warning"]
    assert secrets[0] not in closed["cleanup_warning"]
