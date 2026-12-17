# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One registration, independent activations and rollback of partially acquired resources."""

from __future__ import annotations

import asyncio
import sys
from typing import TYPE_CHECKING

import pytest

from chrys.foundation.models.invocations import InvocationOrigin
from chrys.service.extension_runtime import current_extension_scope
from chrys.service.tools.packs import assemble_extensions
from tests.service.extensions._support import extension_build
from tests.support.extensions import install_file_extension

if TYPE_CHECKING:
    from pathlib import Path

_RESOURCE = """from chrys.extensions import Extension, ToolContext
extension = Extension()
closed = []

class Resource:
    def __init__(self, name):
        self.name = name

    async def aclose(self):
        closed.append(self.name)

@extension.runtime
async def create(ctx):
    return Resource(ctx.invocation_id)

@extension.tool
async def inspect_owner(ctx: ToolContext) -> str:
    return ctx.runtime.name
"""


def _child(name: str) -> InvocationOrigin:
    return InvocationOrigin("sub_agent", "session", name, None)


async def test_concurrent_failure_rolls_back_only_its_own_scope(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_file_extension(monkeypatch, "resource", _RESOURCE)
    install_file_extension(
        monkeypatch,
        "guard",
        """import asyncio
from chrys.extensions import Extension
extension = Extension()
ready = asyncio.Barrier(2)

class Guard:
    async def aclose(self):
        pass

@extension.runtime
async def create(ctx):
    await ready.wait()
    if ctx.invocation_id == "bad":
        raise RuntimeError("guard unavailable")
    return Guard()

@extension.before_tool
async def check(call):
    pass
""",
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource", "guard"], taken=[])
    good, bad = (parts.new_scope(list(parts.tools)) for _ in range(2))
    closed = sys.modules["_chrys_extension_resource"].closed
    results = await asyncio.gather(good.activate(_child("good")), bad.activate(_child("bad")), return_exceptions=True)
    assert results[0] == ()
    assert isinstance(results[1], RuntimeError) and "guard unavailable" in str(results[1])
    assert not bad.active
    assert closed == ["bad"]
    with current_extension_scope.set(good):
        assert await parts.tools[0].invoke(arguments={}, skip_parsing=True) == "good"
    await asyncio.gather(good.aclose(), good.aclose(), bad.aclose())
    assert closed == ["bad", "good"]


async def test_cancellation_unwinds_prior_factories(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    install_file_extension(monkeypatch, "resource", _RESOURCE)
    install_file_extension(
        monkeypatch,
        "waiting",
        """import asyncio
from chrys.extensions import Extension
extension = Extension()
entered = asyncio.Event()

@extension.runtime
async def create(ctx):
    entered.set()
    await asyncio.Future()
""",
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource", "waiting"], taken=[])
    scope = parts.new_scope(list(parts.tools))
    task = asyncio.create_task(scope.activate(_child("cancel")))
    await sys.modules["_chrys_extension_waiting"].entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await scope.aclose()
    assert sys.modules["_chrys_extension_resource"].closed == ["cancel"]


async def test_failed_activation_never_changes_shared_tools(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    install_file_extension(
        monkeypatch,
        "resource",
        _RESOURCE.replace(
            "    return Resource(ctx.invocation_id)",
            """    if ctx.invocation_id == "bad":
        return None
    return Resource(ctx.invocation_id)""",
        ),
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource"], taken=[])
    tools = list(parts.tools)
    scope = parts.new_scope(tools)
    (warning,) = await scope.activate(_child("bad"))
    assert warning.code == "extension_unavailable" and "aclose" in warning.message
    assert tools == []
    assert len(parts.tools) == 1 and "resource" in parts.details
    assert await scope.activate(_child("bad")) == ()
    await scope.aclose()


async def test_open_and_close_timeouts_do_not_block_siblings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    install_file_extension(monkeypatch, "resource", _RESOURCE)
    for name in ("opening", "closing"):
        install_file_extension(
            monkeypatch,
            name,
            f"""import asyncio
from chrys.extensions import Extension
extension = Extension()

class Slow:
    async def aclose(self):
        await asyncio.Future()

@extension.runtime(timeout=0.01)
async def create(ctx):
    if {name == "opening"}:
        await asyncio.Future()
    return Slow()
""",
        )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource", "opening", "closing"], taken=[])
    scope = parts.new_scope(list(parts.tools))
    (warning,) = await scope.activate(_child("slow"))
    assert "opening" in warning.message and "TimeoutError" in warning.message
    await scope.aclose()
    assert sys.modules["_chrys_extension_resource"].closed == ["slow"]


async def test_failed_close_blocks_the_same_extension_even_across_an_unused_build(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_file_extension(
        monkeypatch, "resource", _RESOURCE.replace("closed.append(self.name)", "raise RuntimeError('still writing')")
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource"], taken=[])
    first, unused, next_scope = (parts.new_scope(list(parts.tools)) for _ in range(3))
    unused.handoff.previous = first.handoff
    next_scope.handoff.previous = unused.handoff
    await first.activate(_child("first"))
    await unused.aclose()
    await first.aclose()
    (warning,) = await next_scope.activate(_child("second"))
    assert "did not close cleanly" in warning.message
    assert not next_scope.instances
    await next_scope.aclose()


async def test_fresh_generation_projects_tools_from_the_original_registration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_file_extension(
        monkeypatch,
        "resource",
        _RESOURCE.replace(
            "    return Resource(ctx.invocation_id)",
            """    if ctx.invocation_id == "bad":
        raise RuntimeError("offline")
    return Resource(ctx.invocation_id)""",
        ),
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource"], taken=[])
    tools = list(parts.tools)
    scope = parts.new_scope(tools)
    assert await scope.activate(_child("bad"))
    assert tools == []
    await scope.restart()
    assert await scope.activate(_child("ok")) == ()
    assert tools == parts.tools
    await scope.aclose()


async def test_cancelled_restore_rolls_back_the_generation_and_does_not_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.models.invocations import current_invocation_origin
    from chrys.kernel import Message

    install_file_extension(
        monkeypatch,
        "resource",
        _RESOURCE
        + """
import asyncio
entered = asyncio.Event()

@extension.on_history_change
async def restoring(event):
    entered.set()
    await asyncio.Future()
""",
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource"], taken=[])
    scope = parts.new_scope(list(parts.tools))
    origin = _child("restore")
    module = sys.modules["_chrys_extension_resource"]
    with current_invocation_origin.set(origin):
        task = asyncio.create_task(scope.activate(origin, {"messages": [Message("user", ["old"])]}))
        await asyncio.wait_for(module.entered.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not scope.active and not scope.instances
    assert module.closed == ["restore"]
    await scope.aclose()


async def test_checkpoint_cannot_follow_a_different_history(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.kernel import Message

    install_file_extension(
        monkeypatch,
        "resource",
        _RESOURCE.replace(
            "    async def aclose(self):",
            "    def snapshot(self): return self.name.encode()\n    async def aclose(self):",
        ).replace(
            "return Resource(ctx.invocation_id)",
            "return Resource(ctx.snapshot.decode() if ctx.snapshot else ctx.invocation_id)",
        ),
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource"], taken=[])
    first, second = (parts.new_scope(list(parts.tools)) for _ in range(2))
    state = {"messages": [Message("user", ["original"])]}
    await first.activate(_child("first"))
    first.checkpoint(state)
    await first.aclose()
    state["messages"] = [Message("user", ["replacement"])]
    await second.activate(_child("second"), state)
    with current_extension_scope.set(second):
        assert await parts.tools[0].invoke(arguments={}, skip_parsing=True) == "second"
    await second.aclose()


async def test_budget_reset_and_observer_only_restore(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.foundation.models.invocations import current_invocation_origin
    from chrys.kernel import ChatResponse, Message
    from chrys.service import extension_events

    install_file_extension(
        monkeypatch,
        "resource",
        _RESOURCE
        + """
events = []
@extension.on_history_change
async def changed(event):
    events.append((event.reason,event.reset))

@extension.on_user_input
async def seen(event):
    events.append(event.text)
""",
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource"], taken=[])
    scope = parts.new_scope(list(parts.tools))
    origin = _child("events")
    with current_invocation_origin.set(origin):
        await scope.activate(origin)
        events = scope.events
        assert events is not None
        await events.restore({"version": None})
        await events.begin([Message("user", ["a"]), Message("user", ["b"])])
        await events.reply(ChatResponse(messages=[Message("assistant", ["ok"])]))
        events._budget = 0
        await events.input("c", "c", "user", injected=True)
        events._budget = 0
        events.rollback()
        await events.flush_changes()
        with current_invocation_origin.set(InvocationOrigin("side_question", "session", "side", None)):
            await events.input("d", "not accepted", "user", injected=True)
        await events.input("d", "d", "user", injected=True)
    assert sys.modules["_chrys_extension_resource"].events == [("rebuild", True), "a", "b", "c", ("retry", False), "d"]
    assert events._budget <= extension_events._STEP_SECONDS
    await scope.aclose()


async def test_extension_events_activation_boundaries_and_withdraw_clear_attempt_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2-1: Committed prior-iteration IDs and withdrawn IDs must not leak via _attempt into rollback_activation."""
    from chrys.foundation.models.invocations import current_invocation_origin
    from chrys.kernel import ChatResponse, Message

    install_file_extension(
        monkeypatch,
        "resource",
        _RESOURCE
        + """
changes = []
@extension.on_history_change
async def changed(event):
    changes.append((event.reason, tuple(event.invalidated_ids)))
""",
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["resource"], taken=[])
    scope = parts.new_scope(list(parts.tools))
    origin = _child("loop-ext")
    with current_invocation_origin.set(origin):
        await scope.activate(origin)
        events = scope.events
        assert events is not None

        # Iteration 1 emits a reply and commits (end_activation).
        scope.begin_activation()
        await events.begin([Message("user", ["iter-1"])])
        await events.reply(ChatResponse(messages=[Message("assistant", ["ans-1"])]))
        scope.end_activation()

        # Iteration 2 begins and rolls back BEFORE events.begin(): Iteration 1's reply must NOT be invalidated.
        scope.begin_activation()
        await scope.rollback_activation(origin, inputs=("seed-2",))
        assert sys.modules["_chrys_extension_resource"].changes == []

        # Iteration 2 emits a reply, withdraws it, flushes, then rolls back: withdrawn ID must not be re-invalidated.
        from chrys.kernel import Content
        from chrys.service.extension_events import ANSWER_SEGMENT_KEY

        await events.begin([Message("user", ["iter-2"])])
        await events.reply(
            ChatResponse(
                messages=[
                    Message(
                        "assistant",
                        [Content.from_text("ans-2", additional_properties={ANSWER_SEGMENT_KEY: "seg-2"})],
                    )
                ]
            )
        )
        reply_ids = tuple(events._attempt)
        assert len(reply_ids) == 1
        events.withdraw(("seg-2",))
        await events.flush_changes()
        await scope.rollback_activation(origin, inputs=())
        assert sys.modules["_chrys_extension_resource"].changes == [("withdraw", reply_ids)]
    await scope.aclose()
