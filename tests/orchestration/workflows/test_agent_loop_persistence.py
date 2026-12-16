# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Persistence parity, O(1) sliced archives, usage/context read-back, legacy compat, file rollback, and fork tests."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.app.tui.widgets.chat.agent_transcript_surface import (
    TranscriptAssistantOp,
    TranscriptToolResultOp,
    TranscriptToolStartOp,
    TranscriptUserOp,
)
from chrys.app.tui.widgets.workflow.projector import WorkflowProjector
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    Event,
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationMessage,
    InvocationStarted,
    InvocationToolCallResult,
    InvocationToolCallStart,
    WorkflowNodeStateChanged,
    WorkflowRollbackRequest,
    WorkflowRollbackResult,
    WorkflowRunStarted,
)
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform.files import atomic_write_owner_only_text
from chrys.kernel import Content, FunctionTool, Message, UsageDetails
from chrys.orchestration.engine.state.active_session import ActiveSession
from chrys.orchestration.engine.state.current_agent import CurrentAgent
from chrys.orchestration.engine.usage import UsagePublisher
from chrys.orchestration.workflows.agent_archive import AgentNodeArchive
from chrys.orchestration.workflows.agent_node import WorkflowAgentShell
from chrys.orchestration.workflows.agent_node_build import AgentNodeResources
from chrys.service.agent_middleware.reminders.archive_pointer import ArchivePointerSource
from chrys.service.approval.policy import ApprovalMode
from chrys.service.context.compaction import UnifiedContextStrategy
from chrys.service.context.compaction.scoped import ScopedGroup
from chrys.service.context.compaction.spill import (
    SpillQuota,
    workflow_dropped_turn_relative_path,
    write_spill_batch,
)
from chrys.service.context.middleware.usage import UsageTrackingMiddleware
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.session.persistence import SessionPersistence
from chrys.service.session.sub_agent_logs import MAX_SUB_AGENT_AUDIT_BYTES
from chrys.service.state.store import JsonFileStateStore, SessionForkError
from chrys.service.workflows.admission import AgentBinding
from chrys.service.workflows.layout import run_dir
from chrys.service.workflows.outcomes import RunOutcome
from chrys.service.workflows.store import NODE_RECORD_SESSION, RunSpec, WorkflowRunStore, node_value_path
from chrys.service.workflows.transcript import read_node_transcript, read_node_usage
from tests.orchestration.workflows._hosting import (
    PROFILE,
    confirm,
    make_host,
    make_profile,
    make_workdir,
    patch_runtime,
    run,
    write_workflow,
)
from tests.service.workflows.test_store import header
from tests.support.tool_packs import install_tools
from tests.support.waiting import ENGINE_TURN_TIMEOUT


async def test_loop_agent_fifteen_iterations_reusing_call_id_keeps_o1_archives_and_live_replay_parity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-PERSIST-01 & TC-PERSIST-02 (E-E1 / E-E2): 15-iteration loop with reused provider call_id has O(1) archives and live/replay parity."""
    iterations = 15
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    async def _step_tool(step_no: int) -> str:
        return f"tool-out-for-iter-{step_no}"

    step_tool = FunctionTool(name="step_tool", description="Record step", func=_step_tool)
    responses: list[MockResponse] = []
    for i in range(1, iterations + 1):
        # Deliberately reuse the EXACT SAME provider call_id across every single iteration!
        responses.append(MockResponse(tool_calls=[("step_tool", "shared-provider-call-id", {"step_no": i})]))
        responses.append(MockResponse(text=f"final-answer-{i}"))

    node_client = MockChatClient(responses=responses)
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    install_tools(monkeypatch, [step_tool])

    write_workflow(
        project,
        "fifteen_iters",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def advance(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return f'prompt-{step + 1}:{value.text}'\n"
            "wf = WorkflowBuilder('fifteen iters')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    adv = scope.python('adv', advance)\n"
            "    scope.edge(coder, adv)\n"
            "    return coder, adv\n"
            f"loop = wf.loop('L', body=body, until=lambda _v: step >= {iterations}, max_iterations={iterations})\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    projector = WorkflowProjector()
    workflow_events: list[Event] = []
    activation_to_invocation: dict[str, str] = {}

    async def _feed_projector(event: Event) -> None:
        workflow_events.append(event)
        if isinstance(event, WorkflowNodeStateChanged) and event.invocation_id:
            activation_to_invocation[event.activation_id] = event.invocation_id
        if isinstance(event, (WorkflowRunStarted, WorkflowNodeStateChanged)):
            projector.record(event)
        elif (
            isinstance(
                event,
                (
                    InvocationStarted,
                    InvocationToolCallStart,
                    InvocationToolCallResult,
                    InvocationContentDelta,
                    InvocationContentFinished,
                    InvocationMessage,
                ),
            )
            and event.origin.root.kind == "workflow_node"
        ):
            projector.record_invocation(event)

    for ev_type in (
        WorkflowRunStarted,
        WorkflowNodeStateChanged,
        InvocationStarted,
        InvocationToolCallStart,
        InvocationToolCallResult,
        InvocationContentDelta,
        InvocationContentFinished,
        InvocationMessage,
    ):
        await host.event_bus.subscribe(ev_type, _feed_projector)

    try:
        await confirm(host, "fifteen_iters")
        result, _events = await asyncio.wait_for(
            run(host, "fifteen_iters", input_text="prompt-1:seed"), timeout=ENGINE_TURN_TIMEOUT * 2
        )
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        for ev_type in (
            WorkflowRunStarted,
            WorkflowNodeStateChanged,
            InvocationStarted,
            InvocationToolCallStart,
            InvocationToolCallResult,
            InvocationContentDelta,
            InvocationContentFinished,
            InvocationMessage,
        ):
            await host.event_bus.unsubscribe(ev_type, _feed_projector)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    directory = run_dir(session_dir, result.run_id)
    assert projector.current is not None

    archive_sizes: list[int] = []
    for i in range(1, iterations + 1):
        act_id = f"coder@iter#{i}"
        archive_file = node_value_path(directory, act_id, 1, NODE_RECORD_SESSION)
        size = archive_file.stat().st_size
        archive_sizes.append(size)
        assert size < MAX_SUB_AGENT_AUDIT_BYTES

        transcript = read_node_transcript(directory, act_id, 1)
        assert transcript is not None
        assert transcript.context_mode == "loop"
        assert transcript.turn_index == i - 1
        assert transcript.inherited_from_activation == ("" if i == 1 else f"coder@iter#{i - 1}")

        # Verify sliced archive messages: strictly this iteration's prompt, tool call, tool result, and final answer.
        msgs = transcript.replay.messages
        user_texts = [c["text"] for m in msgs if m["role"] == "user" for c in m["contents"] if c.get("type") == "text"]
        tool_names = [
            c["name"]
            for m in msgs
            if m["role"] == "assistant"
            for c in m["contents"]
            if c.get("type") == "function_call"
        ]
        tool_results = [
            str(c["result"])
            for m in msgs
            if m["role"] == "tool"
            for c in m["contents"]
            if c.get("type") == "function_result"
        ]
        answer_texts = [
            c["text"] for m in msgs if m["role"] == "assistant" for c in m["contents"] if c.get("type") == "text"
        ]
        assert len(user_texts) == 1 and f"prompt-{i}:" in user_texts[0]
        assert tool_names == ["step_tool"]
        assert tool_results == [f"tool-out-for-iter-{i}"]
        assert answer_texts == [f"final-answer-{i}"]

        # Verify 1:1 parity with live WorkflowProjector journal for this activation.
        inv_id = activation_to_invocation[act_id]
        journal = projector.current.journals.get((inv_id, 1))
        assert journal is not None, f"Missing live journal for {act_id} ({inv_id})"
        ops = journal.operations
        live_users = [op.text for op in ops if isinstance(op, TranscriptUserOp)]
        live_tools = [op.tool_name for op in ops if isinstance(op, TranscriptToolStartOp)]
        live_results = [op.result for op in ops if isinstance(op, TranscriptToolResultOp)]
        live_answers = [op.text for op in ops if isinstance(op, TranscriptAssistantOp) and not op.final and op.text]
        assert len(live_users) == 1 and f"prompt-{i}:" in live_users[0]
        assert live_tools == ["step_tool"]
        assert live_results == [f"tool-out-for-iter-{i}"]
        assert live_answers == [f"final-answer-{i}"]

    # O(1) archive growth check: iter 15 archive is not linearly inflated by prior 14 iterations!
    assert archive_sizes[-1] < archive_sizes[0] * 2


async def test_archive_persists_window_context_tokens_separately_from_billed_usage_and_reflects_compaction_drop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-PERSIST-03 (P2-B): Archive context_tokens records window occupancy (not billed total) and drops after folding."""
    # Part 1: Real archive read-back when use_local_context_estimate=True (billed=42, window=91+11=102).
    import chrys.orchestration.workflows.agent_node_build as agent_node_build_module

    bus = EventBus()
    session = ActiveSession(
        persistence=SessionPersistence(None, bus), workspace_plan=None, approval_mode=ApprovalMode.BYPASS
    )
    session.session_id = "session-usage"
    publisher = UsagePublisher(bus=bus, session=session, current=CurrentAgent())
    model = ModelProfile(
        id="model", name="model", provider="mock", model_id="mock", stream=False, max_context_tokens=4096
    )
    run_directory = tmp_path / "run-usage"
    store = WorkflowRunStore.open(
        spec=RunSpec(manifest={}, environment={}, resolved_nodes=()),
        input_text="hi",
        run_dir=run_directory,
        header=header(),
        source=b"",
    )
    archive = AgentNodeArchive(
        store, activation_id="coder@iter#1", invocation_id="node-run-usage", profile_name="Coder"
    )
    fake_client = MockChatClient(responses=[MockResponse(text="ok")])
    with monkeypatch.context() as mp:
        mp.setattr(
            agent_node_build_module,
            "create_client",
            create_autospec(agent_node_build_module.create_client, return_value=fake_client),
        )
        install_tools(mp)
        shell = WorkflowAgentShell(
            binding=AgentBinding("coder", AgentProfile(name="Coder"), model, ""),
            node_id="coder",
            invocation_id="node-run-usage",
            archive=archive,
            resources=AgentNodeResources(
                bus=bus,
                session_id="session-usage",
                session_dir=tmp_path,
                approval_anchor="Anchor",
                usage_publisher=publisher,
                workspace=Workspace.from_cwd(str(tmp_path)),
                settings=Settings(),
                approval_mode=lambda: ApprovalMode.BYPASS,
                allow_git_writes=lambda: True,
                approval_judge_for=lambda _model: None,
                hook_manager=None,
                mutation_tracker=None,
                mutation_coordinator=None,
                spill_quota=None,
                background_tasks=None,
                allow_user_interaction=False,
                mcp_cache=None,
                agent_registry=None,
                model_registry=None,
            ),
        )
        strategy = create_autospec(UnifiedContextStrategy, instance=True)
        strategy.calibration_ratio = 1.0
        strategy.system_overhead_tokens = 0
        strategy.calibration_initialized = True
        middleware = UsageTrackingMiddleware(on_usage=shell._on_usage, compaction_strategy=strategy)
        try:
            await shell.open("hi", attempt=1)
            middleware._fire_callback(
                {"total_token_count": 42, "input_token_count": 31, "output_token_count": 11},
                use_local_context_estimate=True,
                context_input_tokens=91,
            )
            await publisher.drain()
            await shell._save_transcript(status="completed", error="")
        finally:
            await shell.close()
            await store.close()
            await publisher.settle()

    persisted_transcript = read_node_transcript(run_directory, "coder@iter#1", 1)
    persisted_usage = read_node_usage(run_directory, "coder@iter#1", 1)
    assert persisted_transcript is not None and persisted_usage is not None
    # P2-B: Archive context_tokens records window occupancy (102), while billed usage stays raw (42)!
    assert persisted_transcript.context_tokens == 102
    assert persisted_usage.usage_tokens == 42

    # Part 2: Real 3-iteration loop with compress_context drop reflected in archived context_tokens.
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(
        responses=[
            MockResponse(text="iter1-text", usage_details=UsageDetails(input_token_count=300, output_token_count=20)),
            MockResponse(text="iter2-text", usage_details=UsageDetails(input_token_count=900, output_token_count=20)),
            MockResponse(
                tool_calls=[("compress_context", "c-f", {"marker_id": "turn_2", "summary": "Short summary."})],
                usage_details=UsageDetails(input_token_count=950, output_token_count=20),
            ),
            MockResponse(
                text="iter3-after-fold", usage_details=UsageDetails(input_token_count=250, output_token_count=20)
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    write_workflow(
        project,
        "usage_drop",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def stop(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 3\n"
            "wf = WorkflowBuilder('usage drop')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )
    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "usage_drop")
        res, _ = await asyncio.wait_for(run(host, "usage_drop", input_text="go"), timeout=ENGINE_TURN_TIMEOUT)
        assert host.workflow_session_dir is not None
        wf_dir = run_dir(host.workflow_session_dir, res.run_id)
    finally:
        await host.shutdown()

    assert res.outcome is RunOutcome.COMPLETED
    # Verify compress_context actually succeeded and rewrote visible history on the next model call!
    post_fold_msgs = node_client.call_history[3][0]
    fold_tool_results = [
        str(c.result) for m in post_fold_msgs if m.role == "tool" for c in m.contents if c.type == "function_result"
    ]
    assert fold_tool_results and not any(r.startswith("Error:") for r in fold_tool_results)
    assert any("Short summary." in m.text for m in post_fold_msgs)
    assert not any(m.role == "assistant" and "iter1-text" in m.text for m in post_fold_msgs)
    assert not any(m.role == "assistant" and "iter2-text" in m.text for m in post_fold_msgs)
    # Verify incremental per-iteration usage, tool counts, and context_tokens drop.
    t1 = read_node_transcript(wf_dir, "coder@iter#1", 1)
    t2 = read_node_transcript(wf_dir, "coder@iter#2", 1)
    t3 = read_node_transcript(wf_dir, "coder@iter#3", 1)
    u1 = read_node_usage(wf_dir, "coder@iter#1", 1)
    u2 = read_node_usage(wf_dir, "coder@iter#2", 1)
    u3 = read_node_usage(wf_dir, "coder@iter#3", 1)
    assert t1 is not None and t2 is not None and t3 is not None
    assert u1 is not None and u2 is not None and u3 is not None
    assert (u1.usage_tokens, u2.usage_tokens, u3.usage_tokens) == (320, 920, 970 + 270)
    assert (u1.tool_calls, u2.tool_calls, u3.tool_calls) == (0, 0, 1)
    assert t1.context_tokens == 320
    assert t2.context_tokens == 920
    assert t3.context_tokens == 270 < t2.context_tokens


async def test_legacy_archive_compat_file_rollback_and_session_fork_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-PERSIST-04 (E-E4 / E-E5 / E-E6): Legacy archive compat, file rollback on loop edits, and session fork isolation."""
    # 1. Legacy archive JSON lacking context_mode / turn_index / inherited_from_activation reads cleanly with defaults.
    legacy_dir = tmp_path / "legacy-run"
    legacy_path = node_value_path(legacy_dir, "old@iter#1", 1, NODE_RECORD_SESSION)
    legacy_path.parent.mkdir(parents=True, exist_ok=True)
    legacy_payload = {
        "meta": {
            "schema_version": 1,
            "record_type": "workflow_node_session",
            "runner": "kernel",
            "activation_id": "old@iter#1",
            "attempt": 1,
            "invocation_id": "inv-old",
            "agent_display_name": "Old",
            "status": "completed",
            "last_error": "",
            "tool_call_count": 0,
            "total_tokens": 55,
            "total_usage_tokens": 55,
            "usage_unreported_attempts": 0,
        },
        "state": {"messages": [{"role": "user", "contents": [{"type": "text", "text": "old"}]}]},
    }
    atomic_write_owner_only_text(legacy_path, json.dumps(legacy_payload))
    loaded_legacy = read_node_transcript(legacy_dir, "old@iter#1", 1)
    assert loaded_legacy is not None
    assert loaded_legacy.context_mode == "isolated"
    assert loaded_legacy.turn_index is None
    assert loaded_legacy.inherited_from_activation == ""
    assert loaded_legacy.context_tokens == 55

    # 2. File rollback on a workflow run where a context_mode='loop' node writes a file across 2 iterations.
    project = make_workdir(tmp_path)
    target = project / "workspace_file.txt"
    target.write_text("original-content", encoding="utf-8")
    loop_writer = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[("write_file", "w1", {"path": str(target), "content": "iter1-edit", "overwrite": True})]
            ),
            MockResponse(text="edited-1"),
            MockResponse(
                tool_calls=[("write_file", "w2", {"path": str(target), "content": "iter2-edit", "overwrite": True})]
            ),
            MockResponse(text="edited-2"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), loop_writer], builtin_tools=True)
    write_workflow(
        project,
        "loop_write",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def stop(v):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 2\n"
            "wf = WorkflowBuilder('loop write')\n"
            "def body(scope):\n"
            f"    writer = scope.agent('writer', profile={PROFILE!r}, context_mode='loop')\n"
            "    return writer, writer\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )
    host = make_host(tmp_path, project=project, profiles=[make_profile(builtins=["filesystem.write"])])
    rb_results: list[WorkflowRollbackResult] = []

    async def _on_rb(event: WorkflowRollbackResult) -> None:
        rb_results.append(event)

    await host.event_bus.subscribe(WorkflowRollbackResult, _on_rb)
    try:
        await confirm(host, "loop_write")
        run_res, _ = await asyncio.wait_for(run(host, "loop_write", input_text="edit"), timeout=ENGINE_TURN_TIMEOUT)
        assert run_res.outcome is RunOutcome.COMPLETED
        assert target.read_text(encoding="utf-8") == "iter2-edit"
        wf_session_id = host.workflow_session_id
        # Preview + confirm rollback restores the workspace file to its pre-run state!
        await host.event_bus.publish(
            WorkflowRollbackRequest(session_id=wf_session_id, run_id=run_res.run_id, request_id="rb-prev")
        )
        preview = rb_results[-1]
        assert not preview.error and preview.paths == (str(target),)
        await host.event_bus.publish(
            WorkflowRollbackRequest(
                session_id=wf_session_id, run_id=run_res.run_id, request_id="rb-apply", token=preview.token
            )
        )
        applied = rb_results[-1]
        assert applied.applied and not applied.error
        assert target.read_text(encoding="utf-8") == "original-content"

        # 3a. Forking a workflow session is rejected cleanly with SessionForkError.
        store = JsonFileStateStore(tmp_path / "sessions")
        with pytest.raises(SessionForkError, match="Only Chat sessions can be forked"):
            store.fork_session(wf_session_id)
    finally:
        await host.event_bus.unsubscribe(WorkflowRollbackResult, _on_rb)
        await host.shutdown()

    # 3b. Forking a chat session carrying a compactions/workflows/ spill subtree copies it independently and retargets pointers.
    fork_store = JsonFileStateStore(tmp_path / "fork-sessions")
    parent_id = "chat-with-wf-spills"
    await fork_store.save_session(parent_id, {"messages": [], "compressed_msgs": []})
    parent_dir = fork_store.session_dir(parent_id)
    quota = SpillQuota()
    rel_dir = workflow_dropped_turn_relative_path("run-xyz", "coder_scope1", 1)
    group = ScopedGroup(
        "c-1",
        "tool_call",
        (
            Message("assistant", [Content.from_function_call("c-1", "read_file", arguments="{}")]),
            Message("tool", [Content.from_function_result("c-1", result="archived-body")]),
        ),
        True,
    )
    write_spill_batch(
        parent_dir,
        quota,
        [group],
        record_dir=rel_dir,
        absolute_turn=1,
        round_number=1,
        session_id=parent_id,
    )
    catalog_rel = rel_dir.parent / "catalog.jsonl"
    parent_pointer = ArchivePointerSource(
        enabled=True,
        session_root=parent_dir,
        file_read_available=True,
        spill_quota=quota,
        catalog_relative_path=catalog_rel,
    )
    parent_pointer.capture_live()
    parent_text = parent_pointer.current_text()
    assert parent_text is not None

    fork_id = fork_store.fork_session(parent_id)
    fork_dir = fork_store.session_dir(fork_id)
    assert (fork_dir / catalog_rel).is_file()
    fork_pointer = ArchivePointerSource(
        enabled=True,
        session_root=fork_dir,
        file_read_available=True,
        spill_quota=quota,
        catalog_relative_path=catalog_rel,
    )
    retargeted = fork_pointer.retarget(parent_text)
    assert retargeted is not None
    assert fork_dir.resolve(strict=False).as_posix() in retargeted
    assert parent_dir.resolve(strict=False).as_posix() not in retargeted
