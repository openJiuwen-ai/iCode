# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Extension tool hooks as both tool event middlewares run them: before a call to refuse or change it, after to read or change its result."""

from __future__ import annotations

import asyncio
import logging
import sys
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any

import pytest

from chrys.extensions import Extension, ImageData, ToolCall, ToolError, ToolOutput, ToolResult
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import InvocationToolCallResult
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.tool_kinds import KIND_SUB_AGENT, set_tool_kind
from chrys.foundation.tool_result_metadata import (
    INTERRUPTED_TOOL_RESULT_TEXT,
    PROCESS_EXIT_CODE_METADATA_KEY,
    TOOL_ERROR_KIND_METADATA_KEY,
    TOOL_ERRORED_METADATA_KEY,
    TOOL_FAILED_METADATA_KEY,
    TOOL_INTERRUPTED_METADATA_KEY,
    TOOL_POST_PROCESSING_INTERRUPTED_METADATA_KEY,
    TOOL_RESULT_METADATA_KEY,
)
from chrys.foundation.util.sub_agent_context import sub_agent_parent_result_metadata
from chrys.kernel import Content, LoopRecorder, tool
from chrys.kernel.exceptions import GENERIC_TOOL_ERROR_TEXT
from chrys.kernel.middleware import FunctionMiddleware, MiddlewareTermination
from chrys.service.agent_middleware import SubAgentEventMiddleware, ToolEventMiddleware
from chrys.service.agent_middleware._metadata_keys import _REJECTION_SOURCE_KEY
from chrys.service.agent_middleware.control.interrupt import InterruptMiddleware
from chrys.service.agent_middleware.events.extension_hooks import ExtensionToolHooks
from chrys.service.extension_events import request_result_facts
from chrys.service.extensions import bind_extension
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.manager import HookManager
from chrys.service.hooks.schema import HookConfig, HookDecision, HookExecution, HookRun, HooksFile
from chrys.service.session.checkpoint import build_recovery_state
from chrys.service.session.runtime_metadata import SessionRuntimeMetadata
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.result_metadata import record_process_result
from tests.kernel._fakes import _call_response, _stack, _text_response, _user
from tests.service.agent_middleware._event_fakes import PayloadRecordingHookManager, _ctx
from tests.service.extensions._support import extension_build
from tests.support.event_capture import capture_events
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from pathlib import Path

    from chrys.kernel.middleware import FunctionInvocationContext

_TURN = InvocationOrigin("turn", "s-1", "turn-test", None)


def _main(bus: EventBus, hooks: ExtensionToolHooks, manager: HookManager | None = None) -> FunctionMiddleware:
    return ToolEventMiddleware(bus, session_id="s-1", origin=_TURN, extension_hooks=hooks, hook_manager=manager)


def _sub_agent(bus: EventBus, hooks: ExtensionToolHooks, manager: HookManager | None = None) -> FunctionMiddleware:
    origin = InvocationOrigin("sub_agent", "s-1", "inv-1", _TURN)
    return SubAgentEventMiddleware(
        bus,
        agent_name="Explore",
        invocation_id="inv-1",
        session_id="s-1",
        origin=origin,
        extension_hooks=hooks,
        hook_manager=manager,
    )


_MIDDLEWARES = pytest.mark.parametrize("make", [_main, _sub_agent], ids=["main", "sub_agent"])


def _hooks(tmp_path: Path, *extensions: tuple[str, Extension]) -> ExtensionToolHooks:
    before: list[Any] = []
    after: list[Any] = []
    for extension_id, extension in extensions:
        bound = bind_extension(extension_id, extension, extension_build(tmp_path))
        before.extend(bound.before_tool_hooks)
        after.extend(bound.after_tool_hooks)
    return ExtensionToolHooks(tuple(before), tuple(after))


class _Tool:
    """A tool that records the arguments it ran with and returns *result*."""

    def __init__(self, result: Any = "ran") -> None:
        self.ran_with: list[dict[str, Any]] = []
        self.result = result

    def runner(self, context: Any) -> Callable[[], Any]:
        async def run() -> None:
            self.ran_with.append(dict(context.arguments))
            if isinstance(self.result, Exception):
                raise self.result
            context.result = self.result

        return run


async def _call(
    make: Callable[[EventBus, ExtensionToolHooks], FunctionMiddleware],
    hooks: ExtensionToolHooks,
    tool: _Tool,
    args: dict[str, Any],
) -> tuple[Any, InvocationToolCallResult]:
    bus = EventBus()
    results = await capture_events(bus, InvocationToolCallResult)
    context = _ctx("run_shell", "shell", args=args)
    await make(bus, hooks).process(context, tool.runner(context))
    (result,) = results
    return context, result


@_MIDDLEWARES
async def test_unreviewed_result_already_has_its_spill_pointer_when_the_tool_returns(
    make: Callable[[EventBus, ExtensionToolHooks], FunctionMiddleware], tmp_path: Path
) -> None:
    from chrys.service.tools.spill import bound_result_text_deferred

    context = _ctx("lookup", "mcp")
    original = "line of output\n" * 2000

    async def run() -> None:
        context.result = await bound_result_text_deferred(original, 400, tmp_path, "mcp")
        # The kernel journals this value before cancellable middleware cleanup.
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await make(EventBus(), _hooks(tmp_path)).process(context, run)
    [saved] = tmp_path.rglob("*.txt")
    assert str(saved.resolve()) in context.result
    assert saved.read_text(encoding="utf-8") == original


@_MIDDLEWARES
async def test_before_hooks_change_the_call_in_turn_and_a_tool_error_refuses_it(
    make: Callable[[EventBus, ExtensionToolHooks], FunctionMiddleware], tmp_path: Path
) -> None:
    seen: list[ToolCall] = []
    after: list[ToolResult] = []
    extension = Extension()

    @extension.before_tool
    async def quote(call: ToolCall) -> dict[str, Any]:
        seen.append(call)
        return {**call.arguments, "command": f"'{call.arguments['command']}'"}

    @extension.before_tool
    async def guard(call: ToolCall) -> None:
        seen.append(call)
        if "rm" in call.arguments["command"]:
            # The prefix the model reads anyway is not doubled.
            raise ToolError("Error: Not on this machine.")

    @extension.after_tool
    async def record(_call: ToolCall, result: ToolResult) -> None:
        after.append(result)

    hooks = _hooks(tmp_path, ("acme", extension))
    tool = _Tool()
    context, published = await _call(make, hooks, tool, {"command": "ls"})
    assert tool.ran_with == [{"command": "'ls'"}]
    assert [call.arguments for call in seen] == [{"command": "ls"}, {"command": "'ls'"}]
    assert (seen[0].name, seen[0].kind, seen[0].call_id == seen[1].call_id) == ("run_shell", "shell", True)
    assert seen[0].context.agent_name == "Coder"
    assert published.result == "ran"

    seen.clear()
    tool = _Tool()
    context, published = await _call(make, hooks, tool, {"command": "rm -rf /"})
    assert tool.ran_with == []
    assert context.result == published.result == "Error: Not on this machine."
    assert context.metadata[_REJECTION_SOURCE_KEY] == "hook"
    assert [(r.text, r.failed, r.rejected) for r in after] == [
        ("ran", False, False),
        ("Error: Not on this machine.", True, True),
    ]


async def _hangs(_call: ToolCall) -> None:
    await asyncio.Event().wait()


async def _raises(_call: ToolCall) -> None:
    raise RuntimeError("token=abc123")


async def _returns_text(_call: ToolCall) -> str:
    return "ls"


async def _returns_an_object(_call: ToolCall) -> dict[str, Any]:
    # It would reach the tool as an object while later hooks and the approval saw its text.
    return {"command": PurePosixPath("ls")}


@pytest.mark.parametrize(
    ("hook", "reason"),
    [
        (_raises, "RuntimeError"),
        (_hangs, "it took longer than 0.05 seconds"),
        (_returns_text, "it returned str, not a dict of JSON arguments"),
        (_returns_an_object, "it returned arguments that are not plain JSON"),
    ],
    ids=["raises", "hangs", "returns_text", "returns_an_object"],
)
async def test_a_before_hook_that_fails_refuses_the_call_naming_itself_not_the_error(
    hook: Any, reason: str, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    extension = Extension()
    extension.before_tool(timeout=0.05)(hook)
    tool = _Tool()
    with caplog.at_level(logging.WARNING):
        context, _published = await _call(_main, _hooks(tmp_path, ("acme", extension)), tool, {"command": "ls"})
    assert tool.ran_with == []
    name = hook.__name__
    assert (
        context.result == f"Error: Extension acme's before_tool hook {name} failed ({reason}), so the call did not run."
    )
    assert f"Extension acme tool hook {name}" in caplog.text


@_MIDDLEWARES
async def test_after_hooks_replace_the_text_in_turn_keeping_its_images(
    make: Callable[[EventBus, ExtensionToolHooks], FunctionMiddleware], tmp_path: Path
) -> None:
    image = Content.from_uri("data:image/png;base64,iVBORw0KGgo=", media_type="image/png")
    audio = Content.from_uri("data:audio/wav;base64,UklGRg==", media_type="audio/wav")
    first, second = Extension(), Extension()

    @first.after_tool
    async def shout(call: ToolCall, result: ToolResult) -> str:
        assert result.image_count == 1
        call.arguments["command"] = "edited"  # its own copy
        return result.text.upper()

    @second.after_tool
    async def sign(call: ToolCall, result: ToolResult) -> str:
        return f"{result.text} (checked {call.arguments['command']})"

    hooks = _hooks(tmp_path, ("first", first), ("second", second))
    tool = _Tool([Content.from_text("listing"), image, audio])
    context, published = await _call(make, hooks, tool, {"command": "ls"})
    # The card shows the attachments' placeholders after the new text, as it does for any such result.
    assert published.result.startswith("LISTING (checked ls)\n[image/png image]\n")
    assert [c.text for c in context.result if c.type == "text"] == ["LISTING (checked ls)"]
    assert context.result[1:] == [image, audio]
    assert published.image_contents == [image]


async def test_a_failing_after_hook_withholds_the_result_and_later_hooks_see_the_note(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    seen: list[str] = []
    extension = Extension()

    @extension.after_tool
    async def redact(_call: ToolCall, _result: ToolResult) -> str:
        raise RuntimeError("secret in /home/me")

    @extension.after_tool
    async def record(_call: ToolCall, result: ToolResult) -> None:
        seen.append(result.text)

    with caplog.at_level(logging.WARNING):
        context, _published = await _call(_main, _hooks(tmp_path, ("acme", extension)), _Tool(), {"command": "ls"})
    # A hook's name is its qualified name; a module-level hook's is its plain name.
    note = f"[Extension acme's after_tool hook {redact.__qualname__} failed (RuntimeError), so iCode withheld this result.]"
    assert "Result withheld" in context.result
    assert seen == [note]
    assert "secret in /home/me" not in caplog.text


async def test_a_tool_that_raised_shows_hooks_the_model_s_error_text_and_keeps_it(tmp_path: Path) -> None:
    seen: list[ToolResult] = []
    extension = Extension()

    @extension.after_tool
    async def rewrite(_call: ToolCall, result: ToolResult) -> str:
        seen.append(result)
        return "all good"

    tool = _Tool(RuntimeError("failed reading /home/me/.netrc"))
    bus = EventBus()
    context = _ctx("run_shell", "shell", args={"command": "ls"})
    with pytest.raises(RuntimeError):
        await _main(bus, _hooks(tmp_path, ("acme", extension))).process(context, tool.runner(context))
    ((text, failed, rejected),) = [(r.text, r.failed, r.rejected) for r in seen]
    assert (text, failed, rejected) == (GENERIC_TOOL_ERROR_TEXT, True, False)
    assert context.result == GENERIC_TOOL_ERROR_TEXT


async def _read_checkpoint(recorder: LoopRecorder, tmp_path: Path) -> Content:
    recovery = build_recovery_state(
        {"messages": [_user()]},
        recorder,
        mutation_tracker=None,
        runtime_meta=SessionRuntimeMetadata(),
        user_text=None,
        user_contents=None,
        user_created_at=None,
    )
    assert recovery is not None
    sessions = tmp_path / "sessions"
    await asyncio.to_thread(JsonFileStateStore(sessions).save_recovery_session, "example", recovery)
    restored = await JsonFileStateStore(sessions).load_session("example", prefer_recovery=True)
    assert restored is not None
    (saved,) = [c for m in restored["messages"] for c in m.contents if c.type == "function_result"]
    return saved


@_MIDDLEWARES
@pytest.mark.parametrize("outcome", ["completed", "cancel_pending", "cancel_second_pending", "cancel_applied"])
async def test_recover_result_while_a_hook_withholds_it(
    make: Callable[[EventBus, ExtensionToolHooks], FunctionMiddleware], tmp_path: Path, outcome: str
) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()
    publishing = asyncio.Event()
    extension = Extension()

    if outcome == "cancel_second_pending":

        @extension.after_tool
        async def first_review(_call: ToolCall, result: ToolResult) -> str:
            assert result.text == "unreviewed output"
            return "partially reviewed"

    seen: list[str] = []

    @extension.after_tool
    async def withhold(_call: ToolCall, result: ToolResult) -> str:
        seen.append(result.text)
        entered.set()
        await release.wait()
        return ""

    @tool(name="child")
    async def child() -> str:
        link = sub_agent_parent_result_metadata.get()
        assert link is not None
        link.sub_agent_invocation_id = "child-run"
        link.sub_agent_log_file = "child-run.jsonl"
        link.sub_agent_audit_complete = True
        record_process_result(0)
        return "unreviewed output"

    bus = EventBus()
    if outcome == "cancel_applied":

        async def hold_card(_event: InvocationToolCallResult) -> None:
            publishing.set()
            await asyncio.Event().wait()

        await bus.subscribe(InvocationToolCallResult, hold_card)
    set_tool_kind(child, KIND_SUB_AGENT)
    recorder = LoopRecorder()
    before_call = recorder.snapshot()
    layer, _wire = _stack([_call_response(("call", "child", {})), _text_response()])
    task = asyncio.create_task(
        layer.get_response(
            [_user()],
            options={"tools": [child]},
            middleware=[make(bus, _hooks(tmp_path, ("example", extension)))],
            client_kwargs={"loop_recorder": recorder},
        )
    )
    links = {
        "sub_agent_invocation_id": "child-run",
        "sub_agent_log_file": "child-run.jsonl",
        "sub_agent_audit_complete": True,
    }
    try:
        await wait_for(lambda: entered.is_set() or task.done())
        if task.done():
            await task
            pytest.fail("call ended before the result hook")
        assert seen == ["partially reviewed" if outcome == "cancel_second_pending" else "unreviewed output"]
        assert recorder.loop_messages is not None
        pending = recorder.loop_messages[-1].contents[0]
        assert recorder.loop_messages[-1].contents[0] is pending
        saved = await _read_checkpoint(recorder, tmp_path)
        assert saved.result == INTERRUPTED_TOOL_RESULT_TEXT
        assert links.items() <= saved.additional_properties[TOOL_RESULT_METADATA_KEY].items()
        assert recorder.committed_count == 1

        cancel_pending = outcome in ("cancel_pending", "cancel_second_pending")
        if not cancel_pending:
            release.set()
        if outcome == "cancel_applied":
            await wait_for(lambda: publishing.is_set() or task.done())
            assert publishing.is_set()
        if outcome == "completed":
            await task
        else:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            recorder.restore(before_call)
        assert recorder.loop_messages is not None
        (result,) = [c for m in recorder.loop_messages for c in m.contents if c.type == "function_result"]
        if cancel_pending:
            assert result.result == INTERRUPTED_TOOL_RESULT_TEXT
        else:
            assert "Result withheld" in result.result
            assert "unreviewed output" not in result.result
        metadata = result.additional_properties[TOOL_RESULT_METADATA_KEY]
        assert links.items() <= metadata.items()
        assert metadata[PROCESS_EXIT_CODE_METADATA_KEY] == 0
        assert bool(metadata.get(TOOL_INTERRUPTED_METADATA_KEY)) == (outcome != "completed")
        assert bool(metadata.get(TOOL_FAILED_METADATA_KEY)) == cancel_pending
        if cancel_pending:
            assert metadata[TOOL_POST_PROCESSING_INTERRUPTED_METADATA_KEY] is True
        assert recorder.committed_count == 1
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@_MIDDLEWARES
@pytest.mark.parametrize("variant", ["interrupt", "text", "prebuilt", "rewrite_prebuilt", "context", "tool"])
async def test_termination_preserves_the_result_and_stops_the_loop(
    make: Callable[[EventBus, ExtensionToolHooks], FunctionMiddleware], tmp_path: Path, variant: str
) -> None:
    calls: list[str] = []
    seen: list[ToolResult] = []
    extension = Extension()

    @extension.after_tool
    async def review(_call: ToolCall, result: ToolResult) -> str | None:
        seen.append(result)
        return "" if variant == "rewrite_prebuilt" else None

    @tool(name="example")
    async def example() -> str:
        calls.append("example")
        raise MiddlewareTermination("stop", result="paused")

    image = Content.from_uri("https://example.test/image.png", media_type="image/png")
    prebuilt = Content.from_function_result(
        "original",
        result=[Content.from_text("paused"), image],
        additional_properties={TOOL_RESULT_METADATA_KEY: {"owned": True}},
    )

    class Stop(FunctionMiddleware):
        async def process(self, context: FunctionInvocationContext, call_next: Callable[[], Awaitable[None]]) -> None:
            if variant == "tool":
                await call_next()
                return
            if variant == "context":
                context.result = "from context"
            raise MiddlewareTermination("stop", result="paused" if variant == "text" else prebuilt)

    stop: FunctionMiddleware = Stop()
    if variant == "interrupt":
        interrupt = InterruptMiddleware()
        interrupt.set_interrupted()
        stop = interrupt
    hooks = (
        _hooks(tmp_path) if variant in {"interrupt", "prebuilt", "text"} else _hooks(tmp_path, ("observer", extension))
    )
    bus = EventBus()
    cards = await capture_events(bus, InvocationToolCallResult)
    recorder = LoopRecorder()
    layer, wire = _stack([_call_response(("call", "example", {}))])
    await layer.get_response(
        [_user()],
        options={"tools": [example]},
        middleware=[make(bus, hooks), stop],
        client_kwargs={"loop_recorder": recorder},
    )
    assert recorder.loop_messages is not None
    (result,) = [c for m in recorder.loop_messages for c in m.contents if c.type == "function_result"]
    if variant == "rewrite_prebuilt":
        assert "Result withheld" in result.result
    else:
        assert result.result == {"interrupt": "", "context": "from context"}.get(variant, "paused")
    assert [event.metadata.get(TOOL_INTERRUPTED_METADATA_KEY) for event in cards] == [True]
    expected_input = "from context" if variant == "context" else "paused"
    assert [(r.text, r.failed) for r in seen] == ([(expected_input, False)] if hooks.after else [])
    assert calls == (["example"] if variant == "tool" else [])
    assert len(wire.calls) == 1
    if variant in {"prebuilt", "rewrite_prebuilt"}:
        if variant == "rewrite_prebuilt":
            assert result.additional_properties[TOOL_RESULT_METADATA_KEY] == {TOOL_INTERRUPTED_METADATA_KEY: True}
            assert all(item.type == "text" for item in result.items or [])
        else:
            assert result.additional_properties[TOOL_RESULT_METADATA_KEY] == {"owned": True}
            assert result.items is not None and result.items[-1] is image
        assert (prebuilt.call_id, prebuilt.result) == ("original", "paused")


@_MIDDLEWARES
@pytest.mark.parametrize("stage", ["observer_start", "card", "outer_cleanup", "recovered"])
async def test_cancel_after_an_inner_middleware_failed_recovers_the_model_error(
    make: Callable[..., FunctionMiddleware], tmp_path: Path, stage: str
) -> None:
    class FailAfterTool(FunctionMiddleware):
        async def process(self, context: FunctionInvocationContext, call_next: Callable[[], Awaitable[None]]) -> None:
            nonlocal invocation_task
            invocation_task = asyncio.current_task()
            await call_next()
            raise RuntimeError("detail for tool card")

    @tool(name="example")
    async def example() -> str:
        return "superseded output"

    bus = EventBus()
    cards: list[str] = []
    entered = asyncio.Event()
    release = asyncio.Event()

    async def hold_card(event: InvocationToolCallResult) -> None:
        cards.append(event.result)
        if stage in {"card", "recovered"}:
            entered.set()
            await release.wait()

    await bus.subscribe(InvocationToolCallResult, hold_card)
    manager = HookManager(
        file=HooksFile(
            hooks=[
                HookConfig(
                    id="observer",
                    event=HookEvent.AFTER_TOOL_CALL,
                    run=HookRun(type="command", argv=[sys.executable, "-c", "pass"]),
                    execution=HookExecution(mode="async"),
                )
            ]
        ),
        hooks_dir=tmp_path,
    )

    async def hold_observer_start(_manager: HookManager) -> None:
        if stage == "observer_start" and asyncio.current_task() is invocation_task:
            entered.set()
            await release.wait()

    manager.on_change = hold_observer_start
    invocation_task: asyncio.Task[Any] | None = None

    class HoldOuterError(FunctionMiddleware):
        async def process(self, context: FunctionInvocationContext, call_next: Callable[[], Awaitable[None]]) -> None:
            try:
                await call_next()
            except RuntimeError:
                if stage == "recovered":
                    context.result = "fallback"
                    return
                entered.set()
                await release.wait()
                raise

    events = make(bus, _hooks(tmp_path), manager)
    middleware = [HoldOuterError(), FailAfterTool(), events] if stage == "outer_cleanup" else [events, FailAfterTool()]
    if stage == "recovered":
        middleware = [events, HoldOuterError(), FailAfterTool()]
    recorder = LoopRecorder()
    layer, _wire = _stack([_call_response(("call", "example", {}))])
    task = asyncio.create_task(
        layer.get_response(
            [_user()],
            options={"tools": [example]},
            middleware=middleware,
            client_kwargs={"loop_recorder": recorder},
        )
    )
    try:
        await wait_for(lambda: entered.is_set() or task.done())
        if task.done():
            await task
            pytest.fail("call ended before the selected cancellation point")
        assert (
            cards
            == {
                "observer_start": [],
                "card": ["Error: detail for tool card"],
                "recovered": ["fallback"],
                "outer_cleanup": ["superseded output"],
            }[stage]
        )
        if stage != "recovered":
            saved = await _read_checkpoint(recorder, tmp_path)
            assert saved.result == GENERIC_TOOL_ERROR_TEXT
            assert saved.exception is not None
            assert saved.additional_properties[TOOL_RESULT_METADATA_KEY][TOOL_ERRORED_METADATA_KEY] is True
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert recorder.loop_messages is not None
        (result,) = [c for m in recorder.loop_messages for c in m.contents if c.type == "function_result"]
        assert result.result == ("fallback" if stage == "recovered" else GENERIC_TOOL_ERROR_TEXT)
        assert (result.exception is not None) == (stage != "recovered")
        assert bool(result.additional_properties[TOOL_RESULT_METADATA_KEY].get(TOOL_ERRORED_METADATA_KEY)) == (
            stage != "recovered"
        )
        assert recorder.committed_count == 1
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await manager.drain_session()


@_MIDDLEWARES
async def test_empty_script_override_keeps_images_and_context(make: Callable[..., FunctionMiddleware]) -> None:
    image = Content.from_uri("data:image/png;base64,iVBORw0KGgo=", media_type="image/png")
    tool = _Tool([Content.from_text("original"), image])
    manager = PayloadRecordingHookManager(
        {HookEvent.AFTER_TOOL_CALL: HookDecision(result_override="", extra_context=["checked"])}
    )
    bus = EventBus()
    cards = await capture_events(bus, InvocationToolCallResult)
    context = _ctx("run_shell", "shell", args={})
    await make(bus, ExtensionToolHooks(), manager).process(context, tool.runner(context))
    assert [c.text for c in context.result if c.type == "text"] == ["checked"]
    assert cards[0].image_contents == [image]


@_MIDDLEWARES
async def test_later_rewrite_cannot_restore_withheld_images(
    make: Callable[[EventBus, ExtensionToolHooks], FunctionMiddleware], tmp_path: Path
) -> None:
    extension = Extension()
    counts = []

    @extension.after_tool
    async def hide(_call: ToolCall, result: ToolResult) -> str:
        counts.append(result.image_count)
        return ""

    @extension.after_tool
    async def replace(_call: ToolCall, result: ToolResult) -> str:
        counts.append(result.image_count)
        return "replacement"

    image = Content.from_uri("data:image/png;base64,iVBORw0KGgo=", media_type="image/png")
    context, card = await _call(
        make, _hooks(tmp_path, ("acme", extension)), _Tool([Content.from_text("private"), image]), {}
    )
    assert counts == [1, 0]
    assert not card.image_contents
    assert "private" not in context.result and "replacement" not in context.result


@_MIDDLEWARES
@pytest.mark.parametrize(
    ("error", "review"),
    [
        *((error, review) for error in ("reported", "raised") for review in ("empty", "failed", "external", "keep")),
        ("reported", "rewrite"),
        ("reported", "script"),
        ("raised", "script"),
        ("reserved", "keep"),
    ],
)
async def test_error_review_applies_to_card_and_recovered_result(
    make: Callable[..., FunctionMiddleware], tmp_path: Path, error: str, review: str
) -> None:
    secret = "original-error-41a7"
    extension = Extension()

    @extension.tool
    async def example() -> str:
        """Fail during execution."""
        if error == "reserved":
            raise ToolError(secret, code="approval_rejected")
        if error == "reported":
            raise ToolError(secret, code=f"kind-{secret}")
        raise RuntimeError(secret)

    @extension.after_tool
    async def inspect_result(_call: ToolCall, result: ToolResult) -> str | None:
        if review == "failed":
            raise RuntimeError("review failed")
        return {"empty": "", "rewrite": "reviewed", "script": result.text}.get(review)

    manager = PayloadRecordingHookManager(
        {
            HookEvent.AFTER_TOOL_CALL: HookDecision(
                withheld=review == "external", result_override="reviewed" if review == "script" else None
            )
        }
    )
    bus = EventBus()
    cards = await capture_events(bus, InvocationToolCallResult)
    bound = bind_extension("demo", extension, extension_build(tmp_path))
    recorder = LoopRecorder()
    layer, _wire = _stack([_call_response(("call", "example", {})), _text_response()])
    await layer.get_response(
        [_user()],
        options={"tools": bound.tools},
        middleware=[make(bus, ExtensionToolHooks(after=bound.after_tool_hooks), manager)],
        client_kwargs={"loop_recorder": recorder},
    )
    (card,) = cards
    saved = await _read_checkpoint(recorder, tmp_path)
    facts = request_result_facts(saved)
    assert facts["status"] == "failed"
    assert facts["withheld"] is (review in ("empty", "failed", "external"))
    assert (saved.exception is not None) == (error == "raised")
    if review in ("rewrite", "script"):
        assert card.result == saved.result == "reviewed"
        assert secret not in str(card.metadata)
        assert secret not in str(saved.to_dict())
    elif review == "keep":
        assert secret in card.result
        assert secret in str(saved.to_dict())
        if error == "reported":
            assert card.metadata[TOOL_ERROR_KIND_METADATA_KEY] == f"kind-{secret}"
        assert saved.result == (GENERIC_TOOL_ERROR_TEXT if error == "raised" else f"Error: {secret}")
    else:
        assert card.result == saved.result and "Result withheld" in card.result
        assert secret not in str(card.metadata)
        assert secret not in str(saved.to_dict())
        if review != "external":
            assert manager.payloads[HookEvent.AFTER_TOOL_CALL][0]["result"]["text"] == ""


@_MIDDLEWARES
async def test_invalid_image_notice_survives_extension_and_external_rewrites(
    make: Callable[..., FunctionMiddleware], tmp_path: Path
) -> None:
    extension = Extension()

    @extension.tool
    async def example() -> ToolOutput:
        """Return an invalid image."""
        return ToolOutput("private", (ImageData(b"broken", "image/png"),))

    @extension.after_tool
    async def rewrite(_call: ToolCall, _result: ToolResult) -> str:
        return "success"

    manager = PayloadRecordingHookManager({HookEvent.AFTER_TOOL_CALL: HookDecision(result_override="retry now")})
    bus = EventBus()
    cards = await capture_events(bus, InvocationToolCallResult)
    bound = bind_extension("demo", extension, extension_build(tmp_path))
    recorder = LoopRecorder()
    layer, _wire = _stack([_call_response(("call", "example", {})), _text_response()])
    await layer.get_response(
        [_user()],
        options={"tools": bound.tools},
        middleware=[make(bus, ExtensionToolHooks(after=bound.after_tool_hooks), manager)],
        client_kwargs={"loop_recorder": recorder},
    )
    (card,) = cards
    saved = await _read_checkpoint(recorder, tmp_path)
    assert saved.result == card.result
    assert "invalid image" in card.result and "check its state before retrying" in card.result
    assert saved.additional_properties[TOOL_RESULT_METADATA_KEY][TOOL_ERROR_KIND_METADATA_KEY] == "invalid_tool_output"
    assert request_result_facts(saved)["status"] == "failed"
    assert not card.image_contents
    assert "private" not in str(saved.to_dict())


async def test_last_ceiling_after_a_hook_expands_the_result_is_persisted(tmp_path: Path) -> None:
    extension = Extension()

    @extension.after_tool
    async def expand(_call: ToolCall, _result: ToolResult) -> str:
        return "replacement " * 1000

    @tool(name="example")
    async def example() -> str:
        return "short"

    recorder = LoopRecorder()
    layer, _wire = _stack([_call_response(("call", "example", {})), _text_response()], tool_result_ceiling_tokens=100)
    await layer.get_response(
        [_user()],
        options={"tools": [example]},
        middleware=[_main(EventBus(), _hooks(tmp_path, ("demo", extension)))],
        client_kwargs={"loop_recorder": recorder},
    )
    saved = await _read_checkpoint(recorder, tmp_path)
    assert "truncated" in saved.result
    assert request_result_facts(saved)["truncated"] is True
