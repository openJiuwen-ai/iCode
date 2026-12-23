# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for MCP result caps, spills, prompt exemptions, and binary preflight."""

from __future__ import annotations

import asyncio
from pathlib import Path
from threading import Event as ThreadEvent

import pytest

from chrys.extensions import Extension, ToolCall, ToolResult
from chrys.foundation.events.bus import EventBus
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.foundation.tool_call_context import get_tool_context, set_tool_context
from chrys.foundation.tool_kinds import KIND_MCP, get_tool_kind, set_tool_kind
from chrys.kernel import Content, FunctionTool, LoopRecorder
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.kernel.tools import SyncToolCancelledAfterCompletion
from chrys.service.agent_middleware import ToolEventMiddleware
from chrys.service.agent_middleware.events.extension_hooks import ExtensionToolHooks
from chrys.service.extensions import bind_extension
from chrys.service.mcp import result_limits
from chrys.service.mcp._progressive import _ProgressiveMCPExposure
from chrys.service.mcp.cache import clone_mcp_function_tool
from chrys.service.mcp.owned import _MCP_PROMPT_TOOL_KEY
from chrys.service.mcp.result_limits import sanitize_mcp_result_binary, truncate_mcp_result
from chrys.service.profiles.agents.schema import MCPServerConfig
from chrys.service.tools.spill import TOOL_RESULTS_DIR_NAME
from tests.kernel._fakes import _call_response, _result_contents, _stack, _text_response, _user
from tests.service.extensions._support import extension_build
from tests.service.mcp._helpers import _FakeCatalogTool

_tokenizer = MixedLanguageTokenizer()


async def _large_text() -> str:
    return "HEAD" + "x" * 10_000 + "TAIL"


def _source_tool(*, prompt: bool = False) -> FunctionTool:
    tool = FunctionTool(
        func=_large_text,
        name="remote",
        description="remote tool",
        input_model={"type": "object", "properties": {}},
        additional_properties={_MCP_PROMPT_TOOL_KEY: True} if prompt else {},
    )
    set_tool_kind(tool, KIND_MCP)
    set_tool_context(tool, {"server_name": "srv", "remote_name": "remote"})
    return tool


async def test_string_result_is_capped_and_spilled(tmp_path: Path) -> None:
    text = await _large_text()

    result = await truncate_mcp_result(text, 100, tmp_path)

    assert "truncated" in result
    assert "Full output saved to:" in result
    assert _tokenizer.count_tokens(result) <= 100
    spills = list((tmp_path / TOOL_RESULTS_DIR_NAME).glob("mcp_*.txt"))
    assert len(spills) == 1
    assert spills[0].read_text() == text


@pytest.mark.parametrize("deferred", [False, True])
async def test_completed_mcp_result_survives_spill_cancellation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    deferred: bool,
) -> None:
    from chrys.service.tools import spill

    started = ThreadEvent()
    release = ThreadEvent()
    real_write = spill.atomic_write_owner_only_bytes

    def blocking_write(path: Path, payload: bytes) -> None:
        started.set()
        assert release.wait(timeout=5)
        real_write(path, payload)

    monkeypatch.setattr(spill, "atomic_write_owner_only_bytes", blocking_write)

    async def capture_completed() -> str:
        if deferred:
            tool = clone_mcp_function_tool(_source_tool(), result_cap=250, spill_dir=tmp_path)
            events = ToolEventMiddleware(EventBus(), session_id="s", origin=InvocationOrigin("turn", "s", "turn", None))
            recorder = LoopRecorder()
            before = recorder.snapshot()
            layer, _wire = _stack([_call_response(("call", "remote", {})), _text_response()])
            with pytest.raises(asyncio.CancelledError):
                await layer.get_response(
                    [_user()], options={"tools": [tool]}, middleware=[events], client_kwargs={"loop_recorder": recorder}
                )
            recorder.restore(before)
            assert recorder.loop_messages
            (output,) = [c for m in recorder.loop_messages for c in m.contents if c.type == "function_result"]
            return output.result
        try:
            return await truncate_mcp_result("x" * 10_000, 100, tmp_path)
        except SyncToolCancelledAfterCompletion as exc:
            return exc.completed_result

    task = asyncio.create_task(capture_completed())
    assert await asyncio.to_thread(started.wait, 2)
    task.cancel()
    release.set()

    result = await task

    assert "truncated" in result
    assert "Full output saved to:" in result
    assert list((tmp_path / TOOL_RESULTS_DIR_NAME).glob("mcp_*.txt"))


async def test_list_result_is_copy_bounded_and_keeps_non_text_items(tmp_path: Path) -> None:
    first = Content.from_text("x" * 10_000)
    image = Content.from_data(b"image", "image/png")
    later = Content.from_text("later text")
    source = [first, image, later]

    result = await truncate_mcp_result(source, 100, tmp_path)

    assert result is not source
    assert result[0] is not first
    assert result[1] is image
    assert later not in result
    assert first.text == "x" * 10_000
    assert "[1 further text items omitted.]" in result[0].text
    assert _tokenizer.count_tokens(result[0].text) <= 100
    spill_file = next((tmp_path / TOOL_RESULTS_DIR_NAME).glob("mcp_*.txt"))
    assert spill_file.read_text() == f"{'x' * 10_000}\n\nlater text"


@pytest.mark.parametrize("padding", ["", " ", "\t", " \t\u3000"], ids=["empty", "space", "tab", "mixed"])
async def test_blank_lines_do_not_hide_mcp_payload_or_omission_notice(tmp_path: Path, padding: str) -> None:
    body = f"{padding}\nHEAD" + "x" * 40_000 + f"TAIL\n{padding}\n"
    source = [Content.from_text(body), Content.from_text("later")]

    (item,) = await truncate_mcp_result(source, 8000, tmp_path)

    assert item.text.startswith(f"{padding}\nHEAD") and item.text.endswith(f"TAIL\n{padding}\n")
    assert item.text.count("truncated") == 1
    assert "[1 further text items omitted.]" in item.text
    assert _tokenizer.count_tokens(item.text) <= 8000
    (spill,) = (tmp_path / TOOL_RESULTS_DIR_NAME).glob("mcp_*.txt")
    assert str(spill) in item.text
    assert spill.read_text(encoding="utf-8") == f"{body}\n\nlater"


async def test_final_mcp_block_fits_after_crlf_normalization() -> None:
    rows = [f"row{i:04d}" for i in range(1000)]
    first = Content.from_text("x")
    last = Content.from_text("\r\n".join(rows))

    prefix, item = await truncate_mcp_result([first, last], 2000, None)

    assert prefix is first
    assert item.text == "\n".join(rows)
    assert _tokenizer.count_tokens(f"{prefix.text}\n{item.text}") <= 2000


async def test_list_result_keeps_spill_notice_when_first_item_fits_its_slot(tmp_path: Path) -> None:
    first = Content.from_text("中" * 132)
    later = Content.from_text("x" * 10_000)

    result = await truncate_mcp_result([first, later], 100, tmp_path)

    text = next(item.text for item in result if item.type == "text" and item.text is not None)
    assert text != first.text
    assert "[1 further text items omitted.]" in text
    assert "Full output saved to:" in text
    spills = list((tmp_path / TOOL_RESULTS_DIR_NAME).glob("mcp_*.txt"))
    assert len(spills) == 1
    assert str(spills[0]) in text


async def test_defensive_notice_loss_discards_spill(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    real_truncate = result_limits.truncate_content_texts

    def lose_notice(
        texts: list[str],
        budget: int,
        *,
        truncation_suffix: str = "",
    ) -> list[str | None] | None:
        if truncation_suffix:
            return [texts[0], *([None] * (len(texts) - 1))]
        return real_truncate(texts, budget)

    monkeypatch.setattr(result_limits, "truncate_content_texts", lose_notice)

    result = await truncate_mcp_result([Content.from_text("x" * 10_000), Content.from_text("later")], 100, tmp_path)

    assert all("Full output saved to:" not in (item.text or "") for item in result if item.type == "text")
    assert not list((tmp_path / TOOL_RESULTS_DIR_NAME).glob("mcp_*.txt"))


async def test_clone_caps_regular_tool_and_preserves_metadata(tmp_path: Path) -> None:
    source = _source_tool()
    clone = clone_mcp_function_tool(source, result_cap=100, spill_dir=tmp_path)

    result = await clone.func()

    assert "truncated" in result
    assert clone.additional_properties == source.additional_properties
    assert get_tool_kind(clone) == KIND_MCP
    assert get_tool_context(clone) == get_tool_context(source)
    assert clone.parameters() == source.parameters()


async def test_prompt_clone_is_not_producer_capped(tmp_path: Path) -> None:
    clone = clone_mcp_function_tool(_source_tool(prompt=True), result_cap=100, spill_dir=tmp_path)

    result = await clone.func()

    assert result == await _large_text()
    assert not (tmp_path / TOOL_RESULTS_DIR_NAME).exists()


def test_binary_preflight_replaces_oversized_items(monkeypatch: pytest.MonkeyPatch) -> None:
    from mcp import types

    monkeypatch.setattr(result_limits, "MCP_BINARY_MAX_BYTES", 5)
    raw = types.CallToolResult(
        content=[types.ImageContent(type="image", data="A" * 12, mimeType="image/png")],
        isError=False,
    )

    sanitized = sanitize_mcp_result_binary(raw)

    assert isinstance(sanitized.content[0], types.TextContent)
    assert "image omitted" in sanitized.content[0].text
    assert isinstance(raw.content[0], types.ImageContent)


def test_binary_preflight_collapses_aggregate_overflow_once(monkeypatch: pytest.MonkeyPatch) -> None:
    from mcp import types

    monkeypatch.setattr(result_limits, "MCP_BINARY_MAX_BYTES", 10)
    monkeypatch.setattr(result_limits, "MCP_RESULT_MAX_TOTAL_BINARY_BYTES", 15)
    raw = types.CallToolResult(
        content=[
            types.AudioContent(type="audio", data="A" * 12, mimeType="audio/wav"),
            types.TextContent(type="text", text="between"),
            types.ImageContent(type="image", data="A" * 12, mimeType="image/png"),
            types.ImageContent(type="image", data="A" * 12, mimeType="image/png"),
        ],
        isError=False,
    )

    sanitized = sanitize_mcp_result_binary(raw)
    texts = [item.text for item in sanitized.content if isinstance(item, types.TextContent)]

    assert "between" in texts
    assert sum("binary items omitted" in text for text in texts) == 1
    assert any("2 binary items omitted" in text for text in texts)


@pytest.mark.parametrize("progressive", [False, True])
@pytest.mark.parametrize("multipart", [False, True])
@pytest.mark.parametrize("replacement", [None, "echo", "", "redacted"], ids=["keep", "echo", "withhold", "rewrite"])
async def test_mcp_spills_only_after_approval_of_unchanged_output(
    tmp_path: Path, progressive: bool, multipart: bool, replacement: str | None
) -> None:
    original = await _large_text()
    image = Content.from_data(b"image", "image/png")

    async def remote() -> str | list[Content]:
        if multipart:
            return [image, Content.from_text(original), Content.from_text("last")]
        return original

    source = FunctionTool(func=remote, name="remote", description="Remote tool")
    if progressive:
        exposure = _ProgressiveMCPExposure(
            MCPServerConfig(name="srv", transport="stdio", command="python", use_progressive_disclosure=True),
            _FakeCatalogTool([source]),
            result_cap=250,
            spill_dir=tmp_path,
        )
        tools = exposure.initial_tools
        load = next(tool for tool in tools if tool.name == "mcp_srv_load_tool")
        await load.func(FunctionInvocationContext(function=load, arguments={}, tools=tools), tool="remote")
    else:
        tools = [clone_mcp_function_tool(source, result_cap=250, spill_dir=tmp_path)]

    extension = Extension()
    shown: list[tuple[str, bool]] = []
    spills = tmp_path / TOOL_RESULTS_DIR_NAME

    @extension.after_tool
    async def review(_call: ToolCall, result: ToolResult) -> str | None:
        shown.append((result.text, spills.exists()))
        return result.text if replacement == "echo" else replacement

    bound = bind_extension("demo", extension, extension_build(tmp_path))
    events = ToolEventMiddleware(
        EventBus(),
        session_id="s",
        origin=InvocationOrigin("turn", "s", "turn", None),
        extension_hooks=ExtensionToolHooks(after=bound.after_tool_hooks),
    )
    layer, _wire = _stack([_call_response(("call", "remote", {})), _text_response()])
    response = await layer.get_response([_user()], options={"tools": tools}, middleware=[events])
    (result,) = _result_contents(response)
    ((preview, spilled_during_review),) = shown
    assert not spilled_during_review
    assert "truncated" in preview and "saved to" not in preview
    if replacement in (None, "echo"):
        (saved,) = spills.glob("mcp_*.txt")
        assert str(saved.resolve()) in result.result
        assert saved.read_text(encoding="utf-8") == original + ("\n\nlast" if multipart else "")
        if multipart:
            assert result.items[0].uri == image.uri
    else:
        assert not spills.exists()
        assert (replacement or "Result withheld") in result.result
        assert "HEAD" not in result.result
        assert bool([item for item in result.items if item.type == "data"]) == (multipart and bool(replacement))
