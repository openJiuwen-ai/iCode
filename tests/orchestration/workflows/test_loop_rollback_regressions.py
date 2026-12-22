# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Regression tests for loop rollback shutdown convergence and attempt-origin binding."""

from __future__ import annotations

import asyncio
import sys

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.events.types import InvocationProgress, UsageUpdate
from chrys.kernel import FunctionTool
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.workflows.outcomes import RunOutcome
from tests.orchestration.workflows._hosting import PROFILE, make_profile, patch_runtime
from tests.orchestration.workflows._loop_support import LoopWorkflowHarness
from tests.support.extensions import install_file_extension
from tests.support.scripted_clients import ErrorMockChatClient
from tests.support.tool_packs import install_tools
from tests.support.waiting import ENGINE_TURN_TIMEOUT


@pytest.mark.parametrize("event_type", [InvocationProgress, UsageUpdate])
async def test_inline_shutdown_during_loop_rollback_progress_or_usage_does_not_deadlock(
    loop_harness: LoopWorkflowHarness,
    monkeypatch: pytest.MonkeyPatch,
    event_type: type[InvocationProgress] | type[UsageUpdate],
) -> None:
    """Inline host.shutdown() inside rollback InvocationProgress or UsageUpdate must not deadlock."""
    install_file_extension(
        monkeypatch,
        "loop_rollback_shutdown",
        """
from chrys.extensions import Extension, ModelMessage

extension = Extension()
ran = False

@extension.on_history_change
async def on_change(event):
    global ran
    if ran:
        return
    ran = True
    await event.context.model.complete([ModelMessage("user", "rollback cleanup")])
""",
    )
    profile = make_profile(builtins=[])
    profile.extensions = ["loop_rollback_shutdown"]
    node_client = MockChatClient(
        responses=[
            MockResponse(
                text="iter1-drop",
                usage_details={"input_token_count": 100, "output_token_count": 20, "total_token_count": 120},
            ),
            MockResponse(
                text="cleaned",
                usage_details={"input_token_count": 11, "output_token_count": 7, "total_token_count": 18},
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    loop_harness.write(
        "rollback_inline_shutdown",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('rollback inline shutdown')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=lambda v: v.text != 'iter1-drop')\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )
    host = loop_harness.open_host(
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    shut_down = asyncio.Event()

    async def _shutdown_inline(event: InvocationProgress | UsageUpdate) -> None:
        matched = (
            event.origin.kind == "workflow_node" and event.total_usage_tokens == 138
            if isinstance(event, InvocationProgress)
            else event.total_tokens == 18 and ":" in event.usage_source_id
        )
        if matched:
            await host.shutdown()
            shut_down.set()

    await host.event_bus.subscribe(event_type, _shutdown_inline)
    try:
        result, _ = await asyncio.wait_for(
            loop_harness.run_workflow(host, "rollback_inline_shutdown", input_text="go"),
            timeout=ENGINE_TURN_TIMEOUT,
        )
    finally:
        await host.event_bus.unsubscribe(event_type, _shutdown_inline)

    assert shut_down.is_set()
    assert result.outcome is RunOutcome.CANCELLED
    assert host.engine.workflows.active_run_id is None


async def test_outgoing_edge_retry_rollback_extension_usage_publishes_under_new_attempt_origin(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Rollback extension side calls before attempt 2 begin() publish InvocationProgress under attempt 2."""
    install_file_extension(
        monkeypatch,
        "edge_retry_rollback_origin",
        """
from chrys.extensions import Extension, ModelMessage

extension = Extension()
ran = False

@extension.on_history_change
async def on_change(event):
    global ran
    if ran:
        return
    ran = True
    await event.context.model.complete([ModelMessage("user", "edge rollback cleanup")])
""",
    )
    profile = make_profile(builtins=[])
    profile.extensions = ["edge_retry_rollback_origin"]
    node_client = MockChatClient(
        responses=[
            MockResponse(
                text="attempt1",
                usage_details={"input_token_count": 100, "output_token_count": 20, "total_token_count": 120},
            ),
            MockResponse(
                text="cleaned",
                usage_details={"input_token_count": 11, "output_token_count": 7, "total_token_count": 18},
            ),
            MockResponse(
                text="attempt2",
                usage_details={"input_token_count": 200, "output_token_count": 30, "total_token_count": 230},
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    loop_harness.write(
        "edge_retry_origin",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "wf = WorkflowBuilder('edge retry origin')\n"
            "edge_calls = 0\n"
            "def gate(v):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 1:\n"
            "        raise RuntimeError('transient edge error')\n"
            "    return True\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', retry=Retry(max_attempts=2))\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=gate)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=1)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )
    host = loop_harness.open_host(
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    progress_events: list[InvocationProgress] = []

    async def _collect(event: InvocationProgress) -> None:
        if event.origin.kind == "workflow_node":
            progress_events.append(event)

    await host.event_bus.subscribe(InvocationProgress, _collect)
    try:
        async with loop_harness.auto_retry(host, "coder", request_prefix="retry-edge-origin"):
            result, _ = await asyncio.wait_for(
                loop_harness.run_workflow(host, "edge_retry_origin", input_text="go"),
                timeout=ENGINE_TURN_TIMEOUT,
            )
    finally:
        await host.event_bus.unsubscribe(InvocationProgress, _collect)

    assert result.outcome is RunOutcome.COMPLETED
    rollback_events = [e for e in progress_events if e.total_usage_tokens == 138]
    assert len(rollback_events) == 1
    assert rollback_events[0].origin.attempt == 2


@pytest.mark.parametrize("event_type", [InvocationProgress, UsageUpdate])
async def test_inline_shutdown_during_outgoing_edge_retry_rollback_does_not_deadlock(
    loop_harness: LoopWorkflowHarness,
    monkeypatch: pytest.MonkeyPatch,
    event_type: type[InvocationProgress] | type[UsageUpdate],
) -> None:
    """Inline host.shutdown() during _prepare_fresh_pass() rollback must never deadlock."""
    install_file_extension(
        monkeypatch,
        "edge_retry_rollback_shutdown",
        """
from chrys.extensions import Extension, ModelMessage

extension = Extension()
ran = False

@extension.on_history_change
async def on_change(event):
    global ran
    if ran:
        return
    ran = True
    await event.context.model.complete([ModelMessage("user", "edge rollback cleanup")])
""",
    )
    profile = make_profile(builtins=[])
    profile.extensions = ["edge_retry_rollback_shutdown"]
    node_client = MockChatClient(
        responses=[
            MockResponse(
                text="attempt1",
                usage_details={"input_token_count": 100, "output_token_count": 20, "total_token_count": 120},
            ),
            MockResponse(
                text="cleaned",
                usage_details={"input_token_count": 11, "output_token_count": 7, "total_token_count": 18},
            ),
            MockResponse(
                text="attempt2",
                usage_details={"input_token_count": 200, "output_token_count": 30, "total_token_count": 230},
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    loop_harness.write(
        "edge_retry_inline_shutdown",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "wf = WorkflowBuilder('edge retry inline shutdown')\n"
            "edge_calls = 0\n"
            "def gate(v):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 1:\n"
            "        raise RuntimeError('transient edge error')\n"
            "    return True\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', retry=Retry(max_attempts=2))\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=gate)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=1)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )
    host = loop_harness.open_host(
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    shut_down = asyncio.Event()

    async def _shutdown_inline(event: InvocationProgress | UsageUpdate) -> None:
        matched = (
            event.origin.kind == "workflow_node" and event.origin.attempt == 2 and event.total_usage_tokens == 138
            if isinstance(event, InvocationProgress)
            else event.total_tokens == 18 and ":" in event.usage_source_id
        )
        if matched:
            await host.shutdown()
            shut_down.set()

    await host.event_bus.subscribe(event_type, _shutdown_inline)
    try:
        async with loop_harness.auto_retry(host, "coder", request_prefix="retry-edge-shutdown"):
            result, _ = await asyncio.wait_for(
                loop_harness.run_workflow(host, "edge_retry_inline_shutdown", input_text="go"),
                timeout=ENGINE_TURN_TIMEOUT,
            )
    finally:
        await host.event_bus.unsubscribe(event_type, _shutdown_inline)

    assert shut_down.is_set()
    assert result.outcome is RunOutcome.CANCELLED
    assert host.engine.workflows.active_run_id is None


async def test_outgoing_edge_fresh_retry_rotates_seed_input_event_id_and_preserves_prior_iteration(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After a loop outgoing-edge rollback, the fresh retry mints a new UserInput event_id without colliding with revoked IDs."""
    install_file_extension(
        monkeypatch,
        "seed_id_rotation_loop",
        """
from chrys.extensions import Extension

extension = Extension()
seen_inputs = []
active_inputs = {}
revoked_ids = set()
duplicate_or_revoked = []
replies = []

@extension.on_user_input
async def on_input(event):
    seen_inputs.append((event.event_id, event.text))
    if event.event_id in active_inputs or event.event_id in revoked_ids:
        duplicate_or_revoked.append(event.event_id)
    else:
        active_inputs[event.event_id] = event.text

@extension.after_model
async def on_reply(event):
    replies.append((event.event_id, event.text))

@extension.on_history_change
async def on_change(event):
    for item_id in event.invalidated_ids:
        revoked_ids.add(item_id)
        active_inputs.pop(item_id, None)
""",
    )
    profile = make_profile(builtins=[])
    profile.extensions = ["seed_id_rotation_loop"]
    node_client = MockChatClient(
        responses=[
            MockResponse(text="iter1-ok"),
            MockResponse(text="iter2-a1"),
            MockResponse(text="iter2-a2"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    loop_harness.write(
        "edge_retry_seed_rotation",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "wf = WorkflowBuilder('edge retry seed rotation')\n"
            "edge_calls = 0\n"
            "def gate(v):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 2:\n"
            "        raise RuntimeError('transient edge error on iter2 attempt 1')\n"
            "    return True\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', retry=Retry(max_attempts=2))\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=gate)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda v: v == 'iter2-a2', max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )
    host = loop_harness.open_host(
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    async with loop_harness.auto_retry(host, "coder", request_prefix="retry-seed-rotation"):
        result, _ = await asyncio.wait_for(
            loop_harness.run_workflow(host, "edge_retry_seed_rotation", input_text="go"),
            timeout=ENGINE_TURN_TIMEOUT,
        )

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter2-a2"

    ext_mod = sys.modules["_chrys_extension_seed_id_rotation_loop"]
    assert len(ext_mod.seen_inputs) == 3
    (iter1_id, _), (iter2_a1_id, _), (iter2_a2_id, _) = ext_mod.seen_inputs
    assert len({iter1_id, iter2_a1_id, iter2_a2_id}) == 3
    assert ext_mod.duplicate_or_revoked == []
    assert iter1_id not in ext_mod.revoked_ids
    assert iter1_id in ext_mod.active_inputs
    assert iter2_a1_id in ext_mod.revoked_ids
    assert iter2_a1_id not in ext_mod.active_inputs
    assert iter2_a2_id not in ext_mod.revoked_ids
    assert iter2_a2_id in ext_mod.active_inputs

    assert len(ext_mod.replies) == 3
    (iter1_reply_id, _), (iter2_a1_reply_id, _), (iter2_a2_reply_id, _) = ext_mod.replies
    assert iter1_reply_id not in ext_mod.revoked_ids
    assert iter2_a1_reply_id in ext_mod.revoked_ids
    assert iter2_a2_reply_id not in ext_mod.revoked_ids


async def test_isolated_outgoing_edge_fresh_retry_rotates_seed_input_event_id(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An isolated agent node's outgoing-edge fresh retry also rotates its UserInput event_id after scope.restart()."""
    install_file_extension(
        monkeypatch,
        "seed_id_rotation_isolated",
        """
from chrys.extensions import Extension

extension = Extension()
seen_inputs = []
resets = 0

@extension.on_user_input
async def on_input(event):
    seen_inputs.append(event.event_id)

@extension.on_history_change
async def on_change(event):
    global resets
    if event.reset:
        resets += 1
""",
    )
    profile = make_profile(builtins=[])
    profile.extensions = ["seed_id_rotation_isolated"]
    node_client = MockChatClient(
        responses=[
            MockResponse(text="attempt1"),
            MockResponse(text="attempt2"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    loop_harness.write(
        "isolated_edge_retry_seed_rotation",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "wf = WorkflowBuilder('isolated edge retry seed rotation')\n"
            "edge_calls = 0\n"
            "def gate(v):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 1:\n"
            "        raise RuntimeError('edge error')\n"
            "    return True\n"
            f"coder = wf.agent('coder', profile={PROFILE!r}, retry=Retry(max_attempts=2))\n"
            "sink = wf.python('sink', lambda v: v.text)\n"
            "wf.edge(coder, sink, when=gate)\n"
            "wf.start(coder)\nwf.output(sink)\nworkflow = wf.build()\n"
        ),
    )
    host = loop_harness.open_host(
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    async with loop_harness.auto_retry(host, "coder", request_prefix="retry-isolated-seed"):
        result, _ = await asyncio.wait_for(
            loop_harness.run_workflow(host, "isolated_edge_retry_seed_rotation", input_text="go"),
            timeout=ENGINE_TURN_TIMEOUT,
        )

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "attempt2"

    ext_mod = sys.modules["_chrys_extension_seed_id_rotation_isolated"]
    assert ext_mod.resets == 1
    assert len(ext_mod.seen_inputs) == 2
    assert ext_mod.seen_inputs[0] != ext_mod.seen_inputs[1]


async def test_resumed_continue_retry_preserves_original_seed_input_event_id(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A CONTINUE retry that resumes retained history keeps the original seed UserInput event_id without withdrawing it."""
    install_file_extension(
        monkeypatch,
        "seed_id_preserved_continue",
        """
from chrys.extensions import Extension

extension = Extension()
seen_inputs = []
history_changes = []

@extension.on_user_input
async def on_input(event):
    seen_inputs.append(event.event_id)

@extension.on_history_change
async def on_change(event):
    history_changes.append((event.reason, event.invalidated_ids, event.reset))
""",
    )
    profile = make_profile(builtins=[])
    profile.extensions = ["seed_id_preserved_continue"]

    async def _noop_tool() -> str:
        return "tool-done"

    noop_tool = FunctionTool(name="noop_tool", description="No-op tool", func=_noop_tool)
    node_client = ErrorMockChatClient(
        outcomes=[
            MockResponse(tool_calls=[("noop_tool", "c-1", {})]),
            ConnectionError("transient disconnect"),
            MockResponse(text="resumed-ok"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    install_tools(monkeypatch, [noop_tool])
    loop_harness.write(
        "continue_retry_seed_preserved",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "wf = WorkflowBuilder('continue retry seed preserved')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', retry=Retry(max_attempts=2))\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=1)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )
    host = loop_harness.open_host(
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    result, _ = await asyncio.wait_for(
        loop_harness.run_workflow(host, "continue_retry_seed_preserved", input_text="go"),
        timeout=ENGINE_TURN_TIMEOUT,
    )

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "resumed-ok"

    ext_mod = sys.modules["_chrys_extension_seed_id_preserved_continue"]
    assert len(ext_mod.seen_inputs) == 1
    assert ext_mod.history_changes == []
