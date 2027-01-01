# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A parent can finish with usable text before it gets a delegated report."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.sub_agents.tools as child_tools
from chrys.app.cli import headless, run, workflow
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.types import RollbackSnapshotsChanged, UserInterrupt
from chrys.foundation.models.turns import sub_agent_notice
from chrys.kernel.delegation import Delegations
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.schema import SubAgentRef, SubAgentsConfig
from tests.app.cli.test_run import _settings
from tests.orchestration.workflows._hosting import (
    make_host,
    make_profile,
    make_workdir,
    patch_runtime,
    start_child,
    write_workflow,
)
from tests.support.scripted_clients import FrameworkBoom
from tests.support.waiting import ENGINE_TURN_TIMEOUT

_WORKFLOW = b"""from chrys.workflows import WorkflowBuilder, WorkflowValue
wf = WorkflowBuilder("clearance")
review = wf.agent("review", profile="Headless")
def check(value):
    decision = "REVIEW" if (value.data or {}).get("unsent_subagent_reports") else value.text
    return WorkflowValue(decision, {"reply": value.text, "receipt": value.data})
gate = wf.python("gate", check)
wf.start(review)
wf.edge(review, gate)
wf.output(gate)
workflow = wf.build()
"""


def _report_profiles():
    profile = make_profile()
    profile.sub_agents = SubAgentsConfig(agents=[SubAgentRef(profile="Child")])
    specialist = make_profile("Child")
    specialist.sub_agent_only = True
    specialist.description = "Check inventory"
    return [profile, specialist]


def _report_host(
    tmp_path, monkeypatch, *, stream, is_workflow, reason="length", blank=False, failed=False, disconnect=False
):
    second_request, report_ready = asyncio.Event(), asyncio.Event()
    original_settle = Delegations._settle

    async def settle(self, child):
        await original_settle(self, child)
        report_ready.set()

    monkeypatch.setattr(Delegations, "_settle", settle)

    class Client(MockChatClient):
        async def before_reply(self):
            if self is child:
                await asyncio.wait_for(second_request.wait(), ENGINE_TURN_TIMEOUT)
                if failed:
                    raise FrameworkBoom("private failure")
            elif self.call_count == 2:
                second_request.set()
                await asyncio.wait_for(report_ready.wait(), ENGINE_TURN_TIMEOUT)
                if disconnect:
                    raise ConnectionError("network connection dropped")

        def mark_refusal(self, response):
            # A compatible provider can send refusal text followed by EOF with no finish reason.
            if self is parent and self.call_count == 2 and reason is None:
                response._chrys_refused = True
                response.finish_reason = None

        async def _stream_updates(self, resp, model_id, finish_reason):
            await self.before_reply()
            async for update in super()._stream_updates(resp, model_id, finish_reason):
                self.mark_refusal(update)
                yield update

        async def _mock_response(self, resp, model_id, finish_reason, on_text):
            await self.before_reply()
            response = await super()._mock_response(resp, model_id, finish_reason, on_text)
            self.mark_refusal(response)
            return response

    initial_text = "I cannot approve." if reason is None else "APPROVE"
    parent = Client(
        responses=[
            MockResponse(tool_calls=[start_child("check stock")]),
            MockResponse(text="" if blank else initial_text, finish_reason=reason or ""),
            MockResponse(text="APPROVE" if disconnect else "HOLD"),
            MockResponse(text="fresh"),
        ]
    )
    child = Client(responses=[MockResponse(text="private finding")])
    project = make_workdir(tmp_path)
    patch_runtime(monkeypatch, [MockChatClient(), parent] if is_workflow else [parent], builtin_tools=True)
    monkeypatch.setattr(child_tools, "create_client", create_autospec(child_tools.create_client, return_value=child))
    host = make_host(
        tmp_path,
        project=project,
        profiles=_report_profiles(),
        stream=stream,
        settings=Settings(model_profile="mock-profile", max_transient_retries=0),
    )
    return host, project, parent, child, initial_text


@pytest.mark.parametrize("mode", ["text", "json", "workflow", "progress", "workflow_text"])
@pytest.mark.parametrize(
    "reason, blank",
    [
        ("length", False),
        ("content_filter", False),
        ("length", True),
        ("content_filter", True),
        ("stop", False),
        pytest.param(None, False, id="refusal_without_reason"),
    ],
)
@pytest.mark.parametrize("failed", [False, True])
def test_report_delivery(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mode, reason, blank, failed):
    """Hold the child until the parent has sent its next request, then let the report queue before replying."""
    is_workflow = mode in ("workflow", "workflow_text")
    host, project, parent, child, initial_text = _report_host(
        tmp_path, monkeypatch, stream=mode != "text", is_workflow=is_workflow, reason=reason, blank=blank, failed=failed
    )
    cli = workflow if is_workflow else run
    monkeypatch.setattr(cli, "ChrysSessionHost", create_autospec(ChrysSessionHost, return_value=host))
    monkeypatch.setattr(headless, "prepare_runtime", _settings)
    if is_workflow:
        write_workflow(project, "clearance", _WORKFLOW)
        args = ["run", "clearance", "--trust", "--json" if mode == "workflow" else "--quiet", "--input", "Review"]
    else:
        args = ["Review", "--agent", "Headless", *{"json": ["--json"], "text": ["--quiet"], "progress": []}[mode]]
    code = cli.main(args)
    out, err = capsys.readouterr()
    delivered = reason == "stop"
    assert parent.call_count == (3 if delivered else 2), (out, err)
    assert child.call_count == 1
    assert not any(sub_agent_notice(m) == "report" for m in parent.call_history[1][0])
    reports = [m for messages, _ in parent.call_history for m in messages if sub_agent_notice(m) == "report"]
    assert len(reports) == int(delivered)
    if delivered:
        assert json.loads(reports[0].text.split("\n", 1)[1])[0]["status"] == ("failed" if failed else "completed")
    assert "private finding" not in out + err and "private failure" not in out + err
    if blank:
        assert code == 1, (out, err)
        if mode == "workflow":
            assert json.loads(out)["outputs"] == []
        else:
            assert out == "" and err
        return

    assert code == 0, (out, err)
    reply = "HOLD" if delivered else initial_text
    receipt = (
        None
        if delivered
        else {
            "unsent_subagent_reports": {
                "finish_reason": reason,
                "completed": int(not failed),
                "failed": int(failed),
                "cancelled": 0,
            }
        }
    )
    if mode == "workflow":
        (output,) = json.loads(out)["outputs"]
        assert output["data"] == {"reply": reply, "receipt": receipt}
        assert output["text"] == ("HOLD" if delivered else "REVIEW")
    elif mode == "json":
        payload = json.loads(out)
        assert payload.pop("result") == reply
        assert payload.pop("session_id") and payload.pop("duration") >= 0
        assert payload == (receipt or {})
    else:
        assert out == ("REVIEW" if is_workflow and not delivered else reply) + "\n"
        if delivered:
            assert "did not receive" not in err
        else:
            assert err.count("did not receive") == 1
            if reason is None:
                assert "tool_calls" not in err
            else:
                assert reason in err
            assert f"{int(not failed)} completed, {int(failed)} failed" in err


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("reopen", [False, True])
async def test_sdk_retry_retains_only_the_failed_turns_unsent_reports(tmp_path, monkeypatch, stream, reopen):
    host, _, parent, child, _ = _report_host(tmp_path, monkeypatch, stream=stream, is_workflow=False, disconnect=True)
    try:
        assert (await host.turns.prompt("Review")).kind == "error"
        if reopen:
            await host.restore_session(host.session_id)
        result = await host.turns.retry()
        assert result.final_text == "APPROVE"
        assert parent.call_count == 3 and child.call_count == 1
        assert result.unsent_subagent_reports and result.unsent_subagent_reports.completed == 1
        fresh = await host.turns.prompt("Next")
        assert fresh.final_text == "fresh"
        assert fresh.unsent_subagent_reports is None
    finally:
        await host.shutdown()


async def test_retry_after_early_stop_does_not_inherit_the_previous_receipt(tmp_path, monkeypatch):
    host, _, parent, _, _ = _report_host(tmp_path, monkeypatch, stream=True, is_workflow=False)

    async def stop_before_request(event):
        await host.event_bus.unsubscribe(RollbackSnapshotsChanged, stop_before_request)
        await host.event_bus.publish(UserInterrupt(session_id=host.session_id))

    try:
        assert (await host.turns.prompt("Review")).unsent_subagent_reports
        await host.event_bus.subscribe(RollbackSnapshotsChanged, stop_before_request)
        assert (await host.turns.prompt("Another task")).kind == "cancelled"
        assert parent.call_count == 2
        result = await host.turns.retry()
        assert result.final_text == "HOLD"
        assert result.unsent_subagent_reports is None
    finally:
        await host.shutdown()


@pytest.mark.parametrize("json_mode", [False, True])
def test_workflow_retry_preserves_the_receipt_for_the_next_node(tmp_path, monkeypatch, capsys, json_mode):
    host, project, parent, child, _ = _report_host(
        tmp_path, monkeypatch, stream=True, is_workflow=True, disconnect=True
    )
    script = _WORKFLOW.replace(b"import WorkflowBuilder", b"import Retry, WorkflowBuilder").replace(
        b'profile="Headless")', b'profile="Headless", retry=Retry(max_attempts=2, backoff=0))'
    )
    write_workflow(project, "clearance", script)
    monkeypatch.setattr(workflow, "ChrysSessionHost", create_autospec(ChrysSessionHost, return_value=host))
    monkeypatch.setattr(headless, "prepare_runtime", _settings)
    code = workflow.main(["run", "clearance", "--trust", "--json" if json_mode else "--quiet", "--input", "Review"])
    out, err = capsys.readouterr()
    assert code == 0 and parent.call_count == 3 and child.call_count == 1
    assert "private finding" not in out + err
    if json_mode:
        (decision,) = json.loads(out)["outputs"]
        assert decision["text"] == "REVIEW"
        assert decision["data"]["receipt"]["unsent_subagent_reports"]["completed"] == 1
    else:
        assert out.strip() == "REVIEW"
        assert err.count("did not receive") == 1


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("delivered", [False, True])
async def test_retry_after_interrupted_parent_recovers_only_undelivered_reports(
    tmp_path, monkeypatch, stream, delivered
):
    from shutil import copytree, ignore_patterns

    from chrys.app.acp.history import replay_session_history
    from chrys.app.tui.widgets.chat.delegations import load_delegation
    from chrys.service.state.store import SESSION_RECOVERY_FILE_NAME, JsonFileStateStore
    from tests.app.acp._server_fakes import _FakeClient
    from tests.support.secure_files import plant_owner_only_bytes

    host, project, parent, _, _ = _report_host(
        tmp_path, monkeypatch, stream=stream, is_workflow=False, reason="stop" if delivered else "length"
    )
    store = JsonFileStateStore(tmp_path / "sessions")
    before_reply = parent.before_reply
    saved = tmp_path / "in-flight"
    capture_call = 3 if delivered else 2

    def copy_artifact(source, destination):
        # A plain Windows copy can belong to Administrators on an elevated
        # runner. Recreate the ownership of the live session's audit files.
        plant_owner_only_bytes(Path(destination), Path(source).read_bytes())
        return destination

    async def snapshot():
        await before_reply()
        if parent.call_count == capture_call:
            await host.engine.writer.flush()
            # A running writer holds an exclusive byte-range lock on Windows.
            # That process-local lock does not survive a crash.
            await asyncio.to_thread(
                copytree,
                store.session_dir(host.session_id),
                saved,
                copy_function=copy_artifact,
                ignore=ignore_patterns("writer.lock"),
            )

    monkeypatch.setattr(parent, "before_reply", snapshot)
    try:
        first = await host.turns.prompt("Review")
        assert first.kind == "end_turn"
        assert (first.unsent_subagent_reports is None) == delivered
        sid = host.session_id
    finally:
        await host.shutdown()

    # Restore exactly the files available before the parent received its reply.
    assert (saved / SESSION_RECOVERY_FILE_NAME).exists()
    root = store.session_dir(sid)
    root.rename(tmp_path / "post-shutdown")
    saved.rename(root)
    reopened = make_host(tmp_path, project=project, profiles=_report_profiles(), stream=stream)
    try:
        await reopened.start()
        await reopened.restore_session(sid)
        result = await reopened.turns.retry()
        assert result.kind == "end_turn"
        messages = parent.call_history[capture_call][0]
        assert sum(sub_agent_notice(m) == "report" for m in messages) == int(delivered)
        (run_id,) = [
            json.loads(c.result)["run_id"] for m in messages for c in m.contents if c.type == "function_result"
        ]
        client = _FakeClient()
        await replay_session_history(client, store, sid)
        (final,) = [n.update for n in client.updates if getattr(n.update, "raw_output", None) == "private finding"]
        replay = await load_delegation(root, "Child", run_id, "completed" if delivered else "", session_id=sid)
        assert final.field_meta["chrys"].get("reportUnsent", False) is not delivered
        assert replay.report_unsent is not delivered
        if delivered:
            assert result.unsent_subagent_reports is None
        else:
            assert result.unsent_subagent_reports and result.unsent_subagent_reports.completed == 1
    finally:
        await reopened.shutdown()
