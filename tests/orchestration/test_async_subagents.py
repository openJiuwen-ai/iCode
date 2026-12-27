# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Drive async delegation through the real parent and child tool loops."""

from __future__ import annotations

import asyncio
import json
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.sub_agents.tools as sub_agent_module
from chrys.foundation.events.types import (
    InvocationDelegationReminder,
    InvocationDelegationsDrained,
    InvocationMessage,
    InvocationProgress,
    InvocationSettled,
    InvocationStarted,
)
from chrys.foundation.models.approval_evidence import read_content_provenance, read_message_source
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.kernel import tool
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.service.agent_middleware.control.sleep import SleepMiddleware
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.schema import SubAgentRef, SubAgentsConfig
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.builtins.sleep import sleep
from tests.orchestration._session_host_helpers import (
    _make_agent_registry_many,
    _make_profile,
    _make_settings_and_models,
    _patch_runtime,
)


def _start(name: str):
    return ("sub_agent", name, {"action": "start", "profile": "scan", "prompt": name})


def _host(
    monkeypatch,
    tmp_path,
    parent,
    child,
    tools,
    *,
    stream,
    enabled=True,
    duplicate=False,
    interactive=False,
    total_limit=3,
    profile_limit=2,
    approval=None,
    alias="scan",
):
    _patch_runtime(monkeypatch, [parent], tools)
    monkeypatch.setattr(
        sub_agent_module, "create_client", create_autospec(sub_agent_module.create_client, return_value=child)
    )
    settings, models = _make_settings_and_models()
    models.get("mock-profile").stream = stream
    profile = _make_profile(approval_default="skip")
    if approval:
        profile.approval.overrides.update(approval)
    profile.sub_agents = SubAgentsConfig(
        max_total_concurrency=total_limit,
        agents=[
            SubAgentRef(
                profile="Explore", tool_name=alias, tool_description="Inspect sources", max_concurrency=profile_limit
            )
        ],
    )
    if duplicate:
        profile.sub_agents.agents.append(SubAgentRef(profile="Explore", tool_name="scan"))
    explorer = _make_profile(approval_default="skip")
    explorer.name = "Explore"
    explorer.sub_agent_only = True
    return ChrysSessionHost(
        profile_name="Headless",
        settings=settings,
        agent_registry=_make_agent_registry_many(profile, explorer),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        async_subagents=enabled,
        approval_mode=ApprovalMode.MANUAL if approval else ApprovalMode.BYPASS,
        allow_user_interaction=interactive,
    )


@pytest.mark.asyncio
async def test_duplicate_alias_rejected_before_creating_clients(monkeypatch, tmp_path):
    host = _host(
        monkeypatch,
        tmp_path,
        MockChatClient(responses=[]),
        MockChatClient(responses=[]),
        [sleep],
        stream=False,
        duplicate=True,
    )
    try:
        with pytest.raises(ValueError, match="distinct aliases"):
            await host.run_until_final("inspect", timeout=5)
        sub_agent_module.create_client.assert_not_called()
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_async_changes_context_fingerprint_and_sync_tool_still_round_trips(monkeypatch, tmp_path):
    fingerprints = []
    for enabled in (False, True):
        with monkeypatch.context() as patch:
            parent = MockChatClient(responses=[MockResponse(text="ok")])
            host = _host(patch, tmp_path, parent, MockChatClient(responses=[]), [sleep], stream=False, enabled=enabled)
            try:
                await host.run_until_final("inspect", timeout=5)
                fingerprints.append(host.engine.current.manifest.agent_profile_fingerprint)
                if not enabled:
                    native = next(t for t in parent.call_history[0][1]["tools"] if t.name == "scan")
                    restored = type(native).from_dict(native.to_dict())
                    assert restored.name == "scan"
                    assert restored.parameters() == native.parameters()
            finally:
                await host.shutdown()
    assert all(fingerprints) and fingerprints[0] != fingerprints[1]


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
async def test_parent_works_then_sleeps_and_attempts_final_twice(monkeypatch, tmp_path, stream):
    entered = [asyncio.Event(), asyncio.Event()]
    release = [asyncio.Event(), asyncio.Event()]
    observations = []

    @tool
    async def hold(index: int) -> str:
        entered[index].set()
        await release[index].wait()
        return "released"

    @tool
    async def check_parallel() -> str:
        await asyncio.gather(*(event.wait() for event in entered))
        observations.append([event.is_set() for event in release])
        return "checked"

    original = SleepMiddleware._woke_early

    async def on_sleep(self, elapsed, requested):
        result = await original(self, elapsed, requested)
        if result is None:
            release[requested - 30].set()
        return result

    monkeypatch.setattr(SleepMiddleware, "_woke_early", on_sleep)
    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("one"), _start("two")]),
            MockResponse(tool_calls=[("check_parallel", "probe", {})]),
            MockResponse(tool_calls=[("sleep", "s1", {"seconds": 30})]),
            MockResponse(text="progress one"),
            MockResponse(text="progress two"),
            MockResponse(tool_calls=[("sleep", "s2", {"seconds": 31})]),
            MockResponse(text="conclusion"),
        ]
    )
    child = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("hold", "c1", {"index": 0})]),
            MockResponse(tool_calls=[("hold", "c2", {"index": 1})]),
            MockResponse(text="Error: a legitimate finding"),
            MockResponse(text="second finding"),
        ]
    )
    host = _host(monkeypatch, tmp_path, parent, child, [hold, check_parallel, sleep], stream=stream)
    try:
        result = await host.run_until_final("delegate", timeout=15, keep_events=True)
    finally:
        await host.shutdown()
    assert observations == [[False, False]]
    assert result.text == "conclusion"
    assert [
        event.text
        for event in result.events
        if isinstance(event, InvocationMessage) and event.origin.kind == "turn" and event.is_final
    ] == ["conclusion"]
    assert parent.call_count == 7
    initial, options = parent.call_history[0]
    assert '"scan" (max 2): Inspect sources' in "\n".join(m.text for m in initial)
    names = {t.name for t in options["tools"]}
    assert {"check_parallel", "hold", "sleep", "sub_agent"} <= names
    assert "scan" not in names and "Explore" not in names
    messages, _ = parent.call_history[-1]
    key = HistoryMarkerKind.SUB_AGENT_NOTICE_KEY
    notices = [m for m in messages if key in m.additional_properties]
    assert [m.additional_properties[key] for m in notices] == ["report", "reminder", "reminder", "report"]
    for msg in notices:
        source = "untrusted_tool" if msg.additional_properties[key] == "report" else "system_generated"
        assert msg.role == "user"
        assert read_message_source(msg.additional_properties) == source
        assert read_content_provenance(msg.contents[0].additional_properties).source == source
    reports = [json.loads(m.text.split("\n", 1)[1])[0] for m in (notices[0], notices[3])]
    assert [r["status"] for r in reports] == ["completed", "completed"]
    assert [r["text"] for r in reports] == ["Error: a legitimate finding", "second finding"]
    results = {c.call_id: c.result for m in messages for c in m.contents if c.type == "function_result"}
    assert {json.loads(results[name])["run_id"] for name in ("one", "two")} == {r["run_id"] for r in reports}
    for notice in notices[1:3]:
        assert reports[1]["run_id"] in notice.text and reports[0]["run_id"] not in notice.text
    starts = {e.origin.invocation_id: e for e in result.events if isinstance(e, InvocationStarted)}
    terminals = [e for e in result.events if isinstance(e, InvocationSettled)]
    reminders = [e for e in result.events if isinstance(e, InvocationDelegationReminder)]
    (drained,) = [e for e in result.events if isinstance(e, InvocationDelegationsDrained)]
    assert drained.settlements == tuple(terminals) and not drained.unsent_ids
    assert len(starts) == len(terminals) == 2
    for terminal, report in zip(terminals, reports, strict=True):
        start = starts[report["run_id"]]
        assert start.origin.parent == drained.origin and start.origin == terminal.origin
        assert start.asynchronous and start.tool_name == "scan"
        assert start.parent_call_id == terminal.parent_call_id
        assert start.opening_prompt in {"one", "two"}
        assert terminal.status == report["status"] and terminal.card_text == report["text"]
    for reminder, notice in zip(reminders, notices[1:3], strict=True):
        assert reminder.item_id == notice.message_id
        assert reminder.running == notice.additional_properties["sub_agent_running"] == 1
        assert reminder.paused == notice.additional_properties["sub_agent_paused"] == 0
    for call in ("s1", "s2"):
        assert "A subagent report is ready." in results[call]
        assert "finding" not in results[call]


@pytest.mark.asyncio
async def test_unknown_profile_does_not_accept_a_task(monkeypatch, tmp_path):
    parent = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[("sub_agent", "bad", {"action": "start", "profile": "Explore", "prompt": "inspect"})]
            ),
            MockResponse(text="corrected"),
        ]
    )
    child = MockChatClient(responses=[])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=False)
    try:
        result = await host.run_until_final("inspect", timeout=15)
    finally:
        await host.shutdown()
    assert result.text == "corrected"
    assert child.call_count == 0
    assert parent.call_count == 2
    assert "available profile" in parent.call_history[-1][0][-1].contents[0].result


@pytest.mark.asyncio
async def test_failed_child_reports_safe_status_without_a_pause(monkeypatch, tmp_path):
    from tests.support.scripted_clients import ErrorMockChatClient, FrameworkBoom

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("first")]),
            MockResponse(text="progress"),
            MockResponse(text="conclusion"),
        ]
    )
    child = ErrorMockChatClient(outcomes=[FrameworkBoom("internal details")])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=False)
    try:
        await host.run_until_final("inspect", timeout=15)
    finally:
        await host.shutdown()
    reports = [
        m
        for m in parent.call_history[-1][0]
        if m.additional_properties.get(HistoryMarkerKind.SUB_AGENT_NOTICE_KEY) == "report"
    ]
    assert len(reports) == 1
    assert "internal details" not in reports[0].text
    assert json.loads(reports[0].text.split("\n", 1)[1])[0]["status"] == "failed"


@pytest.mark.asyncio
async def test_parent_interrupt_drains_child_and_next_turn_has_no_notification(monkeypatch, tmp_path):
    from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

    running = asyncio.Event()
    finished = asyncio.Event()

    @tool
    async def block_child() -> str:
        running.set()
        try:
            await asyncio.Event().wait()
        finally:
            finished.set()
        return "unreachable"

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("first")]),
            MockResponse(tool_calls=[("sleep", "s", {"seconds": 60})]),
            MockResponse(text="next turn"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(tool_calls=[("block_child", "c", {})])])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep, block_child], stream=True)

    events = []

    async def consume():
        async for event in host.iter_turn_events("delegate"):
            events.append(event)

    turn = asyncio.create_task(consume())
    try:
        await wait_for(
            lambda: (running.is_set() and parent.call_count == 2) or turn.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="child blocked and parent sleeping",
        )
        if turn.done():
            await turn
        assert running.is_set() and not turn.done()
        await host.cancel_current_turn()
        await turn
        assert finished.is_set()
        (terminal,) = [e for e in events if isinstance(e, InvocationSettled)]
        (drained,) = [e for e in events if isinstance(e, InvocationDelegationsDrained)]
        assert drained.unsent_ids == (terminal.origin.invocation_id,)
        assert terminal.status == "cancelled" and terminal.cancel_source == "parent"
        meta = json.loads(next(tmp_path.rglob(terminal.sub_agent_log_file)).read_text())["meta"]
        assert meta["report_unsent"] is True and meta["cancel_source"] == "parent"
        result = await host.run_until_final("new request", timeout=ENGINE_TURN_TIMEOUT)
        assert result.text == "next turn"
        assert all(
            HistoryMarkerKind.SUB_AGENT_NOTICE_KEY not in m.additional_properties for m in parent.call_history[-1][0]
        )
    finally:
        if not turn.done():
            turn.cancel()
            await asyncio.gather(turn, return_exceptions=True)
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    "event_type", [InvocationStarted, InvocationProgress, InvocationSettled, InvocationDelegationsDrained]
)
async def test_worker_can_request_shutdown_from_its_own_event(monkeypatch, tmp_path, stream, event_type):
    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("first")]),
            MockResponse(tool_calls=[("sleep", "check", {"seconds": 60})]),
        ]
    )
    usage = {"total_token_count": 102, "input_token_count": 100, "output_token_count": 2}
    child = MockChatClient(responses=[MockResponse(text="done", usage_details=usage)])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=stream)
    returned = asyncio.Event()

    async def shutdown_inline(event):
        await host.shutdown()
        returned.set()

    parent.add_response(MockResponse(text="done"))
    await host.event_bus.subscribe(event_type, shutdown_inline)
    try:
        async with asyncio.timeout(10):
            async for _event in host.iter_turn_events("delegate"):
                pass
            assert returned.is_set()
            await host.shutdown()
            assert host.engine.current.loaded is None
    finally:
        await host.event_bus.unsubscribe(event_type, shutdown_inline)
        await host.shutdown()


def _hook(event, decision):
    import sys

    from chrys.foundation.platform import get_platform

    path = get_platform().config_dir / "hooks" / "hooks.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    script = f"import json,os; json.dump({decision!r},open(os.environ['CHRYS_HOOK_RESULT'],'w'))"
    entry = {
        "event": event,
        "id": "review",
        "match": {"tool_name": "scan"},
        "run": {"type": "command", "argv": [sys.executable, "-c", script]},
        "execution": {"mode": "blocking", "timeout_seconds": 10},
    }
    path.write_text(json.dumps({"version": 1, "hooks": [entry]}), encoding="utf-8")


@pytest.mark.asyncio
@pytest.mark.parametrize("event", ["before_tool_call", "after_tool_call"])
async def test_review_only_child_answer_and_keep_receipt(monkeypatch, tmp_path, event):
    from chrys.foundation.events.types import InvocationToolCallResult
    from chrys.foundation.tool_result_metadata import TOOL_RESULT_METADATA_KEY

    before = event == "before_tool_call"
    _hook(
        event,
        {"action": "modify", "args_override": {"prompt": "approved input"}, "extra_context": "approved note"}
        if before
        else {"result_override": "edited answer"},
    )
    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("inspect")]),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 10})]),
            MockResponse(tool_calls=[_manage("known", "list")]),
            MockResponse(text="final"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(text="original answer")])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=True)
    try:
        outcome = await host.run_until_final("go", timeout=15, keep_events=True)
        (report,) = _reports(parent)
        assert report["text"] == ("original answer\n\napproved note" if before else "edited answer")
        assert report["can_follow_up"] == before
        assert bool(json.loads(_results(parent)["known"])["runs"]) == before
        assert json.loads(_results(parent)["inspect"]) == {"run_id": report["run_id"]}
        assert all("original answer" not in str(e) for e in outcome.events if isinstance(e, InvocationToolCallResult))
        receipt = next(
            c
            for m in parent.call_history[-1][0]
            for c in m.contents
            if c.type == "function_result" and c.call_id == "inspect"
        )
        meta = receipt.additional_properties[TOOL_RESULT_METADATA_KEY]
        assert meta["sub_agent_async"] and meta["sub_agent_alias"] == "scan"
        assert meta["sub_agent_invocation_id"] == report["run_id"]
        if before:
            assert report["task"] == meta["sub_agent_approved_prompt"] == "approved input"
        else:
            assert "sub_agent_approved_prompt" not in meta
        audit = next(tmp_path.rglob(meta["sub_agent_log_file"])).read_text(encoding="utf-8")
        assert json.loads(audit)["meta"]["card_text"] == report["text"]
        if not before:
            assert "original answer" not in audit
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("rule", ["sub_agent.scan", "scan", "sub_agent"])
async def test_alias_approval_for_start_and_follow_up(monkeypatch, tmp_path, rule):
    from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("inspect")]),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 3})]),
            MockResponse(text="final"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(text="one"), MockResponse(text="two")])
    host = _host(
        monkeypatch, tmp_path, parent, child, [sleep], stream=False, interactive=True, approval={rule: "require"}
    )
    approvals = []

    async def answer(request):
        approvals.append((request.tool_name, request.args["prompt"]))
        await host.event_bus.publish(
            ApprovalResponse(
                request_id=request.request_id, approved=True, modified_args={"prompt": "revised instructions"}
            )
        )

    await host.event_bus.subscribe(ApprovalRequest, answer)
    try:
        await host.run_until_final("go", timeout=12)
        (report,) = _reports(parent)
        assert report["task"] == "revised instructions"
        old = report["run_id"]
        for r in [
            MockResponse(tool_calls=[_manage("check", "list"), _manage("idle", "cancel", run_id=old)]),
            MockResponse(tool_calls=[_manage("next", "start", run_id=old, prompt="follow")]),
            MockResponse(tool_calls=[("sleep", "s2", {"seconds": 3})]),
            MockResponse(text="again"),
        ]:
            parent.add_response(r)
        await host.run_until_final("more", timeout=12)
        assert approvals == [("scan", "inspect"), ("scan", "follow")]
        assert child.call_count == 2
        assert "revised instructions" in child.call_history[-1][0][-1].text
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("change", [{"action": "list"}, {"profile": "other"}, {"prompt": " "}])
async def test_approval_edit_cannot_change_target(monkeypatch, tmp_path, change):
    from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse

    parent = MockChatClient(responses=[MockResponse(tool_calls=[_start("inspect")]), MockResponse(text="done")])
    child = MockChatClient()
    host = _host(
        monkeypatch, tmp_path, parent, child, [sleep], stream=False, interactive=True, approval={"scan": "require"}
    )

    async def answer(request):
        await host.event_bus.publish(
            ApprovalResponse(request_id=request.request_id, approved=True, modified_args=change)
        )

    await host.event_bus.subscribe(ApprovalRequest, answer)
    try:
        await host.run_until_final("go", timeout=10)
        assert not child.call_count and not _reports(parent)
        assert "Only the subagent prompt" in _results(parent)["inspect"]
    finally:
        await host.shutdown()


def _manage(call_id, action, **kwargs):
    return ("sub_agent", call_id, {"action": action, **kwargs})


def _results(parent):
    return {c.call_id: c.result for m in parent.call_history[-1][0] for c in m.contents if c.type == "function_result"}


def _reports(parent):
    return [
        report
        for m in parent.call_history[-1][0]
        if m.additional_properties.get(HistoryMarkerKind.SUB_AGENT_NOTICE_KEY) == "report"
        for report in json.loads(m.text.split("\n", 1)[1])
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
async def test_follow_up_reuses_only_child_history_and_replaces_id(monkeypatch, tmp_path, stream):
    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("inspect")]),
            MockResponse(tool_calls=[("sleep", "wait1", {"seconds": 1})]),
            MockResponse(text="first summary"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(text="first finding"), MockResponse(text="verified")])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=stream)
    try:
        await host.run_until_final("private parent detail", timeout=10)
        (first,) = _reports(parent)
        assert first["can_follow_up"]
        old = first["run_id"]
        for response in [
            MockResponse(tool_calls=[_manage("before", "list")]),
            MockResponse(tool_calls=[_manage("next", "start", run_id=old, prompt="verify that finding")]),
            MockResponse(tool_calls=[_manage("stale", "cancel", run_id=old)]),
            MockResponse(tool_calls=[("sleep", "wait2", {"seconds": 1})]),
            MockResponse(tool_calls=[_manage("after", "list")]),
            MockResponse(text="done"),
        ]:
            parent.add_response(response)
        result = await host.run_until_final("verify", timeout=10, keep_events=True)
        (opening,) = [e for e in result.events if isinstance(e, InvocationStarted)]
        assert opening.follow_up_of == old and opening.opening_prompt == "verify that finding"
        assert result.text == "done"
        results = _results(parent)
        assert json.loads(results["before"])["runs"] == [{k: v for k, v in first.items() if k != "text"}]
        new = json.loads(results["next"])["run_id"]
        assert new != old and "expired" in results["stale"]
        (idle,) = json.loads(results["after"])["runs"]
        assert idle["run_id"] == new and idle["can_follow_up"]
        assert "text" not in idle
        assert [r["text"] for r in _reports(parent) if r["run_id"] == new] == ["verified"]
        assert child.call_count == 2
        messages = child.call_history[-1][0]
        assert [m.text for m in messages if m.role == "assistant"] == ["first finding"]
        assert "private parent detail" not in "\n".join(m.text for m in messages)
        assert "verify that finding" in messages[-1].text
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
async def test_cancel_waits_for_cleanup_and_reports_once(monkeypatch, tmp_path, stream):
    from uuid import UUID

    import chrys.orchestration.sub_agents.dispatch as dispatch_module

    run_id = "123456789abc"
    monkeypatch.setattr(dispatch_module, "uuid4", lambda: UUID(run_id + "0" * 20))
    running, cleaned = asyncio.Event(), asyncio.Event()

    @tool
    async def block() -> str:
        running.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaned.set()
        return "unexpected"

    @tool
    async def check() -> str:
        await running.wait()
        return "running"

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("investigate")]),
            MockResponse(tool_calls=[("check", "check", {})]),
            MockResponse(
                tool_calls=[_manage("active", "list"), _manage("busy", "start", run_id=run_id, prompt="more")]
            ),
            MockResponse(tool_calls=[_manage("stop", "cancel", run_id=run_id), ("sleep", "wait", {"seconds": 30})]),
            MockResponse(tool_calls=[_manage("empty", "list")]),
            MockResponse(text="stopped"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(tool_calls=[("block", "block", {})])])
    host = _host(monkeypatch, tmp_path, parent, child, [block, check, sleep], stream=stream)
    try:
        result = await host.run_until_final("investigate", timeout=10, keep_events=True)
        (stopping,) = [e for e in result.events if isinstance(e, InvocationProgress) and e.stopping]
        (terminal,) = [e for e in result.events if isinstance(e, InvocationSettled)]
        assert stopping.origin == terminal.origin and terminal.cancel_source == "model"
        assert result.text == "stopped" and cleaned.is_set()
        results = _results(parent)
        assert json.loads(results["active"])["runs"] == [
            {"run_id": run_id, "profile": "scan", "status": "running", "task": "investigate"}
        ]
        assert "still active" in results["busy"]
        assert json.loads(results["stop"]) == {"run_id": run_id}
        assert "report is ready" in results["wait"]
        assert json.loads(results["empty"]) == {"runs": []}
        (report,) = _reports(parent)
        assert report["status"] == "cancelled" and not report["can_follow_up"]
        assert child.call_count == 1
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("decision", ["retry", "abort", "shutdown"])
async def test_paused_child_does_not_pause_parent(monkeypatch, tmp_path, decision):
    from chrys.foundation.events.types import InvocationAbortRequested, InvocationPaused, InvocationRetryRequested
    from tests.support.scripted_clients import ErrorMockChatClient, FrameworkBoom

    paused = asyncio.Event()
    run_id = ""

    async def on_pause(event):
        nonlocal run_id
        run_id = event.origin.invocation_id
        paused.set()

    @tool
    async def observe_pause() -> str:
        await paused.wait()
        return "observed"

    @tool
    async def decide() -> str:
        event = InvocationRetryRequested if decision == "retry" else InvocationAbortRequested
        await host.event_bus.publish(event(invocation_id=run_id))
        return "sent"

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("investigate")]),
            MockResponse(tool_calls=[("observe_pause", "observe", {})]),
            MockResponse(tool_calls=[_manage("active", "list")]),
            MockResponse(text="draft", finish_reason="length" if decision == "shutdown" else "stop"),
            MockResponse(tool_calls=[("decide", "decide", {})]),
            MockResponse(tool_calls=[("sleep", "s", {"seconds": 1})]),
            MockResponse(text="done"),
        ]
    )
    child = ErrorMockChatClient(outcomes=[FrameworkBoom("fail"), MockResponse(text="retry succeeded")])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep, observe_pause, decide], stream=False, interactive=True)
    await host.event_bus.subscribe(InvocationPaused, on_pause)

    async def consume():
        async for _event in host.iter_turn_events("delegate"):
            pass

    try:
        async with asyncio.timeout(10):
            if decision == "shutdown":
                from tests.support.waiting import wait_for

                turn = asyncio.create_task(consume())
                await wait_for(
                    lambda: parent.call_count >= 4 or turn.done(),
                    timeout=5,
                    description="parent finished, child paused",
                )
                assert paused.is_set() and not turn.done()
                await host.shutdown()
                await turn
                assert host.engine.current.loaded is None
                return
            result = await host.run_until_final("inspect", timeout=8, keep_events=True)
            (terminal,) = [e for e in result.events if isinstance(e, InvocationSettled)]
            assert terminal.cancel_source == ("" if decision == "retry" else "user")
            assert result.text == "done"
            (row,) = json.loads(_results(parent)["active"])["runs"]
            assert row["run_id"] == run_id and row["status"] == "paused"
            assert any(f"{run_id} paused" in m.text for m in parent.call_history[4][0])
            (report,) = _reports(parent)
            assert report["run_id"] == run_id
            if decision == "retry":
                assert report["status"] == "completed" and report["text"] == "retry succeeded"
            else:
                assert report["status"] == "cancelled"
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("race", ["total", "profile", "follow_up"])
async def test_recheck_at_admission_after_competing_approvals(monkeypatch, tmp_path, race):
    """Hold the first approved call until the second has taken the ID or last slot."""
    from chrys.service.agent_middleware.control.approval import ApprovalMiddleware

    first_ready, second_done = asyncio.Event(), asyncio.Event()
    process = ApprovalMiddleware.process

    async def approve(self, context, call_next):
        async def release():
            if context.function.name == "sub_agent":
                prompt = context.arguments.get("prompt")
                if prompt == "first":
                    first_ready.set()
                    await second_done.wait()
                if prompt == "second":
                    await first_ready.wait()
                    await call_next()
                    second_done.set()
                    return
            await call_next()

        await process(self, context, release)

    monkeypatch.setattr(ApprovalMiddleware, "process", approve)
    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("inspect")]),
            MockResponse(tool_calls=[("sleep", "wait1", {"seconds": 1})]),
            MockResponse(text="summary"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(text="initial"), MockResponse(text="winner")])
    host = _host(
        monkeypatch,
        tmp_path,
        parent,
        child,
        [sleep],
        stream=False,
        total_limit=1 if race == "total" else 3,
        profile_limit=1 if race == "profile" else 2,
    )
    try:
        await host.run_until_final("inspect", timeout=10)
        (first,) = _reports(parent)
        old = first["run_id"]
        second_target = {"run_id": old} if race == "follow_up" else {"profile": "scan"}
        parent.add_response(
            MockResponse(
                tool_calls=[
                    _manage("late", "start", run_id=old, prompt="first"),
                    _manage("early", "start", **second_target, prompt="second"),
                ]
            )
        )
        parent.add_response(MockResponse(tool_calls=[("sleep", "wait2", {"seconds": 1})]))
        parent.add_response(MockResponse(tool_calls=[_manage("current", "list")]))
        parent.add_response(MockResponse(text="conclusion"))
        await host.run_until_final("two requests", timeout=8)
        assert second_done.is_set()
        results = _results(parent)
        assert ("expired" if race == "follow_up" else "Concurrency limit") in results["late"]
        new = json.loads(results["early"])["run_id"]
        assert new != old
        assert child.call_count == 2
        assert [r["run_id"] for r in _reports(parent) if r["run_id"] != old] == [new]
        ids = [row["run_id"] for row in json.loads(results["current"])["runs"]]
        assert ids == ([new, old] if race == "profile" else [new])
    finally:
        await host.shutdown()


def test_exact_argument_combinations():
    from pydantic import ValidationError

    from chrys.orchestration.sub_agents.dispatch import SubAgentInput

    for args in [
        {"action": "list", "run_id": None},
        {"action": "cancel", "run_id": "id"},
        {"action": "start", "profile": "scan", "prompt": "read", "run_id": None},
        {"action": "start", "run_id": "id", "prompt": "read", "profile": None},
    ]:
        SubAgentInput.model_validate(args)
    for args in [
        {"action": "list", "run_id": "id"},
        {"action": "cancel"},
        {"action": "start", "profile": "scan", "run_id": "id", "prompt": "read"},
        {"action": "start", "profile": "scan", "prompt": "  "},
        {"action": "start", "prompt": "read"},
        {"action": "list", "agent_id": "id"},
        {"action": "cancel", "run_id": 1},
    ]:
        with pytest.raises(ValidationError):
            SubAgentInput.model_validate(args)


@pytest.mark.asyncio
async def test_list_budget_keeps_complete_active_rows_then_latest_idle():
    from chrys.kernel._result_ceiling import apply_result_ceiling
    from chrys.kernel.delegation import Delegations
    from chrys.orchestration.sub_agents.runs import ChildSession, Conversations

    runs = Delegations()
    directory = Conversations(100)
    directory.active = runs.active

    async def work():
        return "done"

    try:
        for size in (24, 100):
            for i in range(len(runs.active), size):
                assert runs.start(f"live{i:08}", "scan", "请检查" * 40, work, profile_limit=100, total_limit=100)
                directory.retain(f"idle{i:08}", ChildSession("scan", str(i), "请检查" * 40))
            body = json.loads(apply_result_ceiling(directory.listing(2000), 2000))
            ids = [row["run_id"] for row in body["runs"]]
            assert all("task" not in row for row in body["runs"])
            assert ids == (list(runs.active) + list(reversed(directory.idle)))[: len(ids)]
            if size == 24:
                assert len(ids) == 48 and "omitted" not in body
            else:
                assert ids and body["omitted"] == size * 2 - len(ids)
    finally:
        await runs.close(abort=True)


@pytest.mark.asyncio
async def test_stop_during_terminal_log_preserves_completion(monkeypatch, tmp_path):
    from chrys.foundation.events.types import InvocationAbortRequested
    from chrys.service.session.sub_agent_logs import SubAgentSessionLogWriter

    terminal = []
    original = SubAgentSessionLogWriter.write

    async def stop_at_write(self, **kwargs):
        if kwargs.get("ended"):
            terminal.append(kwargs["status"])
            if kwargs["status"] == "completed":
                await host.event_bus.publish(InvocationAbortRequested(invocation_id=self._invocation_id))
        return await original(self, **kwargs)

    monkeypatch.setattr(SubAgentSessionLogWriter, "write", stop_at_write)
    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("verify")]),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 1})]),
            MockResponse(text="summary"),
        ]
    )
    host = _host(
        monkeypatch, tmp_path, parent, MockChatClient(responses=[MockResponse(text="verified")]), [sleep], stream=False
    )
    try:
        await host.run_until_final("inspect", timeout=10)
        (report,) = _reports(parent)
        assert report["text"] == "verified" and report["can_follow_up"]
        assert terminal == [report["status"]] == ["completed"]
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_child_reports_automatic_service_stop_without_command_text(monkeypatch, tmp_path):
    from chrys.service.tools.background import current_scope
    from tests.support.background_tasks import HeldProcess

    @tool
    async def serve() -> str:
        tasks = host.engine.session.background_tasks
        task = tasks.adopt(HeldProcess(), command="private-command", trigger="timeout", scope=current_scope.get())
        return task.id

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("serve")]),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 1})]),
            MockResponse(text="summary"),
        ]
    )
    child = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("serve", "begin", {})]),
            MockResponse(text="Serving."),
        ]
    )
    host = _host(monkeypatch, tmp_path, parent, child, [sleep, serve], stream=False, interactive=True)
    try:
        result = await host.run_until_final("serve", timeout=10, keep_events=True)
        (terminal,) = [e for e in result.events if isinstance(e, InvocationSettled)]
        (report,) = _reports(parent)
        assert terminal.card_text == report["text"]
        meta = json.loads(next(tmp_path.rglob(terminal.sub_agent_log_file)).read_text())["meta"]
        assert meta["card_text"] == terminal.card_text
        assert report["text"].startswith("Serving.") and "were stopped" in report["text"]
        assert "private-command" not in report["text"]
        assert not host.engine.session.background_tasks.running
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_extension_reviews_child_once_and_cannot_leak_original_on_follow_up(monkeypatch, tmp_path):
    from chrys.extensions import Extension
    from tests.service.agent_middleware.test_extension_tool_hooks import _hooks

    reviews = []
    extension = Extension()

    @extension.after_tool
    async def redact(call, result):
        if call.kind == "sub_agent":
            reviews.append((call.name, call.arguments["prompt"], result.text))
            return "edited answer"
        return None

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("inspect")]),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 3})]),
            MockResponse(text="done"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(text="private original")])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=True)
    try:
        await host.start()
        host.engine.current.require_loaded().bindings.tool_events._extension_hooks = _hooks(
            tmp_path, ("review", extension)
        )
        outcome = await host.run_until_final("go", timeout=12, keep_events=True)
        (report,) = _reports(parent)
        assert reviews == [("scan", "inspect", "private original")]
        assert report["text"] == "edited answer" and not report["can_follow_up"]
        assert "private original" not in str(outcome.events)
        assert "private original" not in str(parent.call_history)
        assert all(
            "private original" not in file.read_text(encoding="utf-8")
            for file in (tmp_path / "sessions").rglob("*.json")
        )
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_queued_injection_is_not_approval_guidance_until_consumed(monkeypatch, tmp_path):
    host = _host(monkeypatch, tmp_path, MockChatClient(), MockChatClient(), [sleep], stream=False)
    try:
        await host.start()
        approval = host.engine.current.require_loaded().bindings.approval
        approval.set_user_messages(["go"])
        approval.bind_guidance("turn", ["1"])
        approval.append_user_message("go")
        approval.append_user_message("edit")
        assert approval._user_messages == ["go"]
        approval.remove_user_message("go")
        snapshot = approval.snapshot_retry_state()
        approval.consume_guidance("2", "edit")
        approval.consume_guidance("2", "edit")
        assert approval._user_messages == ["go", "edit"]
        approval.restore_retry_state(snapshot)
        assert approval._user_messages == ["go"]
        assert approval._guidance_refs == ["1"]
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_stale_pause_decisions_cannot_stop_a_later_attempt(monkeypatch, tmp_path):
    from chrys.foundation.events.types import InvocationAbortRequested, InvocationPaused, InvocationRetryRequested
    from tests.support.scripted_clients import ErrorMockChatClient, FrameworkBoom

    pauses = []

    async def decide(event):
        pauses.append(event)
        run = event.origin.invocation_id
        if len(pauses) == 2:
            await host.event_bus.publish(InvocationAbortRequested(invocation_id=run, pause_event_id=pauses[0].event_id))
            await host.event_bus.publish(InvocationAbortRequested(invocation_id=run, session_id="other-session"))
        await host.event_bus.publish(
            InvocationRetryRequested(invocation_id=run, session_id=event.session_id, pause_event_id=event.event_id)
        )

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("investigate")]),
            MockResponse(tool_calls=[("sleep", "s", {"seconds": 4})]),
            MockResponse(text="done"),
        ]
    )
    child = ErrorMockChatClient(
        outcomes=[
            FrameworkBoom("secret payload one"),
            FrameworkBoom("secret payload two"),
            MockResponse(text="verified"),
        ]
    )
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=False, interactive=True)
    await host.event_bus.subscribe(InvocationPaused, decide)
    try:
        outcome = await host.run_until_final("inspect", timeout=12, keep_events=True)
        assert len(pauses) == 2 and pauses[0].event_id != pauses[1].event_id
        (done,) = [e for e in outcome.events if isinstance(e, InvocationSettled)]
        assert done.status == "completed" and done.card_text == "verified"
        assert all(p.parent_call_id == done.parent_call_id and p.origin == done.origin for p in pauses)
        assert "secret payload" not in str(outcome.events)
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_child_approval_has_its_own_bound_origin(monkeypatch, tmp_path):
    from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse

    @tool
    async def inspect_file() -> str:
        return "content"

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("investigate")]),
            MockResponse(tool_calls=[("sleep", "s", {"seconds": 4})]),
            MockResponse(text="done"),
        ]
    )
    child = MockChatClient(
        responses=[MockResponse(tool_calls=[("inspect_file", "child", {})]), MockResponse(text="checked")]
    )
    host = _host(
        monkeypatch,
        tmp_path,
        parent,
        child,
        [inspect_file, sleep],
        stream=False,
        interactive=True,
        approval={"inspect_file": "require"},
    )
    approvals = []

    async def answer(event):
        approvals.append(event)
        await host.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    await host.event_bus.subscribe(ApprovalRequest, answer)
    try:
        outcome = await host.run_until_final("inspect", timeout=12, keep_events=True)
        (opening,) = [e for e in outcome.events if isinstance(e, InvocationStarted)]
        (request,) = approvals
        assert request.tool_name == "inspect_file" and request.origin == opening.origin
        assert request.origin.kind == "sub_agent"
    finally:
        await host.shutdown()


@pytest.mark.asyncio
async def test_empty_review_result_is_a_failure_in_the_report_card_and_audit(monkeypatch, tmp_path):
    _hook("after_tool_call", {"result_override": ""})
    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("inspect")]),
            MockResponse(tool_calls=[("sleep", "until", {"seconds": 3})]),
            MockResponse(text="done"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(text="unreviewed output")])
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=True)
    try:
        outcome = await host.run_until_final("go", timeout=12, keep_events=True)
        (report,) = _reports(parent)
        (terminal,) = [item for item in outcome.events if isinstance(item, InvocationSettled)]
        meta = json.loads(next(tmp_path.rglob(terminal.sub_agent_log_file)).read_text(encoding="utf-8"))["meta"]
        assert report["status"] == terminal.status == meta["status"] == "failed"
        assert not report["can_follow_up"] and "unreviewed output" not in str(terminal)
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("during_hook", [False, True], ids=["opening", "start-hook"])
async def test_stop_during_startup_pairs_only_started_hooks(monkeypatch, tmp_path, during_hook):
    from chrys.foundation.events.types import InvocationAbortRequested
    from chrys.service.hooks.events import HookEvent

    parent = MockChatClient(
        responses=[
            MockResponse(tool_calls=[_start("inspect")]),
            MockResponse(tool_calls=[("sleep", "until", {"seconds": 3})]),
            MockResponse(text="done"),
        ]
    )
    child = MockChatClient()
    host = _host(monkeypatch, tmp_path, parent, child, [sleep], stream=True)

    hooks = []

    async def stop(run_id):
        await host.event_bus.publish(InvocationAbortRequested(invocation_id=run_id, session_id=host.session_id))

    async def on_opening(event):
        if not during_hook:
            await stop(event.origin.invocation_id)

    async def fire(_self, event, **kwargs):
        hooks.append((event, kwargs.get("status")))
        if event == HookEvent.SUB_AGENT_START:
            await stop(kwargs["invocation_id"])
            await asyncio.Future()  # A blocking hook still owns the worker when stop arrives.

    monkeypatch.setattr(sub_agent_module.SubAgentTools, "_fire_sub_agent_hook", fire)
    await host.event_bus.subscribe(InvocationStarted, on_opening)
    try:
        outcome = await host.run_until_final("go", timeout=12, keep_events=True)
        (terminal,) = [item for item in outcome.events if isinstance(item, InvocationSettled)]
        assert terminal.cancel_source == "user" and _reports(parent)[0]["status"] == "cancelled"
        assert child.call_count == 0
        expected = [(HookEvent.SUB_AGENT_START, None), (HookEvent.SUB_AGENT_END, "cancelled")]
        assert hooks == (expected if during_hook else [])
    finally:
        await host.shutdown()
