# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""G1 protocol, broker isolation, redaction, fidelity, and atomic screenshot tests (B02/B05/B07/B08/B09/S07/S08)."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any

import pytest

BUNDLE_ROOT = Path(__file__).resolve().parents[1] / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use.broker import PROTOCOL_VERSION, RunBroker, classify_result_field, parse_json_object_strict
from icode_browser_use.egress import REDACTED, redact_value, sanitize_url
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import BrowserError, BrowserStateCache, ScreenshotOutcome, TabSummary
from icode_browser_use.screenshots import save_screenshot


class _FakeDriver:
    def __init__(self) -> None:
        self.doc_epoch = 1
        self.is_open = True
        self.is_tainted = False
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.next_dom_response: dict[str, Any] = {"ok": True, "value": {"handle": 1}}

    @property
    def exit_confirmed(self) -> bool:
        return not self.is_open

    def peek_state(self) -> BrowserStateCache:
        return BrowserStateCache(open_tabs=(TabSummary("tab-1", "http://127.0.0.1/x", "T", True, self.doc_epoch),))

    def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
        del on_unknown, instance_gen

    async def start(self) -> None:
        self.is_open = True

    async def open_tab(self, url: str, *, tab_id: str | None = None) -> TabSummary:
        return TabSummary(tab_id or "tab-1", url, "T", True, self.doc_epoch)

    async def list_tabs(self) -> list[TabSummary]:
        return [TabSummary("tab-1", "http://127.0.0.1/x?token=SECRET123", "T", True, self.doc_epoch)]

    async def tab_info(self, tab_id: str) -> TabSummary:
        return TabSummary(tab_id, "http://127.0.0.1/x?password=PW999", "T", True, self.doc_epoch)

    async def read_tab_title(self, tab_id: str) -> str:
        return "T"

    async def snapshot(self, tab_id: str, *, limit: int = 80, root_css: str | None = None) -> dict[str, Any]:
        return dict(self.next_dom_response)

    async def eval_dom_op(
        self, tab_id: str, *, run_id: str, doc_epoch: int, op: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        self.calls.append((op, payload))
        return dict(self.next_dom_response)

    async def screenshot(self, tab_id: str) -> ScreenshotOutcome:
        return ScreenshotOutcome("/tmp/shot.png", b"\x89PNG\r\n\x1a\n", 1, 1)

    async def close(self, *, deadline: float | None = None) -> None:
        del deadline
        self.is_open = False

    def terminate_sync(self) -> None:
        self.is_open = False


def test_b02_owner_isolation_and_side_question_denied() -> None:
    cfg = BrowserConfig()
    with pytest.raises(BrowserError) as exc_side:
        resolve_owner("s1", "side_question", "inv-1", cfg)
    assert exc_side.value.code == "permission_denied"

    with pytest.raises(BrowserError) as exc_missing:
        resolve_owner("", "turn", "inv-1", cfg)
    assert exc_missing.value.code == "permission_denied"

    with pytest.raises(BrowserError) as exc_sub:
        resolve_owner("s1", "sub_agent", "inv-1", cfg)
    assert exc_sub.value.code == "permission_denied"

    owner = resolve_owner("s1", "turn", "inv-1", cfg, binding_id="b1")
    assert owner.key == ("s1", "b1")


@pytest.mark.asyncio
async def test_broker_rejects_write_methods_in_readonly_mode() -> None:
    driver = _FakeDriver()
    broker = RunBroker(driver=driver, owner_key=("s1", "b1"), run_id="r1", tab_id="tab-1", doc_epoch=1, readonly=True)
    for seq, method in enumerate(["node.click", "node.fill", "node.selectValue", "tab.respondDialog", "tab.close"], 1):
        with pytest.raises(BrowserError) as exc:
            await broker.handle_call_frame(
                {"v": PROTOCOL_VERSION, "run": "r1", "seq": seq, "method": method, "handle": None, "args": {}}
            )
        assert exc.value.code == "policy_denied"
    assert driver.calls == []


@pytest.mark.asyncio
async def test_b09_protocol_fail_closed_and_three_state_fields() -> None:
    assert classify_result_field({"x": None}, "x") == ("absent", None)
    assert classify_result_field({}, "x") == ("unknown", None)
    assert classify_result_field({"x": []}, "x") == ("present", [])

    # Duplicate keys rejected.
    with pytest.raises(BrowserError) as exc_dup:
        parse_json_object_strict(b'{"a":1,"a":2}', max_bytes=1024)
    assert exc_dup.value.code == "protocol_error"

    # Oversize frame rejected.
    with pytest.raises(BrowserError) as exc_big:
        parse_json_object_strict(b'{"a":"' + b"x" * 200 + b'"}', max_bytes=64)
    assert exc_big.value.code == "frame_too_large"

    # Missing 'rows' field on queryFields MUST NOT be treated as empty list.
    driver = _FakeDriver()
    driver.next_dom_response = {"ok": True, "value": {"total": 0, "complete": True}}
    broker = RunBroker(driver=driver, owner_key=("s1", "b1"), run_id="r1", tab_id="tab-1", doc_epoch=1)
    with pytest.raises(BrowserError) as exc_missing:
        await broker.handle_call_frame(
            {
                "v": PROTOCOL_VERSION,
                "run": "r1",
                "seq": 1,
                "method": "tab.queryFields",
                "handle": None,
                "args": {"css": ".row", "spec": {"a": "$text"}},
            }
        )
    assert exc_missing.value.code == "protocol_error"


@pytest.mark.asyncio
async def test_stale_handle_revocation_and_doc_epoch_change() -> None:
    driver = _FakeDriver()
    broker = RunBroker(driver=driver, owner_key=("s1", "b1"), run_id="r1", tab_id="tab-1", doc_epoch=1)

    # Foreign handle rejected.
    with pytest.raises(BrowserError) as exc_h:
        await broker.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r1", "seq": 1, "method": "node.text", "handle": 999, "args": {}}
        )
    assert exc_h.value.code == "stale_node"

    # Valid handle issued in epoch 1, then document epoch changes -> doc_changed.
    driver.next_dom_response = {"ok": True, "value": {"handle": 7}}
    res = await broker.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r1", "seq": 2, "method": "tab.one", "handle": None, "args": {"css": "#x"}}
    )
    assert res == {"handle": 7}

    driver.doc_epoch = 2
    with pytest.raises(BrowserError) as exc_doc:
        await broker.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r1", "seq": 3, "method": "node.text", "handle": 7, "args": {}}
        )
    assert exc_doc.value.code == "doc_changed"

    # After revoke, even valid calls fail immediately.
    broker.revoke()
    with pytest.raises(BrowserError) as exc_rev:
        await broker.handle_call_frame(
            {"v": PROTOCOL_VERSION, "run": "r1", "seq": 4, "method": "browser.tabs", "handle": None, "args": {}}
        )
    assert exc_rev.value.code == "cancelled"


@pytest.mark.asyncio
async def test_b08_and_s07_redaction_and_raw_string_fidelity() -> None:
    raw = {
        "url": "https://user:pass@example.com/p?token=TOK123&page=2",
        "password": "SUPER_SECRET_PASSWORD",
        "sku": "SKU\u00a0-042",
        "memory": "24GB  DDR5",
        "emoji": "🚀✨",
        "note": "Bearer abcdefghijklmnopqrstuvwxyz",
    }
    clean = redact_value(raw)
    assert clean["password"] == REDACTED
    assert "SUPER_SECRET_PASSWORD" not in str(clean)
    assert "TOK123" not in clean["url"]
    assert "user:pass" not in clean["url"]
    assert "page=2" in clean["url"]
    assert clean["note"] == REDACTED
    # Non-secret raw text preserved char-for-char (nbsp, double spaces, emoji).
    assert clean["sku"] == "SKU\u00a0-042"
    assert clean["memory"] == "24GB  DDR5"
    assert clean["emoji"] == "🚀✨"
    assert "PW999" not in sanitize_url("http://127.0.0.1/x?password=PW999")


@pytest.mark.asyncio
async def test_b07_atomic_screenshot_cancel_leaves_no_partial_files(tmp_path: Path) -> None:
    shot = ScreenshotOutcome(path="", data=b"\x89PNG\r\n\x1a\n" + b"\x00" * 1024, width=10, height=10)
    saved = await save_screenshot(tmp_path, shot, keep=5)
    assert saved.is_file()
    assert not list(tmp_path.glob("*.part"))

    cancel_dir = tmp_path / "cancel"
    task = asyncio.create_task(save_screenshot(cancel_dir, shot, keep=5))
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    if cancel_dir.exists():
        assert not list(cancel_dir.glob("*.part"))
        assert not list(cancel_dir.glob("shot-*"))


@pytest.mark.asyncio
async def test_b08_url_attributes_sanitized_in_attr_and_query_fields() -> None:
    attr_values: dict[str, str | None] = {
        "href": "https://user:pass@example.com/item?token=CANARY-HREF&product=1",
        "src": "https://example.com/img.png?api_key=CANARY-SRC&v=2",
        "action": "/checkout?token=CANARY-ACT&qty=3",
        "formaction": None,
    }

    class _AttrDriver:
        is_open = True
        is_tainted = False
        exit_confirmed = False

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache()

        async def tab_info(self, tab_id: str) -> TabSummary:
            return TabSummary(tab_id, "https://example.com/", "T", True, 1)

        async def read_tab_title(self, tab_id: str) -> str:
            return "T"

        async def eval_dom_op(self, tab_id: str, **kwargs: Any) -> dict[str, Any]:
            op = kwargs["op"]
            payload = kwargs["payload"]
            if op == "one":
                return {"ok": True, "value": {"handle": 1}}
            if op == "nodeRead":
                name = str(payload["arg"]["name"])
                return {"ok": True, "value": attr_values[name]}
            if op == "queryFields":
                return {
                    "ok": True,
                    "value": {
                        "rows": [
                            {
                                "act": "/checkout?api_key=CANARY-ROW-ACT&qty=3",
                                "link": "https://u:p@example.com/l3-catalog?token=CANARY-ROW-HREF#sku-042",
                                "absent": None,
                                "sku": "SKU\u00a0-042",
                            }
                        ],
                        "total": 1,
                        "complete": True,
                    },
                }
            raise AssertionError(f"Unexpected op: {op}")

    broker = RunBroker(
        driver=_AttrDriver(),  # type: ignore[arg-type]
        owner_key=("s", "b"),
        run_id="r-url",
        tab_id="tab-1",
        doc_epoch=1,
        readonly=True,
    )
    await broker.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r-url", "seq": 1, "method": "tab.one", "handle": None, "args": {"css": "#f"}}
    )
    href = await broker.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r-url", "seq": 2, "method": "node.attr", "handle": 1, "args": {"name": "href"}}
    )
    src = await broker.handle_call_frame(
        {"v": PROTOCOL_VERSION, "run": "r-url", "seq": 3, "method": "node.attr", "handle": 1, "args": {"name": "src"}}
    )
    act = await broker.handle_call_frame(
        {
            "v": PROTOCOL_VERSION,
            "run": "r-url",
            "seq": 4,
            "method": "node.attr",
            "handle": 1,
            "args": {"name": "action"},
        }
    )
    absent = await broker.handle_call_frame(
        {
            "v": PROTOCOL_VERSION,
            "run": "r-url",
            "seq": 5,
            "method": "node.attr",
            "handle": 1,
            "args": {"name": "formaction"},
        }
    )
    assert "CANARY-HREF" not in href and "user:pass" not in href and "product=1" in href
    assert "CANARY-SRC" not in src and "v=2" in src
    assert "CANARY-ACT" not in act and act.startswith("/checkout?") and "qty=3" in act
    assert absent is None

    fields = await broker.handle_call_frame(
        {
            "v": PROTOCOL_VERSION,
            "run": "r-url",
            "seq": 6,
            "method": "tab.queryFields",
            "handle": None,
            "args": {
                "css": "form",
                "spec": {"act": "@action", "link": "a::@href", "absent": "@formaction", "sku": ".sku"},
            },
        }
    )
    row = fields["rows"][0]
    assert "CANARY-ROW-ACT" not in row["act"] and "qty=3" in row["act"]
    assert "CANARY-ROW-HREF" not in row["link"] and "u:p@" not in row["link"] and row["link"].endswith("#sku-042")
    assert row["absent"] is None
    assert row["sku"] == "SKU\u00a0-042"
