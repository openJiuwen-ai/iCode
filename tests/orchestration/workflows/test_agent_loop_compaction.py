# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Compaction, Phase 4 archive auto-approval, overflow handling, mixed backends, and Responses store=true tests."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import psutil
import pytest

import chrys.orchestration.workflows.loop_session as loop_session_module
import chrys.service.acp_client.client as acp_client_module
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    WorkflowNodeRetryRequest,
    WorkflowNodeStateChanged,
)
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.kernel import FunctionTool, Message, UsageDetails
from chrys.service.acp_client.spawn import AcpSpawnResult
from chrys.service.acp_client.spec import AcpAgentSpec
from chrys.service.approval.policy import ApprovalMode
from chrys.service.context.compaction.spill import WORKFLOWS_DIR_NAME
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.schema import (
    AcpAgentConfig,
    AgentProfile,
    ApprovalConfig,
    CompactionConfig,
    ToolsConfig,
)
from chrys.service.profiles.models.schema import API_STYLE_RESPONSES, ModelProfile
from chrys.service.workflows.layout import run_dir
from chrys.service.workflows.outcomes import RunOutcome
from chrys.service.workflows.transcript import read_node_transcript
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
from tests.support.acp_fixtures import STUB_SCRIPT
from tests.support.phase4_stubs import StubLastWordsGenerator
from tests.support.tool_packs import install_tools
from tests.support.waiting import ENGINE_TURN_TIMEOUT


def _call_messages(entry: tuple[list[Message], Any]) -> list[Message]:
    return entry[0]


def _user_texts(entry: tuple[list[Message], Any]) -> list[str]:
    return [message.text for message in _call_messages(entry) if message.role == "user"]


def _assistant_texts(entry: tuple[list[Message], Any]) -> list[str]:
    return [message.text for message in _call_messages(entry) if message.role == "assistant"]


async def test_loop_mixed_kernel_loop_isolated_and_acp_nodes_keep_independent_lifecycles(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-LOOP-02 (E-B1): A(loop) -> B(isolated) -> C(ACP, isolated) cooperate across 2 iterations."""
    project = make_workdir(tmp_path)
    kernel_profile = make_profile(builtins=[])
    acp_profile = AgentProfile(
        name="ExternalAcp",
        acp=AcpAgentConfig(
            command=sys.executable,
            args=[str(STUB_SCRIPT)],
            env={"CHRYS_ACP_STUB_SCENARIO": "happy"},
            idle_timeout_seconds=0,
        ),
    )

    client_a = MockChatClient(responses=[MockResponse(text="A1"), MockResponse(text="A2")])
    client_b1 = MockChatClient(responses=[MockResponse(text="B1")])
    client_b2 = MockChatClient(responses=[MockResponse(text="B2")])
    # Build order: main session, A(iter1, reused), B(iter1), B(iter2). C uses ACP subprocesses.
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client_a, client_b1, client_b2])

    spawned_pids: list[psutil.Process] = []
    original_spawn = acp_client_module.spawn_acp_process

    async def _track_spawn(spec: AcpAgentSpec) -> AcpSpawnResult:
        res = await original_spawn(spec)
        spawned_pids.append(psutil.Process(res.process.pid))
        return res

    monkeypatch.setattr(
        acp_client_module, "spawn_acp_process", create_autospec(original_spawn, side_effect=_track_spawn)
    )

    write_workflow(
        project,
        "mixed_acp_loop",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 2\n"
            "wf = WorkflowBuilder('mixed acp loop')\n"
            "def body(scope):\n"
            f"    a = scope.agent('a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    b = scope.agent('b', profile={PROFILE!r}, context_mode='isolated')\n"
            "    c = scope.agent('c', profile='ExternalAcp')\n"
            "    scope.chain(a, b, c)\n"
            "    return a, c\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[kernel_profile, acp_profile])
    try:
        await confirm(host, "mixed_acp_loop")
        result, _events = await asyncio.wait_for(
            run(host, "mixed_acp_loop", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    # A kept Iter 1 history into Iter 2.
    assert len(client_a.call_history) == 2
    assert "A1" in _assistant_texts(client_a.call_history[1])
    # B stayed isolated on Iter 2.
    assert len(client_b2.call_history) == 1
    assert "B1" not in _assistant_texts(client_b2.call_history[0])
    # C spawned a fresh ACP process per iteration and reaped both on exit.
    assert len(spawned_pids) == 2
    for proc in spawned_pids:
        assert not proc.is_running() or proc.status() == psutil.STATUS_ZOMBIE


async def test_loop_agent_lazy_open_when_iter1_skipped_and_zero_build_when_all_skipped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-LOOP-03 (E-B4): Skipped Iter 1 opens lazily on Iter 2; skipping all iterations builds 0 times."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    coder_client = MockChatClient(responses=[MockResponse(text="coded-2"), MockResponse(text="coded-3")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), coder_client])

    build_calls: list[str] = []
    orig_build = loop_session_module.build_kernel_node

    async def _track_build(*args: Any, **kwargs: Any) -> Any:
        build_calls.append(str(kwargs.get("node_id", "")))
        return await orig_build(*args, **kwargs)

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _track_build)

    # Case 1: Iter 1 skipped, Iter 2 & Iter 3 execute coder.
    write_workflow(
        project,
        "skip_iter1",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "round_no = 0\n"
            "def gate(value):\n"
            "    global round_no\n"
            "    round_no += 1\n"
            "    return f'r{round_no}:{value.text}'\n"
            "def run_coder(value):\n"
            "    return round_no >= 2\n"
            "wf = WorkflowBuilder('skip iter1')\n"
            "def body(scope):\n"
            "    g = scope.python('gate', gate)\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    bypass = scope.python('bypass', lambda v: f'bypass:{v.text}')\n"
            "    out = scope.python('out', lambda v: v)\n"
            "    scope.switch(g, cases=[(run_coder, coder)], default=bypass)\n"
            "    scope.join([coder, bypass], out)\n"
            "    return g, out\n"
            "loop = wf.loop('L', body=body, until=lambda _v: round_no >= 3, max_iterations=4)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    # Case 2: All iterations skip coder.
    write_workflow(
        project,
        "skip_all",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "round_no = 0\n"
            "def gate(value):\n"
            "    global round_no\n"
            "    round_no += 1\n"
            "    return f'r{round_no}'\n"
            "wf = WorkflowBuilder('skip all')\n"
            "def body(scope):\n"
            "    g = scope.python('gate', gate)\n"
            f"    coder = scope.agent('never_coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    bypass = scope.python('bypass', lambda v: f'skip:{v.text}')\n"
            "    out = scope.python('out', lambda v: v)\n"
            "    scope.switch(g, cases=[(lambda _v: False, coder)], default=bypass)\n"
            "    scope.join([coder, bypass], out)\n"
            "    return g, out\n"
            "loop = wf.loop('L', body=body, until=lambda _v: round_no >= 2, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "skip_iter1")
        result1, _events1 = await asyncio.wait_for(
            run(host, "skip_iter1", input_text="init"), timeout=ENGINE_TURN_TIMEOUT
        )
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir

        preview2 = await host.preview_workflow(host.workflow_target("skip_all", new_session=True), trust=True)
        host.confirm_workflow(preview2)
        result2, _events2 = await asyncio.wait_for(
            run(host, "skip_all", input_text="init", new_session=True), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    assert result1.outcome is RunOutcome.COMPLETED
    assert result1.outputs[0].value.text == "coded-3"
    assert build_calls == ["coder"]  # built lazily once on Iter 2; 0 times for never_coder
    assert "coded-2" in _assistant_texts(coder_client.call_history[1])
    dir1 = run_dir(session_dir, result1.run_id)
    t2 = read_node_transcript(dir1, "coder@iter#2", 1)
    t3 = read_node_transcript(dir1, "coder@iter#3", 1)
    assert t2 is not None and t3 is not None
    assert (t2.turn_index, t2.inherited_from_activation) == (0, "")
    assert (t3.turn_index, t3.inherited_from_activation) == (1, "coder@iter#2")

    assert result2.outcome is RunOutcome.COMPLETED
    assert result2.outputs[0].value.text == "skip:r2"


async def test_loop_agent_boundary_automatic_compaction_protects_newest_completed_iteration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-LOOP-05 (E-D1): Multi-iteration automatic compaction trims Iter 1 while protecting Iter 2 (newest completed)."""
    from chrys.service.context.compaction.budgets import derive_compaction_budgets
    from chrys.service.context.compaction.strategy import CompactionMode

    project = make_workdir(tmp_path)
    profile = AgentProfile(
        name=PROFILE,
        instructions="You are a test assistant.",
        tools=ToolsConfig(builtins=[]),
        approval=ApprovalConfig(default="require", overrides={}),
        compaction=CompactionConfig(enabled=True),
    )

    # 64k window: trigger = 58k (90.625%), force_compress = 50.75k (79.30%), target = 36.25k.
    # Make Iter 1's tool output ~42k tokens (6 chars * 28000 * 0.25 = 42000 tokens under MixedLanguageTokenizer,
    # strictly > target and well < force_compress/trigger) and Iter 2's small (~380 tokens), with Iter 2 ending
    # just above force_compress_tokens so Iter 3 enters squarely inside [force_compress_pct, trigger_pct) (~83.5%)
    # regardless of OS or ambient user skills/HOME, running CompactionMode.BOUNDARY (protecting Iter 2).
    tight_model = ModelProfile(
        id="tight-mock",
        name="tight",
        provider="mock",
        model_id="mock",
        stream=False,
        max_context_tokens=64000,
        max_output_tokens=1000,
    )
    budgets = derive_compaction_budgets(tight_model)
    boundary_usage = budgets.force_compress_tokens + 100

    big_blob_1 = "OLD_ITER1_PAYLOAD_" + ("alpha " * 28000)
    big_blob_2 = "RECENT_ITER2_PAYLOAD_" + ("beta " * 300)

    async def _fetch_blob(tag: str) -> str:
        return big_blob_1 if tag == "iter1" else big_blob_2

    fetch_tool = FunctionTool(name="fetch_blob", description="Return a blob", func=_fetch_blob)

    stub_lw = StubLastWordsGenerator(text="Boundary fallback stub note.")
    orig_build = loop_session_module.build_kernel_node
    boundary_bookings: list[bool] = []
    observed_plans: list[tuple[CompactionMode, float, bool]] = []

    async def _wire_stub(*args: Any, **kwargs: Any) -> Any:
        parts = await orig_build(*args, **kwargs)
        parts.compaction.set_last_words_generator(stub_lw)
        orig_request_boundary = parts.compaction.request_turn_boundary_pass

        def _spy_request_boundary() -> None:
            boundary_bookings.append(True)
            orig_request_boundary()

        orig_plan_for = parts.compaction._plan_for

        def _spy_plan_for(mode: CompactionMode, entry_usage: float) -> Any:
            plan = orig_plan_for(mode, entry_usage)
            observed_plans.append((plan.mode, entry_usage, plan.protect_newest_turn))
            return plan

        parts.compaction.request_turn_boundary_pass = _spy_request_boundary  # type: ignore[method-assign]
        parts.compaction._plan_for = _spy_plan_for  # type: ignore[method-assign]
        return parts

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _wire_stub)

    node_client = MockChatClient(
        responses=[
            # Iter 1: tool call returning a large (~42k token) output, then answer (below force_compress=45.5k)
            MockResponse(
                tool_calls=[("fetch_blob", "c1", {"tag": "iter1"})],
                usage_details=UsageDetails(input_token_count=400, output_token_count=40),
            ),
            MockResponse(
                text="iter1-summary-reply",
                usage_details=UsageDetails(input_token_count=42000, output_token_count=40),
            ),
            # Iter 2: tool call returning a small (~380 token) output; ends between force_compress and trigger
            MockResponse(
                tool_calls=[("fetch_blob", "c2", {"tag": "iter2"})],
                usage_details=UsageDetails(input_token_count=42500, output_token_count=40),
            ),
            MockResponse(
                text="iter2-protected-reply",
                usage_details=UsageDetails(input_token_count=boundary_usage, output_token_count=40),
            ),
            # Iter 3: runs after turn-boundary compaction (Iter 1 trimmed, Iter 2 protected!)
            MockResponse(
                text="iter3-done",
                usage_details=UsageDetails(input_token_count=1200, output_token_count=30),
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    # Keep only our custom fetch_tool via install_tools after patch_runtime's builtin_tools=True bypass.
    install_tools(monkeypatch, [fetch_tool])

    write_workflow(
        project,
        "auto_boundary",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 3\n"
            "wf = WorkflowBuilder('auto boundary')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        models=[tight_model],
        settings=Settings(model_profile="tight-mock"),
    )
    try:
        await confirm(host, "auto_boundary")
        result, _events = await asyncio.wait_for(
            run(host, "auto_boundary", input_text="start"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter3-done"
    assert len(node_client.call_history) == 5
    # Strictly prove CompactionMode.BOUNDARY (turn-boundary pass) fired below trigger_pct with protect_newest_turn=True!
    assert boundary_bookings == [True]
    assert len(observed_plans) == 1
    mode, entry_usage, protect_newest = observed_plans[0]
    assert mode is CompactionMode.BOUNDARY
    assert budgets.force_compress_pct <= entry_usage < budgets.trigger_pct
    assert protect_newest is True
    iter3_msgs = _call_messages(node_client.call_history[4])
    iter3_blob_dump = "\n".join(str(c.result) for m in iter3_msgs for c in m.contents if c.type == "function_result")
    # Iter 1's giant raw payload was compacted/summarized by Phase 1/2, while Iter 2's recent payload stays intact!
    assert big_blob_1 not in iter3_blob_dump
    assert "RECENT_ITER2_PAYLOAD_" in iter3_blob_dump, (
        f"iter3_msgs={[(m.role, m.text[:80], [c.type for c in m.contents]) for m in iter3_msgs]}"
    )
    assert "iter2-protected-reply" in _assistant_texts(node_client.call_history[4])


async def test_loop_agent_phase4_last_words_writes_workflow_spill_and_iter2_reads_without_approval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-LOOP-06 (E-D4 / E-E3): Phase 4 spills under compactions/workflows/ and Iter 2 reads it under MANUAL mode without prompting."""
    project = make_workdir(tmp_path)
    profile = AgentProfile(
        name=PROFILE,
        instructions="You are a test assistant.",
        tools=ToolsConfig(builtins=["filesystem.read"]),
        approval=ApprovalConfig(default="require", overrides={}),
        compaction=CompactionConfig(enabled=True),
    )

    # Create a ~2.5k-token file so 3 reads (~7.5k) exceed trigger (~6.5k on a 12k window) and trigger Phase 4 in Iter 1,
    # dropping older reads to disk so Iter 1 ends ~3.5k (< trigger) and Iter 2 keeps Iter 1's LAST_WORDS user message intact!
    big_file = project / "giant.txt"
    big_file.write_text("SECRET_PHASE4_LINE\n" + ("payload line 0123456789\n" * 320), encoding="utf-8")

    stub_lw = StubLastWordsGenerator(text="Progress note: read giant.txt in iter 1.")
    orig_build = loop_session_module.build_kernel_node
    captured_spill_dirs: list[Path] = []

    async def _wire_stub_lw(*args: Any, **kwargs: Any) -> Any:
        parts = await orig_build(*args, **kwargs)
        parts.compaction.set_last_words_generator(stub_lw)
        if parts.compaction._spill_record_dir is not None:
            captured_spill_dirs.append(parts.compaction._spill_record_dir)
        return parts

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _wire_stub_lw)

    # Read a file twice in Iter 1 with high token usage so Phase 4 drops the older tool call and spills it to disk,
    # then in Iter 2 call read_file on the spilled record under ApprovalMode.MANUAL!
    spilled_record_path: list[str] = []

    class _DynamicReadClient(MockChatClient):
        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            call_no = self._call_index
            if call_no == 0:
                resp = MockResponse(tool_calls=[("read_file", "r1", {"path": str(big_file)})])
            elif call_no == 1:
                resp = MockResponse(tool_calls=[("read_file", "r2", {"path": str(big_file)})])
            elif call_no == 2:
                resp = MockResponse(tool_calls=[("read_file", "r3", {"path": str(big_file)})])
            elif call_no == 3:
                resp = MockResponse(text="iter1-after-phase4")
            elif call_no == 4:
                # Iter 2: read the top of the spilled record file under compactions/workflows/.../dropped/...
                assert spilled_record_path, "Phase 4 spill file must exist before Iter 2"
                resp = MockResponse(
                    tool_calls=[("read_file", "r-arch", {"path": spilled_record_path[0], "offset": 1, "limit": 60})]
                )
            else:
                resp = MockResponse(text="iter2-read-archive-ok")
            self._responses.append(resp)
            return super()._call_model(messages, **kwargs)

    node_client = _DynamicReadClient(responses=[])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)

    tight_model = ModelProfile(
        id="tight-p4",
        name="tight-p4",
        provider="mock",
        model_id="mock",
        stream=False,
        max_context_tokens=12000,
        max_output_tokens=512,
    )

    write_workflow(
        project,
        "phase4_archive",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 2\n"
            "wf = WorkflowBuilder('phase4 archive')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    # Start in MANUAL approval mode with allow_user_interaction=True to verify archive reads are auto-approved!
    # We only allow workspace read_file automatically or via approval callback for giant.txt, while asserting
    # ZERO ToolApprovalRequest is ever emitted for reading the spilled archive record!
    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        models=[tight_model],
        settings=Settings(model_profile="tight-p4"),
        approval_mode=ApprovalMode.MANUAL,
        allow_user_interaction=True,
    )
    approval_requests: list[ApprovalRequest] = []

    async def _on_approval(event: ApprovalRequest) -> None:
        approval_requests.append(event)
        await host.event_bus.publish(
            ApprovalResponse(request_id=event.request_id, approved=True, session_id=event.session_id)
        )

    async def _locate_spill_after_iter1(event: WorkflowNodeStateChanged) -> None:
        if event.node_id == "coder" and event.activation_id == "coder@iter#1" and event.state == "completed":
            assert host.workflow_session_dir is not None
            workflow_spills = sorted(
                p
                for p in (host.workflow_session_dir / "compactions" / WORKFLOWS_DIR_NAME).rglob("*.md")
                if p.name != "manifest.md"
            )
            if workflow_spills:
                spilled_record_path.append(str(workflow_spills[0]))

    await host.event_bus.subscribe(ApprovalRequest, _on_approval)
    await host.event_bus.subscribe(WorkflowNodeStateChanged, _locate_spill_after_iter1)
    try:
        await confirm(host, "phase4_archive")
        result, _events = await asyncio.wait_for(
            run(host, "phase4_archive", input_text="inspect giant file"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.event_bus.unsubscribe(ApprovalRequest, _on_approval)
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _locate_spill_after_iter1)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter2-read-archive-ok"
    assert stub_lw.calls, "Phase 4 LastWordsGenerator must have been invoked"
    assert spilled_record_path, "Phase 4 must write spilled record under compactions/workflows/"
    assert WORKFLOWS_DIR_NAME in Path(spilled_record_path[0]).parts
    # LAST_WORDS_RECORD_KEY must be pinned on Iter 1's user message in Iter 2's request.
    iter2_first_user = next(m for m in _call_messages(node_client.call_history[4]) if m.role == "user")
    assert HistoryMarkerKind.LAST_WORDS_RECORD_KEY in iter2_first_user.additional_properties
    # Reading the spilled archive file under MANUAL approval mode must NOT trigger any human approval prompt!
    assert not any(spilled_record_path[0] in str(req.args) for req in approval_requests), (
        f"Unexpected approval request for archive read: {approval_requests}"
    )
    # Iter 2's second call received the archived content back from read_file.
    iter2_tool_results = [
        str(c.result)
        for m in _call_messages(node_client.call_history[5])
        if m.role == "tool"
        for c in m.contents
        if c.type == "function_result"
    ]
    assert any("SECRET_PHASE4_LINE" in text for text in iter2_tool_results), (
        f"iter2_tool_results={iter2_tool_results!r}"
    )


async def test_loop_agent_context_overflow_recovery_and_strict_server_limit_guidance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-LOOP-07 (E-D5 / P2-C): Group 1 compacts & resends once; Group 2 (server < config) fails immediately with guidance."""
    from chrys.foundation.errors import ErrorKind, ProviderResponseError

    project = make_workdir(tmp_path)
    profile = AgentProfile(
        name=PROFILE,
        instructions="You are a test assistant.",
        tools=ToolsConfig(builtins=[]),
        approval=ApprovalConfig(default="require", overrides={}),
        compaction=CompactionConfig(enabled=True),
    )

    big_payload = "OVERFLOW_TRIM_TARGET_" + ("word " * 1200)

    async def _big_tool() -> str:
        return big_payload

    tool = FunctionTool(name="big_tool", description="Return big text", func=_big_tool)

    # Group 1: Provider raises generic context overflow (no smaller server limit) on Iter 2 -> compacts & resends once!
    class _RecoverableOverflowClient(MockChatClient):
        def __init__(self) -> None:
            super().__init__(
                responses=[
                    MockResponse(tool_calls=[("big_tool", "c-big", {})]),
                    MockResponse(text="iter1-done"),
                    MockResponse(text="iter2-recovered-after-overflow"),
                ]
            )
            self._overflowed = False

        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            if self._call_index == 2 and not self._overflowed:
                self._overflowed = True
                raise ProviderResponseError(
                    "context_length_exceeded",
                    "maximum context length exceeded",
                    retryable=False,
                    kind=ErrorKind.CONTEXT_OVERFLOW,
                )
            return super()._call_model(messages, **kwargs)

    # Group 2: Provider raises strict overflow reporting server limit 8192 < configured 16384 -> fail immediately!
    class _StrictLimitMismatchClient(MockChatClient):
        def __init__(self) -> None:
            super().__init__(responses=[MockResponse(text="iter1-ok")])
            self.iter2_attempts = 0

        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            if self._call_index >= 1:
                self.iter2_attempts += 1
                raise ProviderResponseError(
                    "context_length_exceeded",
                    "This model's maximum context length is 8192 tokens. However, your messages resulted in 9500 tokens.",
                    retryable=False,
                    kind=ErrorKind.CONTEXT_OVERFLOW,
                )
            return super()._call_model(messages, **kwargs)

    # Group 3 (P2-2): Provider raises generic overflow TWICE in a row (no smaller server limit reported) ->
    # compacts & resends once, then stops on second overflow with concrete Max Context Window / max_context_tokens guidance!
    class _DoubleGenericOverflowClient(MockChatClient):
        def __init__(self) -> None:
            super().__init__(
                responses=[
                    MockResponse(tool_calls=[("big_tool", "c-big-3", {})]),
                    MockResponse(text="iter1-done-g3"),
                ]
            )
            self.iter2_attempts = 0

        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            if self._call_index >= 2:
                self.iter2_attempts += 1
                raise ProviderResponseError(
                    "context_length_exceeded",
                    "maximum context length exceeded",
                    retryable=False,
                    kind=ErrorKind.CONTEXT_OVERFLOW,
                )
            return super()._call_model(messages, **kwargs)

    client_g1 = _RecoverableOverflowClient()
    client_g2 = _StrictLimitMismatchClient()
    client_g3 = _DoubleGenericOverflowClient()
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client_g1, client_g2, client_g3], builtin_tools=True)
    install_tools(monkeypatch, [tool])

    model = ModelProfile(
        id="ctx-16k",
        name="ctx-16k",
        provider="mock",
        model_id="mock",
        stream=False,
        max_context_tokens=16384,
        max_output_tokens=512,
    )

    write_workflow(
        project,
        "overflow_loop",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 2\n"
            "wf = WorkflowBuilder('overflow loop')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        models=[model],
        settings=Settings(model_profile="ctx-16k"),
    )
    try:
        await confirm(host, "overflow_loop")
        res_g1, _ = await asyncio.wait_for(
            run(host, "overflow_loop", input_text="group-1"), timeout=ENGINE_TURN_TIMEOUT
        )
        res_g2, _ = await asyncio.wait_for(
            run(host, "overflow_loop", input_text="group-2"), timeout=ENGINE_TURN_TIMEOUT
        )
        res_g3, _ = await asyncio.wait_for(
            run(host, "overflow_loop", input_text="group-3"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    # Group 1 succeeded via in-pass compaction + single resend.
    assert res_g1.outcome is RunOutcome.COMPLETED
    assert res_g1.outputs[0].value.text == "iter2-recovered-after-overflow"
    # Group 2 failed immediately without resending, and includes max_context_tokens guidance (P2-C).
    assert res_g2.outcome is RunOutcome.NODE_FAILED
    assert client_g2.iter2_attempts == 1
    assert res_g2.error is not None
    assert "8192" in res_g2.error
    assert "Max Context Window" in res_g2.error
    # Group 3 compacted & resent once (2 total iter2 calls), stopped, and surfaces Max Context Window / max_context_tokens guidance!
    assert res_g3.outcome is RunOutcome.NODE_FAILED
    assert client_g3.iter2_attempts == 2
    assert res_g3.error is not None
    assert "Max Context Window" in res_g3.error
    assert "max_context_tokens=16384" in res_g3.error


@pytest.mark.parametrize("fail_iter", [1, 2], ids=["iter1-outgoing-fail", "iter2-outgoing-fail"])
async def test_loop_agent_phase4_spills_rolled_back_on_outgoing_edge_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fail_iter: int
) -> None:
    """P1-1 (E-C4 / E-D4 / TC-RETRY-03): Phase-4 spills from a failed outgoing attempt are rolled back before retry."""
    project = make_workdir(tmp_path)
    profile = AgentProfile(
        name=PROFILE,
        instructions="You are a test assistant.",
        tools=ToolsConfig(builtins=["filesystem.read"]),
        approval=ApprovalConfig(default="require", overrides={}),
        compaction=CompactionConfig(enabled=True),
    )
    big_file = project / "giant_rollback.txt"
    big_file.write_text("ROLLBACK_SPILL_LINE\n" + ("payload line 0123456789\n" * 320), encoding="utf-8")

    stub_lw = StubLastWordsGenerator(text="Rolled-back Phase 4 note.")
    orig_build = loop_session_module.build_kernel_node
    captured_quota: list[Any] = []
    captured_spill_dir: list[Path] = []

    async def _wire_stub(*args: Any, **kwargs: Any) -> Any:
        parts = await orig_build(*args, **kwargs)
        parts.compaction.set_last_words_generator(stub_lw)
        res = kwargs.get("res")
        if res is not None and res.spill_quota is not None:
            captured_quota.append(res.spill_quota)
        if parts.spill_record_dir is not None:
            captured_spill_dir.append(parts.spill_record_dir)
        return parts

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _wire_stub)

    if fail_iter == 1:
        responses = [
            # Iter 1 attempt 1: 3 reads trigger Phase 4 + spill, then replies, then outgoing fails!
            MockResponse(tool_calls=[("read_file", "r1", {"path": str(big_file)})]),
            MockResponse(tool_calls=[("read_file", "r2", {"path": str(big_file)})]),
            MockResponse(tool_calls=[("read_file", "r3", {"path": str(big_file)})]),
            MockResponse(text="iter1-a1-after-phase4"),
            # Iter 1 attempt 2: must start clean with NO archive pointer to attempt 1's rolled-back spills!
            MockResponse(text="iter1-a2-clean"),
        ]
        target_rounds = 1
    else:
        responses = [
            # Iter 1 completes cleanly without Phase 4.
            MockResponse(text="iter1-clean-ok"),
            # Iter 2 attempt 1: 3 reads trigger Phase 4 + spill, then replies, then outgoing fails!
            MockResponse(tool_calls=[("read_file", "r1", {"path": str(big_file)})]),
            MockResponse(tool_calls=[("read_file", "r2", {"path": str(big_file)})]),
            MockResponse(tool_calls=[("read_file", "r3", {"path": str(big_file)})]),
            MockResponse(text="iter2-a1-after-phase4"),
            # Iter 2 attempt 2: must keep Iter 1's clean history and see ZERO archive pointer from failed attempt 1!
            MockResponse(text="iter2-a2-clean"),
        ]
        target_rounds = 2

    node_client = MockChatClient(responses=responses)
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)

    tight_model = ModelProfile(
        id="tight-p4-rb",
        name="tight-p4-rb",
        provider="mock",
        model_id="mock",
        stream=False,
        max_context_tokens=12000,
        max_output_tokens=512,
    )

    write_workflow(
        project,
        "phase4_outgoing_rb",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "edge_calls = 0\n"
            "rounds = 0\n"
            "def flaky_edge(value):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            f"    if edge_calls == {fail_iter}:\n"
            "        raise RuntimeError('outgoing failed after Phase 4')\n"
            "    return True\n"
            "def finish(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return f'r{rounds}:{value.text}'\n"
            "wf = WorkflowBuilder('phase4 outgoing rb')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    end = scope.python('end', finish)\n"
            "    scope.edge(coder, end, when=flaky_edge)\n"
            "    return coder, end\n"
            f"loop = wf.loop('L', body=body, until=lambda _v: rounds >= {target_rounds}, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        models=[tight_model],
        settings=Settings(model_profile="tight-p4-rb"),
        allow_user_interaction=True,
    )
    spills_before_retry: list[int] = []

    async def _retry_on_awaiting(event: WorkflowNodeStateChanged) -> None:
        if event.state == "awaiting_retry" and event.node_id == "coder":
            # Confirm Phase 4 really wrote spills during failed attempt 1 before rollback runs!
            assert captured_quota and captured_spill_dir
            spills_before_retry.append(len(captured_quota[0].catalog_records_under(captured_spill_dir[0])))
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id=f"retry-p4-{fail_iter}",
                    expected_failed_attempt=event.attempt,
                    session_id=event.session_id,
                )
            )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
    try:
        await confirm(host, "phase4_outgoing_rb")
        result, _events = await asyncio.wait_for(
            run(host, "phase4_outgoing_rb", input_text="inspect giant file"), timeout=ENGINE_TURN_TIMEOUT
        )
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert stub_lw.calls, "Failed attempt must have triggered real Phase 4"
    assert spills_before_retry and spills_before_retry[0] > 0
    # Attempt 2's model request MUST NOT contain any archive pointer or rolled-back Phase 4 note!
    retry_call = node_client.call_history[-1]
    retry_user_blob = "\n".join(_user_texts(retry_call))
    assert "Earlier context compaction archived" not in retry_user_blob
    assert "Rolled-back Phase 4 note." not in retry_user_blob
    if fail_iter == 2:
        assert "iter1-clean-ok" in _assistant_texts(retry_call)
    # Private catalog and SpillQuota must be clean after rollback (0 live records, 0 spent bytes, no leftover .md files).
    assert captured_quota[0].spent_bytes == 0
    assert captured_quota[0].catalog_records_under(captured_spill_dir[0]) == ()
    leftover_spills = [p for p in (session_dir / captured_spill_dir[0]).rglob("*.md") if p.name != "manifest.md"]
    assert leftover_spills == []
    assert not (session_dir / captured_spill_dir[0] / "catalog.jsonl").exists()


async def test_loop_agent_manual_mode_emits_high_usage_warning_and_allows_manual_fold(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-LOOP-08 (E-D6): compaction.enabled=False emits [Context Usage] manual fold warning above threshold."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])  # compaction.enabled=False
    node_client = MockChatClient(
        responses=[
            # Iter 1: report 85% usage (3400/4000) so Iter 2 receives the manual [Context Usage] warning!
            MockResponse(
                text="iter1-heavy-body",
                usage_details=UsageDetails(input_token_count=3400, output_token_count=40),
            ),
            # Iter 2: model responds to warning by calling compress_context, then finishes
            MockResponse(
                tool_calls=[
                    ("compress_context", "c-man", {"marker_id": "turn_1", "summary": "Manual fold of iter 1."})
                ],
                usage_details=UsageDetails(input_token_count=3500, output_token_count=40),
            ),
            MockResponse(
                text="iter2-folded",
                usage_details=UsageDetails(input_token_count=800, output_token_count=20),
            ),
            # Iter 3: runs with folded history
            MockResponse(
                text="iter3-clean",
                usage_details=UsageDetails(input_token_count=900, output_token_count=20),
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    model = ModelProfile(
        id="manual-4k",
        name="manual-4k",
        provider="mock",
        model_id="mock",
        max_context_tokens=4000,
        max_output_tokens=256,
    )

    write_workflow(
        project,
        "manual_warn",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 3\n"
            "wf = WorkflowBuilder('manual warn')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        models=[model],
        settings=Settings(model_profile="manual-4k", warn_threshold_pct=0.70),
    )
    try:
        await confirm(host, "manual_warn")
        result, _events = await asyncio.wait_for(run(host, "manual_warn", input_text="go"), timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter3-clean"
    # Iter 2's prompt received the manual context usage warning pointing to compress_context.
    iter2_user = "\n".join(_user_texts(node_client.call_history[1]))
    assert "[Context Usage]" in iter2_user
    assert "compress_context" in iter2_user
    # Iter 3 sees the manually folded summary instead of raw iter1-heavy-body.
    iter3_msgs = _call_messages(node_client.call_history[3])
    assert any("Manual fold of iter 1." in m.text for m in iter3_msgs)
    assert "iter1-heavy-body" not in _assistant_texts(node_client.call_history[3])


async def test_loop_agent_responses_store_true_rollback_and_compaction_invalidation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-LOOP-10 (E-C4 / E-F2 Option A): Responses store=true keeps Iter k-1 handle across normal & outgoing rollback, clears on fold."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(
        responses=[
            # Call 0: Iter 1 -> establishes service_session_id = "resp_iter1"
            MockResponse(text="iter1-stored", conversation_id="resp_iter1"),
            # Call 1: Iter 2 attempt 1 -> returns "resp_iter2_failed", then outgoing edge fails!
            MockResponse(text="iter2-failed-attempt", conversation_id="resp_iter2_failed"),
            # Call 2: Iter 2 attempt 2 -> must send "resp_iter1" (Option A rollback), returns "resp_iter2_ok"
            MockResponse(text="iter2-ok", conversation_id="resp_iter2_ok"),
            # Call 3: Iter 3 -> receives "resp_iter2_ok", calls compress_context to fold turn_1
            MockResponse(
                tool_calls=[
                    ("compress_context", "c-fold-resp", {"marker_id": "turn_1", "summary": "Folded iter 1 summary."})
                ],
                conversation_id="resp_iter3_tool",
            ),
            # Call 4: Iter 3 final answer
            MockResponse(text="iter3-folded", conversation_id="resp_iter3_final"),
            # Call 5: Iter 4 -> because Iter 3 rewrote local history prefix, service_session_id MUST be cleared!
            MockResponse(text="iter4-local-fallback", conversation_id="resp_iter4"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    responses_model = ModelProfile(
        id="openai-responses-stored",
        name="openai-responses-stored",
        provider="openai",
        api_style=API_STYLE_RESPONSES,
        model_id="gpt-5-mock",
        chat_options='{"store": true}',
        max_context_tokens=16384,
    )

    write_workflow(
        project,
        "responses_loop",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "edge_calls = 0\n"
            "rounds = 0\n"
            "def flaky_edge(value):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 2:\n"
            "        raise RuntimeError('iter 2 outgoing boom')\n"
            "    return True\n"
            "def finish(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return f'r{rounds}:{value.text}'\n"
            "wf = WorkflowBuilder('responses loop')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    end = scope.python('end', finish)\n"
            "    scope.edge(coder, end, when=flaky_edge)\n"
            "    return coder, end\n"
            "loop = wf.loop('L', body=body, until=lambda _v: rounds >= 4, max_iterations=5)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        models=[responses_model],
        settings=Settings(model_profile="openai-responses-stored"),
        allow_user_interaction=True,
    )

    async def _retry_on_awaiting(event: WorkflowNodeStateChanged) -> None:
        if event.state == "awaiting_retry" and event.node_id == "coder":
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id="retry-resp-iter2",
                    expected_failed_attempt=event.attempt,
                    session_id=event.session_id,
                )
            )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
    try:
        await confirm(host, "responses_loop")
        result, _events = await asyncio.wait_for(
            run(host, "responses_loop", input_text="seed"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "r4:iter4-local-fallback"
    assert len(node_client.call_history) == 6
    # Call 0 (Iter 1): no conversation_id yet.
    assert not node_client.call_history[0][1].get("conversation_id")
    # Call 1 (Iter 2 a1): carries Iter 1's handle.
    assert node_client.call_history[1][1].get("conversation_id") == "resp_iter1"
    # Call 2 (Iter 2 a2 after outgoing rollback): Option A restores Iter 1's handle, NEVER failed attempt's handle!
    assert node_client.call_history[2][1].get("conversation_id") == "resp_iter1"
    # Call 3 (Iter 3): carries Iter 2's committed handle.
    assert node_client.call_history[3][1].get("conversation_id") == "resp_iter2_ok"
    # Call 5 (Iter 4 after Iter 3's compress_context): handle cleared, falls back to local compacted history!
    assert not node_client.call_history[5][1].get("conversation_id")
    iter4_msgs = _call_messages(node_client.call_history[5])
    assert any("Folded iter 1 summary." in m.text for m in iter4_msgs)
    assert "iter1-stored" not in _assistant_texts(node_client.call_history[5])


async def test_loop_agent_high_usage_warning_survives_whole_rollback_and_does_not_duplicate_on_resume(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3: Whole-activation rollback restores context-warning arming; mid-activation resume does not duplicate it."""
    from chrys.service.agent_middleware.reminders.context_usage import CONTEXT_USAGE_WARNING_MANUAL

    project = make_workdir(tmp_path)
    profile = AgentProfile(
        name=PROFILE,
        instructions="You are a test assistant.",
        tools=ToolsConfig(builtins=[]),
        approval=ApprovalConfig(default="require", overrides={}),
        compaction=CompactionConfig(enabled=False),
    )
    model = ModelProfile(
        id="manual-4k-rollback",
        name="manual-4k-rollback",
        provider="mock",
        model_id="mock",
        stream=False,
        max_context_tokens=4000,
        max_output_tokens=256,
    )

    work_calls = 0

    async def _work() -> str:
        nonlocal work_calls
        work_calls += 1
        return f"work-ok-{work_calls}"

    work_tool = FunctionTool(name="work_tool", description="Do work", func=_work)

    class _WarningRollbackClient(MockChatClient):
        def __init__(self) -> None:
            super().__init__(
                responses=[
                    # Call 0 (Iter 1): ends at 85% usage (3400/4000 >= 70%).
                    MockResponse(
                        text="iter1-high-usage",
                        usage_details=UsageDetails(input_token_count=3300, output_token_count=100),
                    ),
                    # Call 1 (Iter 2 attempt 1): receives manual warning, completes body, then outgoing edge fails!
                    MockResponse(
                        text="iter2-edge-fail",
                        usage_details=UsageDetails(input_token_count=3450, output_token_count=50),
                    ),
                    # Call 2 (Iter 2 attempt 2 after whole-activation rollback): must receive warning again, runs tool.
                    MockResponse(
                        tool_calls=[("work_tool", "c-work", {})],
                        usage_details=UsageDetails(input_token_count=3450, output_token_count=30),
                    ),
                    # Call 3 (Iter 2 attempt 3 mid-activation resume): keeps original input, must NOT duplicate warning.
                    MockResponse(
                        text="iter2-recovered-ok",
                        usage_details=UsageDetails(input_token_count=3500, output_token_count=40),
                    ),
                ]
            )
            self._failed_after_tool = False

        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            if self._call_index == 3 and not self._failed_after_tool:
                self._failed_after_tool = True
                raise ConnectionError("mid-activation drop after work_tool")
            return super()._call_model(messages, **kwargs)

    node_client = _WarningRollbackClient()
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    install_tools(monkeypatch, [work_tool])

    write_workflow(
        project,
        "manual_warn_rollback",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "edge_calls = 0\n"
            "rounds = 0\n"
            "def check_edge(value):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 2:\n"
            "        raise RuntimeError('iter2 outgoing boom')\n"
            "    return True\n"
            "def stop(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 2\n"
            "wf = WorkflowBuilder('manual warn rollback')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', "
            "retry=Retry(max_attempts=3, backoff=0))\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=check_edge)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        models=[model],
        settings=Settings(model_profile="manual-4k-rollback", warn_threshold_pct=0.70, max_transient_retries=0),
        allow_user_interaction=True,
    )
    retried_edges = 0

    async def _retry_on_awaiting(event: WorkflowNodeStateChanged) -> None:
        nonlocal retried_edges
        if event.state == "awaiting_retry" and event.node_id == "coder":
            retried_edges += 1
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id=f"retry-warn-{retried_edges}",
                    expected_failed_attempt=event.attempt,
                    session_id=event.session_id,
                )
            )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
    try:
        await confirm(host, "manual_warn_rollback")
        result, _events = await asyncio.wait_for(
            run(host, "manual_warn_rollback", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter2-recovered-ok"
    assert retried_edges == 1
    assert work_calls == 1
    assert len(node_client.call_history) == 4

    def _warning_count(call_idx: int) -> int:
        return sum(text.count(CONTEXT_USAGE_WARNING_MANUAL) for text in _user_texts(node_client.call_history[call_idx]))

    # Call 0 (Iter 1): no warning yet.
    assert _warning_count(0) == 0
    # Call 1 (Iter 2 attempt 1 before outgoing failure): warning shown once.
    assert _warning_count(1) == 1
    # Call 2 (Iter 2 attempt 2 fresh rerun after whole-activation rollback): warning restored and shown once!
    assert _warning_count(2) == 1
    # Call 3 (Iter 2 attempt 3 mid-activation resume keeping original input): warning still appears once, not duplicated!
    assert _warning_count(3) == 1
