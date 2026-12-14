# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP display text must survive both the SDK's ASCII escapes and a strict UTF-8 JSON write."""

from __future__ import annotations

import json
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import pytest
from acp import RequestError
from acp.helpers import text_block
from acp.utils import serialize_params
from pydantic import BaseModel

from chrys.app.acp.bridge import AcpEventBridge
from chrys.app.acp.history import replay_session_history
from chrys.app.acp.hook_confirmations import confirmation_tool_call
from chrys.app.acp.json_values import wire_profile_id
from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import _session_info
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    ApprovalReviewed,
    Error,
    HookConfirmationRequest,
    InvocationContentDelta,
    InvocationStarted,
    InvocationToolCallProgress,
    InvocationToolCallResult,
    InvocationToolCallStart,
    InvocationToolCallStatusUpdated,
    QuestionToUser,
    SandboxAccessDenied,
    SessionTitleUpdated,
    TodoListUpdated,
    Warning,
    WorkspaceUpdated,
)
from chrys.foundation.models.approval_reuse import ApprovalReuseOffer
from chrys.foundation.models.ask_user import AskUserQuestion
from chrys.foundation.models.hook_confirmations import HookArgumentChange
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.todos import TodoItem
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_READ, KIND_FILESYSTEM_WRITE, KIND_SHELL
from chrys.foundation.tool_result_metadata import TOOL_FAILED_METADATA_KEY, TOOL_RESULT_METADATA_KEY
from chrys.kernel import Content
from chrys.orchestration.session_host import EndTurn, Refused
from chrys.service.acp_client.protocol import parse_protocol_json
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.state.folds import FoldItem
from chrys.service.state.store import ChatSessionMeta, SessionTranscript, StateStore
from tests.app.acp._server_fakes import _FakeClient, _FakeHost, _FakeManager
from tests.app.acp._session_manager_fakes import _profile_manager
from tests.support.acp_wire import acp_outgoing_json

_TURN = InvocationOrigin("turn", "s1", "turn-1", None)
_CHILD = InvocationOrigin("sub_agent", "s1", "child", _TURN)
_RAW = "/tmp/\udc80\ud83d\ude00\ud800"
_SHOWN = "/tmp/\\udc80😀\\ud800"


def _wire(payload: BaseModel | dict[str, Any]) -> dict[str, Any]:
    """Encode the original payload twice. An ASCII round trip alone joins pairs for us."""
    decoded = acp_outgoing_json(payload)
    params = serialize_params(payload) if isinstance(payload, BaseModel) else payload
    raw = json.dumps(params, ensure_ascii=False, allow_nan=False).encode("utf-8")
    assert parse_protocol_json(raw) == decoded
    return decoded


def _server(host: _FakeHost) -> tuple[ChrysAcpServer, _FakeClient]:
    server = ChrysAcpServer(_FakeManager(host), initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    return server, client


@pytest.mark.parametrize(
    ("name", "kind", "args", "title"),
    [
        ("read_file", KIND_FILESYSTEM_READ, {"path": _RAW}, _SHOWN),
        ("write_file", KIND_FILESYSTEM_WRITE, {"path": _RAW}, _SHOWN),
        ("edit_file", KIND_FILESYSTEM_WRITE, {"path": _RAW}, _SHOWN),
        ("zsh", KIND_SHELL, {"command": f"\n cat {_RAW}\nmore"}, f"cat {_SHOWN}"),
        (f"custom_{_RAW}", "", {}, f"custom {_SHOWN}"),
        ("x" * 159 + "\ud83d\ude00", "", {}, "x" * 159 + "😀"),
        ("x" * 158 + "\ud83d\ude00yz", "", {}, "x" * 158 + "😀…"),
        ("x" * 153 + "\udc80yz", "", {}, "x" * 153 + "\\udc80…"),
    ],
    ids=["read", "write", "edit", "shell", "fallback", "pair-fits", "pair-at-cut", "escaped-length"],
)
def test_live_card_title_uses_wire_characters(name: str, kind: str, args: dict[str, str], title: str) -> None:
    original = dict(args)
    event = InvocationToolCallStart(origin=_TURN, call_id="c", tool_name=name, tool_kind=kind, args=args)

    [update] = AcpEventBridge().updates_for_event(event)
    card = _wire(update)

    assert card["title"] == title
    assert card["rawInput"] == {key: value.replace(_RAW, _SHOWN) for key, value in original.items()}
    assert event.args is args and args == original
    assert event.tool_name == name


@pytest.mark.parametrize(
    ("summary", "title"),
    [("", _SHOWN), (f"  inspect\n{_RAW}", f"inspect {_SHOWN}"), ("x" * 158 + "\ud83d\ude00yz", "x" * 158 + "😀…")],
    ids=["path", "summary", "summary-at-cut"],
)
async def test_reviewed_permission_keeps_the_original_request(summary: str, title: str) -> None:
    request = ApprovalRequest(
        request_id="r",
        call_id="c",
        tool_name=f"read_{_RAW}",
        tool_kind=KIND_FILESYSTEM_READ,
        args={"path": _RAW},
        file_referent=_RAW,
        intent_summary=summary,
        judging=True,
    )
    review = ApprovalReviewed(request_id="r", approved=False, reason=_RAW)
    host = _FakeHost(EventBus(), events=[request, review], outcome=EndTurn())
    server, client = _server(host)
    responses: list[ApprovalResponse] = []

    async def collect(response: ApprovalResponse) -> None:
        responses.append(response)

    await host.event_bus.subscribe(ApprovalResponse, collect)
    try:
        response = await server.prompt([text_block("inspect")], session_id="s1")
    finally:
        await host.event_bus.unsubscribe(ApprovalResponse, collect)

    assert response.stop_reason == "end_turn"
    assert [item.approved for item in responses] == [True]
    assert _wire(dict(client.ext_notifications)["chrys/approval_reviewed"])["reason"] == _SHOWN
    [permission] = client.permission_requests
    card = _wire(permission)["toolCall"]
    assert card["title"] == title
    assert card["rawInput"] == {"path": _SHOWN, "symlink_referent": _SHOWN}
    assert card["rawOutput"] == _SHOWN
    assert card["_meta"]["chrys"]["toolName"] == f"read_{_SHOWN}"
    assert request.intent_summary == summary and review.reason == _RAW
    assert request.args == {"path": _RAW} and request.file_referent == _RAW


async def test_sandbox_denial_escapes_text_without_changing_the_event() -> None:
    event = SandboxAccessDenied(session_id="s1", path=_RAW, tool=f"read_{_RAW}", tool_call_id=f"call_{_RAW}")
    server, client = _server(_FakeHost(EventBus()))

    await server._handle_event("s1", event, AcpEventBridge(), {})

    notice = _wire(dict(client.ext_notifications)["chrys/sandbox_denied"])
    assert notice["path"] == _SHOWN
    assert notice["tool"] == f"read_{_SHOWN}"
    assert notice["toolCallId"] == f"call_{_SHOWN}"
    assert (event.path, event.tool, event.tool_call_id) == (_RAW, f"read_{_RAW}", f"call_{_RAW}")


@pytest.mark.parametrize("kind", ["sandbox.read", "sandbox.write"])
async def test_sandbox_permission_escapes_the_folder_without_changing_the_offer(kind: str) -> None:
    offer = ApprovalReuseOffer(kind="read_folder", targets=(_RAW,))
    event = ApprovalRequest(request_id="r", tool_name="read_file", presentation_kind=kind, reuse_offer=offer)
    server, client = _server(_FakeHost(EventBus()))

    await server._request_permission("s1", event)

    [permission] = client.permission_requests
    request = _wire(permission)
    assert request["toolCall"]["rawInput"]["grant_folder"] == _SHOWN
    [option] = [item for item in request["options"] if item["optionId"] == "allow_session"]
    assert option["name"] == f"Allow this folder for the session ({_SHOWN})"
    assert offer.targets == (_RAW,)


async def test_tool_output_and_hosted_metadata_are_safe_through_the_end_of_a_turn() -> None:
    start = InvocationToolCallStart(origin=_TURN, call_id=_RAW, tool_kind=KIND_SHELL, tool_name="zsh")
    progress = InvocationToolCallProgress(origin=_TURN, call_id=_RAW, lines=["reading", _RAW])
    result = InvocationToolCallResult(origin=_TURN, call_id=_RAW, result=f"{_RAW}\n[exit_code: 2]")
    status = InvocationToolCallStatusUpdated(
        origin=_TURN,
        call_id="hosted",
        status="failed",
        provider_hosted=True,
        metadata={"result_text": _RAW, "provider_call_id": _RAW},
    )
    server, client = _server(_FakeHost(EventBus(), events=[start, progress, result, status], outcome=EndTurn()))

    response = await server.prompt([text_block("run")], session_id="s1")

    assert response.stop_reason == "end_turn"
    cards = [_wire(item)["update"] for item in client.updates]
    assert [card["toolCallId"] for card in cards] == [_SHOWN, _SHOWN, _SHOWN, "hosted"]
    assert [card["status"] for card in cards] == ["in_progress", "in_progress", "failed", "failed"]
    assert cards[-1]["_meta"]["chrys"]["providerCallId"] == _SHOWN
    expected = [f"reading\n{_SHOWN}", f"{_SHOWN}\n[exit_code: 2]", _SHOWN]
    assert [card["rawOutput"] for card in cards[1:]] == expected
    assert [card["content"][0]["content"]["text"] for card in cards[1:]] == expected
    assert progress.lines == ["reading", _RAW] and result.result == f"{_RAW}\n[exit_code: 2]"
    assert start.call_id == _RAW and status.metadata["result_text"] == _RAW


async def test_sub_agent_notifications_keep_the_full_result_and_notes_clamp_only_the_preview() -> None:
    start = InvocationStarted(origin=_CHILD, agent_name=_RAW, parent_call_id="parent")
    call = InvocationToolCallStart(origin=_CHILD, agent_name=_RAW, tool_name=_RAW, call_id="c", args={"path": _RAW})
    raw = "x" * 158 + "\ud83d\ude00yz\n" + _RAW
    result = InvocationToolCallResult(origin=_CHILD, agent_name=_RAW, tool_name=_RAW, call_id="c", result=raw)
    server, client = _server(_FakeHost(EventBus(), events=[start, call, result], outcome=EndTurn()))

    await server.prompt([text_block("delegate")], session_id="s1")

    notices = {method: _wire(params) for method, params in client.ext_notifications}
    assert notices["chrys/sub_agent_invocation_start"]["agentName"] == _SHOWN
    assert notices["chrys/sub_agent_tool_call_start"]["args"] == {"path": _SHOWN}
    assert notices["chrys/sub_agent_tool_call_result"]["toolName"] == _SHOWN
    assert notices["chrys/sub_agent_tool_call_result"]["result"] == "x" * 158 + "😀yz\n" + _SHOWN
    cards = [_wire(item)["update"] for item in client.updates]
    assert [card["rawOutput"] for card in cards] == [
        f"Sub-agent {_SHOWN} started.",
        f"Sub-agent {_SHOWN} started tool {_SHOWN}.",
        f"Sub-agent {_SHOWN} completed tool {_SHOWN}: " + "x" * 158 + "😀…",
    ]
    assert all(card["rawOutput"] == card["content"][0]["content"]["text"] for card in cards)
    assert call.args["path"] == _RAW and result.result == raw


@pytest.mark.parametrize("again", [False, True])
def test_hook_tool_card_shows_safe_arguments_and_changes(again: bool) -> None:
    value = "x" * 196 + "\ud83d\ude00yz"
    change = HookArgumentChange(_RAW, _RAW, "y" * 118 + "\ud83d\ude00yz")
    event = HookConfirmationRequest(
        request_id="r",
        operation_id="op",
        run_id="run",
        revision=2,
        subject="tool",
        hook_id=_RAW,
        reason=_RAW,
        tool_name=_RAW,
        arguments={_RAW: _RAW, "value": value},
        asked_again=again,
        changed_arguments=(change,) if again else (),
    )

    card = _wire(confirmation_tool_call(event))

    assert f"Hook '{_SHOWN}' asks: {_SHOWN} — run {_SHOWN}" in card["title"]
    assert card["rawInput"] == {"tool": _SHOWN, "args": {_SHOWN: _SHOWN, "value": "x" * 196 + "😀yz"}}
    body = card["content"][0]["content"]["text"]
    assert f'"{_SHOWN}": "{_SHOWN}"' in body
    assert '"value": "' + "x" * 196 + '😀…"' in body
    if again:
        assert card["title"].endswith(f"{_SHOWN} is now " + "y" * 118 + "😀…?")
        assert f"{_SHOWN}: {_SHOWN} → " + "y" * 118 + "😀yz" in body
    assert event.arguments == {_RAW: _RAW, "value": value}


def test_hook_message_is_normalized_before_both_dialog_limits() -> None:
    raw = "a" * 118 + "\ud83d\ude00" + "b" * 375 + "\udc80z"
    event = HookConfirmationRequest(
        request_id="r",
        operation_id="op",
        run_id="run",
        revision=1,
        subject="input",
        hook_id="check",
        input_text=raw,
    )

    card = _wire(confirmation_tool_call(event))

    assert card["title"].endswith("a" * 118 + '😀…"?')
    assert card["content"][0]["content"]["text"].endswith("a" * 118 + "😀" + "b" * 375 + "\\udc80…")
    assert event.input_text == raw


async def test_replay_and_history_preserve_the_transcript_and_tool_status() -> None:
    call = Content.from_function_call("c", f"read_{_RAW}", arguments=json.dumps({"path": _RAW}))
    result = Content.from_function_result("c", result=f"Error: {_RAW}")
    result.additional_properties[TOOL_RESULT_METADATA_KEY] = {TOOL_FAILED_METADATA_KEY: False}
    other = Content.from_function_call("other", "tool", arguments={_RAW: [_RAW]})
    # Older transcripts can carry the structured result itself. The current factory stringifies it.
    structured = Content("function_result", call_id="other", result={"path": _RAW})
    structured.additional_properties[TOOL_RESULT_METADATA_KEY] = {TOOL_FAILED_METADATA_KEY: True}
    transcript = SessionTranscript(
        messages=[
            {"role": "user", "contents": [Content.from_text(_RAW).to_dict()]},
            {
                "role": "assistant",
                "contents": [
                    Content.from_text_reasoning(text=_RAW).to_dict(),
                    Content.from_text(_RAW).to_dict(),
                    call.to_dict(),
                    other.to_dict(),
                ],
            },
            {"role": "tool", "contents": [result.to_dict(), structured.to_dict()]},
        ],
        turns=[],
        folds=[FoldItem(context_id="fold", summary=_RAW)],
    )
    original = deepcopy(transcript)
    manager = _FakeManager(_FakeHost(EventBus()))
    manager.state_store = create_autospec(StateStore, instance=True)
    manager.state_store.load_session_transcript.return_value = transcript
    server = ChrysAcpServer(manager, initial_vision=False)
    client = _FakeClient()

    await replay_session_history(
        client, manager.state_store, "s1", tool_kind_resolver=lambda _name: KIND_FILESYSTEM_READ
    )
    history = _wire(await server.ext_method("session/history", {"sessionId": "s1"}))

    assert _wire(dict(client.ext_notifications)["chrys/context_compressed"])["summary"] == _SHOWN
    user, thought, answer, start, nested, end, failed = [_wire(item)["update"] for item in client.updates]
    assert [item["content"]["text"] for item in (user, thought, answer)] == [_SHOWN] * 3
    assert start["title"] == f"read {_SHOWN}" and start["rawInput"] == {"path": _SHOWN}
    assert nested["rawInput"] == {_SHOWN: [_SHOWN]}
    assert end["status"] == "completed"
    assert end["rawOutput"] == end["content"][0]["content"]["text"] == f"Error: {_SHOWN}"
    assert failed["status"] == "failed" and failed["rawOutput"] == {"path": _SHOWN}
    assert history["compressedBlocks"][0]["summary"] == _SHOWN
    assert history["messages"][-1]["message"]["contents"][1]["result"] == {"path": _SHOWN}
    assert transcript == original


async def test_hosted_replay_limits_only_display_text_after_joining_pairs() -> None:
    raw = "x" * 3998 + "\ud83d\ude00yz" + _RAW
    call = Content.from_hosted_tool_call(_RAW, tool_name="lookup", arguments={"path": _RAW})
    result = Content.from_hosted_tool_result(_RAW, result=raw, status="completed")
    store = create_autospec(StateStore, instance=True)
    store.load_session_transcript.return_value = SessionTranscript(
        [{"role": "assistant", "contents": [call.to_dict(), result.to_dict()]}], []
    )
    client = _FakeClient()

    await replay_session_history(client, store, "s1")

    start, end = [_wire(item)["update"] for item in client.updates]
    assert start["rawInput"] == {"path": _SHOWN}
    assert end["_meta"]["chrys"]["providerCallId"] == _SHOWN
    assert end["rawOutput"] == "x" * 3998 + "😀yz" + _SHOWN
    assert end["content"][0]["content"]["text"] == "x" * 3998 + "😀…"


def test_session_list_and_live_title_agree_without_changing_paths() -> None:
    now = datetime.now(UTC)
    meta = ChatSessionMeta(
        session_id="s1",
        agent_profile="Code",
        agent_display_name=_RAW,
        message_count=1,
        created_at=now,
        updated_at=now,
        primary_cwd=_RAW,
        working_dirs=[_RAW],
        generated_title=_RAW,
    )
    event = SessionTitleUpdated(session_id="s1", display_title=meta.display_title)

    info = _wire(_session_info(meta, meta.primary_cwd, meta.working_dirs))
    [update] = AcpEventBridge().updates_for_event(event)

    assert info["title"] == _wire(update)["title"] == _SHOWN
    assert info["cwd"] == info["_meta"]["agent_display_name"] == _SHOWN
    assert info["additionalDirectories"] == [_SHOWN]
    assert meta.primary_cwd == event.display_title == meta.generated_title == _RAW
    assert meta.working_dirs == [_RAW]


async def test_model_names_in_session_and_extension_replies_keep_the_original_profile(monkeypatch) -> None:
    profile = {"id": _RAW, "name": _RAW, "modelId": _RAW}
    manager = _FakeManager(_FakeHost(EventBus()))
    monkeypatch.setattr(manager, "list_model_profiles", lambda: [profile])
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    session = _wire(await server.new_session(cwd="/workspace"))
    models = _wire(await server.ext_method("profiles/models/list", {}))

    assert session["models"]["availableModels"] == [
        {"modelId": wire_profile_id(_RAW), "name": _SHOWN, "description": _SHOWN}
    ]
    assert models == {"models": [{"id": _SHOWN, "name": _SHOWN, "modelId": _SHOWN}]}
    assert profile == {"id": _RAW, "name": _RAW, "modelId": _RAW}


async def test_compact_profile_error_joins_a_pair_before_cutting_the_selector() -> None:
    server = ChrysAcpServer(_profile_manager("Code", AgentProfileRegistry()), initial_vision=False)
    selector = "x" * 73 + "\ud83d\ude00" + "y" * 500

    with pytest.raises(RequestError) as failed:
        await server.ext_method("profiles/agents/read", {"name": selector})

    error = _wire(failed.value.to_error_obj())
    assert error["message"] == 'Agent profile not found: "' + "x" * 73 + '😀yyyyy…".'
    assert "x" * 73 + "😀" + "y" * 500 in error["data"]["details"]


async def test_streamed_text_plan_questions_and_workspace_updates_are_safe() -> None:
    workspace = WorkspaceUpdated(primary_cwd=_RAW, working_dirs=[_RAW], reference_files=[_RAW])
    question = QuestionToUser(request_id="r", caller_name=_RAW, questions=(AskUserQuestion(_RAW),))
    host = _FakeHost(
        EventBus(),
        events=[
            InvocationContentDelta(origin=_TURN, segment_id=_RAW, channel="answer", text=_RAW),
            TodoListUpdated(items=[TodoItem(content=_RAW)]),
            question,
            workspace,
            Warning(message=_RAW),
        ],
        outcome=EndTurn(),
    )
    server, client = _server(host)

    await server.prompt([text_block("inspect")], session_id="s1")

    chunk, plan = [_wire(item)["update"] for item in client.updates]
    assert chunk["content"]["text"] == chunk["_meta"]["chrys"]["segmentId"] == _SHOWN
    assert plan["entries"][0]["content"] == _SHOWN
    params = _wire(dict(client.input_requests)["chrys/request_input"])
    assert params["callerName"] == params["questions"][0]["question"] == _SHOWN
    notices = {method: _wire(params) for method, params in client.ext_notifications}
    assert notices["chrys/warning"]["message"] == _SHOWN
    assert notices["chrys/workspace_updated"]["workingDirs"] == [_SHOWN]
    assert workspace.working_dirs == [_RAW] and question.questions[0].question == _RAW


async def test_refusal_message_and_response_report_the_same_cause() -> None:
    error = Error(code="refused", message=_RAW, refused_input="prompt")
    server, client = _server(_FakeHost(EventBus(), events=[error], outcome=Refused(error=error)))

    response = await server.prompt([text_block("inspect")], session_id="s1")

    assert _wire(response)["_meta"]["chrys"]["message"] == _SHOWN
    assert _wire(dict(client.ext_notifications)["chrys/error"])["message"] == _SHOWN
    [notice] = client.updates
    assert _wire(notice)["update"]["content"]["text"] == f"Input rejected: {_SHOWN}"
    assert error.message == _RAW


async def test_hosted_images_and_artifacts_are_safe_live_and_on_replay() -> None:
    image = Content.from_uri(f"file://{_RAW}.png", media_type="image/png")
    attachment = Content.from_uri(f"file://{_RAW}", media_type="text/plain")
    attachment.name = _RAW
    live = InvocationToolCallResult(
        origin=_TURN,
        provider_hosted=True,
        call_id="c",
        image_contents=[image],
        artifacts=[{"name": _RAW, "path": attachment.uri}, {"name": _RAW}],
    )
    [update] = AcpEventBridge().updates_for_event(live)
    result = Content.from_hosted_tool_result(
        "c", status="completed", items=[image, attachment, Content.from_hosted_file("f", name=_RAW)]
    )
    store = create_autospec(StateStore, instance=True)
    store.load_session_transcript.return_value = SessionTranscript(
        [{"role": "assistant", "contents": [result.to_dict()]}], []
    )
    client = _FakeClient()

    await replay_session_history(client, store, "s1")

    for card in (_wire(update), _wire(client.updates[-1])["update"]):
        picture, link, text = [block["content"] for block in card["content"]]
        assert picture["uri"] == f"file://{_SHOWN}.png"
        assert link["uri"] == f"file://{_SHOWN}" and link["name"] == _SHOWN
        assert text["text"] == f"Hosted artifact: {_SHOWN}"
    assert image.uri == f"file://{_RAW}.png" and live.artifacts[0]["name"] == _RAW


async def test_mutation_diff_and_rollback_round_trip_with_path_keys_and_collision_rejection() -> None:
    from chrys.foundation.events.types import RollbackResult
    from chrys.service.mutations.types import (
        FileHashDiff,
        FileMutation,
        MutationOp,
        MutationSource,
        TurnMutations,
    )

    raw_path = "file-\udc80"
    literal_path = r"file-\udc80"

    class _BlobStore:
        def __init__(self) -> None:
            self.blobs = {
                "h1a": b"before-raw",
                "h1b": b"after-raw",
                "h2a": b"before-literal",
                "h2b": b"after-literal",
            }

        def read_blob(self, digest: str) -> bytes | None:
            return self.blobs.get(digest)

    class _Tracker:
        store = _BlobStore()

        def get_session_file_summary(self) -> dict[str, FileHashDiff]:
            return {
                raw_path: FileHashDiff(before="h1a", after="h1b"),
                literal_path: FileHashDiff(before="h2a", after="h2b"),
            }

        def get_turn_file_summary(self, _turn: int) -> dict[str, FileHashDiff]:
            return self.get_session_file_summary()

        def get_all_turns(self) -> list[TurnMutations]:
            return [
                TurnMutations(
                    turn_id=1,
                    mutations=[
                        FileMutation(
                            path=raw_path,
                            operation=MutationOp.MODIFY,
                            source=MutationSource.WRITE_FILE,
                            tool_call_id="c1",
                            timestamp=1.0,
                            before_hash="h1a",
                            after_hash="h1b",
                        ),
                        FileMutation(
                            path=literal_path,
                            operation=MutationOp.MODIFY,
                            source=MutationSource.WRITE_FILE,
                            tool_call_id="c2",
                            timestamp=2.0,
                            before_hash="h2a",
                            after_hash="h2b",
                        ),
                    ],
                )
            ]

    host = _FakeHost(EventBus())
    host.engine.mutation_tracker = _Tracker()
    manager = _FakeManager(host)
    rollback_calls: list[list[str] | None] = []

    async def _rollback(
        session_id: str, *, target_turn: int, revert_changes: bool, selected_paths: list[str] | None, synchronize=None
    ):
        rollback_calls.append(selected_paths)
        return RollbackResult(
            session_id=session_id,
            target_turn=target_turn,
            rolled_back_user_text="retry",
            files_reverted=1,
            superseded_turn_ids=(),
            restore_results=(),
            exclusions=(),
            warnings=(),
        )

    manager.rollback = _rollback
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    muts = _wire(await server.ext_method("session/mutations", {"sessionId": "s1"}))
    raw_entry, lit_entry = muts["turns"][0]["mutations"]
    assert raw_entry["path"] == lit_entry["path"] == r"file-\udc80"
    assert raw_entry["pathKey"] != lit_entry["pathKey"]

    diff_raw = _wire(
        await server.ext_method("session/diff", {"sessionId": "s1", "turn": 1, "pathKey": raw_entry["pathKey"]})
    )
    assert [e["afterText"] for e in diff_raw["entries"]] == ["after-raw"]

    diff_lit = _wire(
        await server.ext_method("session/diff", {"sessionId": "s1", "turn": 1, "pathKey": lit_entry["pathKey"]})
    )
    assert [e["afterText"] for e in diff_lit["entries"]] == ["after-literal"]

    with pytest.raises(RequestError):
        await server.ext_method("session/diff", {"sessionId": "s1", "turn": 1, "path": literal_path})

    with pytest.raises(RequestError):
        await server.ext_method(
            "session/rollback",
            {
                "sessionId": "s1",
                "targetTurn": 1,
                "revertChanges": True,
                "selectedPaths": [raw_entry["path"]],
            },
        )
    assert rollback_calls == []

    await server.ext_method(
        "session/rollback",
        {
            "sessionId": "s1",
            "targetTurn": 1,
            "revertChanges": True,
            "selectedPathKeys": [raw_entry["pathKey"]],
        },
    )
    assert rollback_calls == [[raw_path]]

    # Single-file colliding case: only raw_path is tracked -> pathKey succeeds, legacy display path rejects.
    class _SingleTracker(_Tracker):
        def get_session_file_summary(self) -> dict[str, FileHashDiff]:
            return {raw_path: FileHashDiff(before="h1a", after="h1b")}

    host.engine.mutation_tracker = _SingleTracker()
    single_diff = _wire(
        await server.ext_method("session/diff", {"sessionId": "s1", "turn": 1, "pathKey": raw_entry["pathKey"]})
    )
    assert [e["afterText"] for e in single_diff["entries"]] == ["after-raw"]
    with pytest.raises(RequestError):
        await server.ext_method("session/diff", {"sessionId": "s1", "turn": 1, "path": literal_path})


async def test_model_profile_list_read_and_set_model_round_trip_with_lone_surrogate(tmp_path) -> None:
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from chrys.foundation.events.types import ModelProfileSwitched
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    models_dir = tmp_path / "models"
    models_dir.mkdir()
    (models_dir / "surrogate.yaml").write_text(
        'id: "m\\udc80"\nname: "Model Surrogate"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\n',
        encoding="utf-8",
    )
    registry = ModelProfileRegistry()
    registry.load_all(models_dir)
    assert registry.get("m\udc80") is not None

    host = _FakeHost(EventBus())
    manager = _profile_manager("Code", AgentProfileRegistry())
    manager._model_registry = registry
    manager.load_registries = lambda: None
    manager.get = lambda _sid: SimpleNamespace(session_id="s1", host=host, profile_name="Code")

    @asynccontextmanager
    async def _noop_mutating(_session):
        yield

    switched_commands: list[Any] = []

    async def _capture_mutation(_session, command, _event_type, **_kwargs):
        switched_commands.append(command)
        host.engine.runtime_details.model.profile_id = command.profile_id
        return ModelProfileSwitched(session_id="s1", model_profile_id=command.profile_id)

    manager._mutating_session = _noop_mutating
    manager._await_runtime_mutation_locked = _capture_mutation

    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    listed = _wire(await server.ext_method("profiles/models/list", {}))
    assert len(listed["models"]) == 1
    wire_id = listed["models"][0]["id"]
    assert wire_id.startswith("profile-b64:")

    read_back = _wire(await server.ext_method("profiles/models/read", {"id": wire_id}))
    assert read_back["profile"]["id"] == wire_id

    await server.set_session_model(model_id=wire_id, session_id="s1")
    assert len(switched_commands) == 1
    assert switched_commands[0].profile_id == "m\udc80"
    assert server._session_model_state("s1").current_model_id == wire_id


async def test_model_profile_disambiguates_surrogate_pair_and_emoji_ids_across_crud_and_switch(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from chrys.foundation.events.types import ModelProfileSwitched
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.platform_fakes import platform_with_config_dir

    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform_with_config_dir(tmp_path))
    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True)
    pair_path = models_dir / "pair.yaml"
    emoji_path = models_dir / "emoji.yaml"
    pair_path.write_text(
        'id: "m\\ud83d\\ude00"\nname: "First"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\napi_key: "secret-1"\n',
        encoding="utf-8",
    )
    emoji_path.write_text(
        'id: "m😀"\nname: "Second"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\napi_key: "secret-2"\n',
        encoding="utf-8",
    )
    emoji_before = emoji_path.read_bytes()

    registry = ModelProfileRegistry()
    registry.load_all(models_dir)
    assert registry.get("m\ud83d\ude00") is not None
    assert registry.get("m😀") is not None

    host = _FakeHost(EventBus())
    manager = _profile_manager("Code", AgentProfileRegistry(), registry)
    manager.load_registries = lambda: None
    manager.get = lambda _sid: SimpleNamespace(session_id="s1", host=host, profile_name="Code")

    @asynccontextmanager
    async def _noop_mutating(_session):
        yield

    switched_commands: list[Any] = []

    async def _capture_mutation(_session, command, _event_type, **_kwargs):
        switched_commands.append(command)
        host.engine.runtime_details.model.profile_id = command.profile_id
        return ModelProfileSwitched(session_id="s1", model_profile_id=command.profile_id)

    manager._mutating_session = _noop_mutating
    manager._await_runtime_mutation_locked = _capture_mutation

    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    listed = _wire(await server.ext_method("profiles/models/list", {}))
    by_name = {entry["name"]: entry["id"] for entry in listed["models"]}
    first_wire_id = by_name["First"]
    second_wire_id = by_name["Second"]
    assert first_wire_id != second_wire_id
    assert second_wire_id == "m😀"

    read_first = _wire(await server.ext_method("profiles/models/read", {"id": first_wire_id}))
    assert read_first["profile"]["name"] == "First"

    await server.set_session_model(model_id=first_wire_id, session_id="s1")
    assert switched_commands[-1].profile_id == "m\ud83d\ude00"

    await server.ext_method(
        "profiles/models/write",
        {"profile": {**read_first["profile"], "name": "First Renamed"}},
    )
    assert emoji_path.read_bytes() == emoji_before

    reloaded_after_write = ModelProfileRegistry()
    reloaded_after_write.load_all(models_dir)
    assert reloaded_after_write.get("m\ud83d\ude00") is not None
    assert reloaded_after_write.get("m\ud83d\ude00").name == "First Renamed"
    assert reloaded_after_write.get("m😀").name == "Second"

    deleted = _wire(await server.ext_method("profiles/models/delete", {"id": first_wire_id}))
    assert deleted == {"id": first_wire_id, "deleted": True}
    assert not pair_path.exists()
    assert emoji_path.read_bytes() == emoji_before

    reloaded_after_delete = ModelProfileRegistry()
    reloaded_after_delete.load_all(models_dir)
    assert reloaded_after_delete.get("m\ud83d\ude00") is None
    assert reloaded_after_delete.get("m😀") is not None
    read_second = _wire(await server.ext_method("profiles/models/read", {"id": second_wire_id}))
    assert read_second["profile"]["name"] == "Second"


def test_resolve_model_profile_id_rejects_ambiguity_before_exact_match(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.app.acp import session_manager as session_manager_module
    from chrys.app.acp.session_manager import AcpSessionError
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile

    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="id-a", name="A"))
    registry.register(ModelProfile(id="id-b", name="B"))
    manager = _profile_manager("Code", AgentProfileRegistry(), registry)
    monkeypatch.setattr(session_manager_module, "wire_profile_id", lambda _pid: "id-a")

    with pytest.raises(AcpSessionError, match="Ambiguous model profile id"):
        manager._resolve_model_profile_id("id-a")


async def test_move_old_path_ambiguity_rejects_selected_paths_and_accepts_old_path_key_with_real_rollback(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.events.types import RollbackResult
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.mutations.types import (
        FileMutation,
        FileSnapshot,
        MutationLog,
        MutationOp,
        MutationSource,
        RestoreOutcome,
        RestoreResult,
        TurnMutations,
    )

    work_dir = tmp_path / "work"
    work_dir.mkdir()
    raw_path = str(work_dir / "file-\udc80")
    moved_path = str(work_dir / "file-moved.txt")
    literal_path = str(work_dir / r"file-\udc80")
    Path(literal_path).parent.mkdir(parents=True, exist_ok=True)
    Path(literal_path).write_bytes(b"b-before")

    store = SnapshotStore(tmp_path / "muts")
    b_before_hash = store.save_blob(literal_path).content_hash
    assert b_before_hash is not None
    Path(literal_path).write_bytes(b"b-after")
    b_after_hash = store.save_blob(literal_path).content_hash
    assert b_after_hash is not None

    tracker = MutationTracker(store)
    tracker._log.periods = [
        TurnMutations(
            turn_id=1,
            mutations=[
                FileMutation(
                    path=raw_path,
                    operation=MutationOp.CREATE,
                    source=MutationSource.WRITE_FILE,
                    tool_call_id="c1",
                    timestamp=1.0,
                    before_hash=None,
                    after_hash=b_before_hash,
                )
            ],
        ),
        TurnMutations(turn_id=2, mutations=[]),
        TurnMutations(
            turn_id=3,
            mutations=[
                FileMutation(
                    path=moved_path,
                    old_path=raw_path,
                    operation=MutationOp.MOVE,
                    source=MutationSource.SHELL,
                    tool_call_id="c3a",
                    timestamp=3.0,
                    before_hash=None,
                    after_hash=b_before_hash,
                ),
                FileMutation(
                    path=literal_path,
                    operation=MutationOp.MODIFY,
                    source=MutationSource.WRITE_FILE,
                    tool_call_id="c3b",
                    timestamp=3.1,
                    before_hash=b_before_hash,
                    after_hash=b_after_hash,
                ),
            ],
        ),
    ]
    tracker._log.snapshots[MutationLog.snapshot_key(raw_path, 1)] = FileSnapshot(
        path=raw_path, existed=False, content_hash=None, period_index=1
    )
    tracker._log.snapshots[MutationLog.snapshot_key(raw_path, 3)] = FileSnapshot(
        path=raw_path, existed=True, content_hash=b_before_hash, period_index=3
    )
    tracker._log.snapshots[MutationLog.snapshot_key(moved_path, 3)] = FileSnapshot(
        path=moved_path, existed=False, content_hash=None, period_index=3
    )
    tracker._log.snapshots[MutationLog.snapshot_key(literal_path, 3)] = FileSnapshot(
        path=literal_path, existed=True, content_hash=b_before_hash, period_index=3
    )

    assert raw_path not in tracker.get_session_file_summary()

    restored_paths: list[str] = []
    orig_store_restore = store.restore

    def _safe_restore(snapshot: FileSnapshot, *, content: bytes | None = None) -> RestoreResult:
        restored_paths.append(snapshot.path)
        if snapshot.path == raw_path:
            return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.APPLIED)
        return orig_store_restore(snapshot, content=content)

    monkeypatch.setattr(store, "restore", _safe_restore)

    host = _FakeHost(EventBus())
    host.engine.mutation_tracker = tracker
    manager = _profile_manager("Code", AgentProfileRegistry())
    manager.get = lambda _sid: host

    class _EngineHost:
        def __init__(self) -> None:
            self.host = host
            self.session_id = "s1"

    manager.get = lambda _sid: _EngineHost()

    async def _real_rollback(
        session_id: str,
        *,
        target_turn: int,
        revert_changes: bool,
        selected_paths: list[str] | None,
        synchronize=None,
    ) -> RollbackResult:
        _ = synchronize
        turn_ids = {t.turn_id for t in tracker.get_all_turns() if t.turn_id > target_turn}
        only_paths = set(selected_paths) if selected_paths is not None else None
        results = tracker.rollback_turns(turn_ids, only_paths=only_paths) if revert_changes else []
        return RollbackResult(
            session_id=session_id,
            target_turn=target_turn,
            rolled_back_user_text="",
            files_reverted=sum(1 for r in results if r.outcome == RestoreOutcome.APPLIED),
            superseded_turn_ids=(),
            restore_results=tuple(results),
            exclusions=(),
            warnings=(),
        )

    manager.rollback = _real_rollback
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    muts = _wire(await server.ext_method("session/mutations", {"sessionId": "s1"}))
    move_entry = muts["turns"][2]["mutations"][0]
    assert move_entry["oldPath"] == str(work_dir / r"file-\udc80")
    assert move_entry["oldPathKey"] is not None

    with pytest.raises(RequestError) as diff_err:
        await server.ext_method("session/diff", {"sessionId": "s1", "path": move_entry["oldPath"]})
    assert diff_err.value.code == -32602

    with pytest.raises(RequestError) as rb_err:
        await server.ext_method(
            "session/rollback",
            {
                "sessionId": "s1",
                "targetTurn": 2,
                "revertChanges": True,
                "selectedPaths": [move_entry["oldPath"]],
            },
        )
    assert rb_err.value.code == -32602
    assert restored_paths == []
    assert Path(literal_path).read_bytes() == b"b-after"
    assert [t.turn_id for t in tracker.get_all_turns()] == [1, 2, 3]

    rb = _wire(
        await server.ext_method(
            "session/rollback",
            {
                "sessionId": "s1",
                "targetTurn": 2,
                "revertChanges": True,
                "selectedPathKeys": [move_entry["oldPathKey"]],
            },
        )
    )
    assert rb["filesReverted"] == 1
    assert restored_paths == [raw_path]
    assert Path(literal_path).read_bytes() == b"b-after"
    assert [t.turn_id for t in tracker.get_all_turns()] == [1, 2]


async def test_model_profile_write_reload_and_set_config_option_round_trip_with_surrogates(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.config import runtime_pointer, yaml_store
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.resolver import resolve_profile_selector
    from tests.app.acp._session_manager_fakes import _redirect_config_dir

    _redirect_config_dir(monkeypatch, tmp_path)
    freeze_process_env()
    settings_path = tmp_path / "settings.yaml"
    monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)
    monkeypatch.delenv("CHRYS_MODEL_PROFILE_APPROVAL_JUDGE", raising=False)
    runtime_pointer._reset_model_pointer_for_tests()

    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True)
    (models_dir / "surrogate.yaml").write_text(
        'id: "m\\udc80"\nname: "Model Surrogate"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\napi_key: "sk-keep"\n',
        encoding="utf-8",
    )
    (models_dir / "pair.yaml").write_text(
        'id: "m\\ud83d\\ude00"\nname: "Model Pair"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\n',
        encoding="utf-8",
    )

    registry = ModelProfileRegistry()
    registry.load_all(models_dir)
    manager = _profile_manager("Code", AgentProfileRegistry(), registry)
    manager.load_registries = lambda: None

    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    listed = _wire(await server.ext_method("profiles/models/list", {}))
    by_name = {entry["name"]: entry["id"] for entry in listed["models"]}
    wire_lone = by_name["Model Surrogate"]
    wire_pair = by_name["Model Pair"]

    read_lone = _wire(await server.ext_method("profiles/models/read", {"id": wire_lone}))
    written = _wire(
        await server.ext_method(
            "profiles/models/write",
            {"profile": {**read_lone["profile"], "name": "Updated Surrogate"}},
        )
    )
    assert written["profile"]["id"] == wire_lone
    assert written["profile"]["name"] == "Updated Surrogate"

    reloaded = ModelProfileRegistry()
    reloaded.load_all(models_dir)
    updated = reloaded.get("m\udc80")
    assert updated is not None
    assert updated.name == "Updated Surrogate"
    assert updated.api_key == "sk-keep"

    try:
        cfg_lone = manager.set_config_option("model_profile", wire_lone)
        assert cfg_lone["value"] == wire_lone
        assert yaml_store.read_yaml_doc(settings_path)["model"]["profile"]["active"] == "m\udc80"
        loaded_lone = load_settings()
        resolved_lone = resolve_profile_selector(reloaded, loaded_lone.settings.model_profile)
        assert resolved_lone is not None and resolved_lone.id == "m\udc80"

        cfg_judge = manager.set_config_option("approval_judge_model_profile", wire_lone)
        assert cfg_judge["value"] == wire_lone
        loaded_judge = load_settings()
        resolved_judge = resolve_profile_selector(reloaded, loaded_judge.settings.approval_judge_model_profile)
        assert resolved_judge is not None and resolved_judge.id == "m\udc80"

        cfg_pair = manager.set_config_option("model_profile", wire_pair)
        assert cfg_pair["value"] == wire_pair
        loaded_pair = load_settings()
        resolved_pair = resolve_profile_selector(reloaded, loaded_pair.settings.model_profile)
        assert resolved_pair is not None and resolved_pair.id == "m\ud83d\ude00"

        options = _wire(manager.get_config_options())
        opt_by_key = {entry["key"]: entry for entry in options["options"]}
        assert opt_by_key["model_profile"]["value"] == wire_pair
        assert opt_by_key["approval_judge_model_profile"]["value"] == wire_lone

        runtime_pointer._reset_model_pointer_for_tests()
        monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)
        fresh = load_settings()
        resolved_fresh = resolve_profile_selector(reloaded, fresh.settings.model_profile)
        assert resolved_fresh is not None and resolved_fresh.id == "m\ud83d\ude00"
    finally:
        runtime_pointer._reset_model_pointer_for_tests()
        monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)


@pytest.mark.parametrize("bad_id", [123, 0, True, False])
async def test_write_model_profile_rejects_non_string_ids_without_touching_disk(
    tmp_path, monkeypatch: pytest.MonkeyPatch, bad_id: object
) -> None:
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.platform_fakes import platform_with_config_dir

    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform_with_config_dir(tmp_path))
    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True)
    existing_path = models_dir / "123.yaml"
    existing_path.write_text('id: "123"\nname: "Keep"\nprovider: "openai"\n', encoding="utf-8")
    before = existing_path.read_bytes()

    registry = ModelProfileRegistry()
    registry.load_all(models_dir)
    manager = _profile_manager("Code", AgentProfileRegistry(), registry)
    manager.load_registries = lambda: None

    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    with pytest.raises(RequestError, match="string"):
        await server.ext_method(
            "profiles/models/write",
            {"profile": {"id": bad_id, "name": "Overwrite"}},
        )

    assert existing_path.read_bytes() == before
    assert registry.get("123") is not None
    assert registry.get("123").name == "Keep"


def test_atomic_wire_truncation_never_splits_lone_surrogate_escapes() -> None:
    from chrys.app.acp.bridge import _clamp_title
    from chrys.app.acp.session_manager import _reason_tail, _shown_selector

    selector = "x" * 76 + "\udc80" + "y" * 20
    shown = _shown_selector(selector)
    assert len(shown) <= 80
    assert "\\ud…" not in shown and "c80" not in shown
    assert shown == "x" * 76 + "…"

    pair_shown = _shown_selector("x" * 79 + "\ud83d\ude00")
    assert pair_shown == "x" * 79 + "😀"

    note = "prefix/" + "\udc80" + "/tail"
    tail = _reason_tail(note, 8)
    assert len(tail) <= 8
    assert "\\ud" not in tail and "c80" not in tail
    assert tail == "/tail"

    pair_tail = _reason_tail("a" * 5 + "\ud83d\ude00" + "b" * 3, 4)
    assert pair_tail == "😀bbb"

    title = "t" * 156 + "\udc80" + "z" * 20
    clamped = _clamp_title(title)
    assert len(clamped) <= 160
    assert "\\ud…" not in clamped
    assert clamped == "t" * 156 + "…"


async def test_retry_delete_and_write_with_stale_surrogate_wire_id_preserve_colliding_ordinary_profile(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.serializer import profile_filename_stem
    from tests.support.platform_fakes import platform_with_config_dir

    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform_with_config_dir(tmp_path))
    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True)
    surrogate_path = models_dir / "surrogate.yaml"
    surrogate_path.write_text(
        'id: "m\\udc80"\nname: "Surrogate"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\n',
        encoding="utf-8",
    )

    registry = ModelProfileRegistry()
    registry.load_all(models_dir)
    manager = _profile_manager("Code", AgentProfileRegistry(), registry)
    manager.load_registries = lambda: None

    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    listed = _wire(await server.ext_method("profiles/models/list", {}))
    stale_wire_id = next(entry["id"] for entry in listed["models"] if entry["name"] == "Surrogate")
    assert stale_wire_id.startswith("profile-b64:")

    deleted = _wire(await server.ext_method("profiles/models/delete", {"id": stale_wire_id}))
    assert deleted == {"id": stale_wire_id, "deleted": True}
    assert not surrogate_path.exists()

    colliding_id = profile_filename_stem("m\udc80")
    assert colliding_id.startswith("profile-")
    written = _wire(
        await server.ext_method(
            "profiles/models/write",
            {
                "profile": {
                    "id": colliding_id,
                    "name": "Ordinary Colliding",
                    "provider": "openai",
                    "api_style": "responses",
                    "model_id": "gpt-4o",
                    "api_key": "sk-ordinary",
                }
            },
        )
    )
    assert written["profile"]["id"] == colliding_id
    ordinary_path = models_dir / f"{colliding_id}.yaml"
    assert ordinary_path.is_file()
    ordinary_bytes = ordinary_path.read_bytes()

    retry_delete = _wire(await server.ext_method("profiles/models/delete", {"id": stale_wire_id}))
    assert retry_delete == {"id": stale_wire_id, "deleted": False}
    assert ordinary_path.read_bytes() == ordinary_bytes

    reloaded_after_delete = ModelProfileRegistry()
    reloaded_after_delete.load_all(models_dir)
    assert reloaded_after_delete.get(colliding_id) is not None
    assert reloaded_after_delete.get(colliding_id).name == "Ordinary Colliding"

    with pytest.raises(RequestError, match="belongs to another profile"):
        await server.ext_method(
            "profiles/models/write",
            {
                "profile": {
                    "id": stale_wire_id,
                    "name": "Hijack Attempt",
                    "provider": "openai",
                    "api_style": "responses",
                    "model_id": "gpt-4o",
                    "api_key": "sk-evil",
                }
            },
        )
    assert ordinary_path.read_bytes() == ordinary_bytes

    reloaded_after_write = ModelProfileRegistry()
    reloaded_after_write.load_all(models_dir)
    assert reloaded_after_write.get(colliding_id) is not None
    assert reloaded_after_write.get(colliding_id).name == "Ordinary Colliding"
    assert reloaded_after_write.get("m\udc80") is None


async def test_model_profile_config_and_pointer_restore_round_trip_surrogateescape_pair(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.config import runtime_pointer, yaml_store
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings
    from chrys.foundation.config.spec import SettingOrigin, Source
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.resolver import resolve_profile_selector
    from tests.app.acp._session_manager_fakes import _redirect_config_dir

    _redirect_config_dir(monkeypatch, tmp_path)
    freeze_process_env()
    settings_path = tmp_path / "settings.yaml"
    monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)
    runtime_pointer._reset_model_pointer_for_tests()

    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True)
    (models_dir / "escaped.yaml").write_text(
        'id: "m\\udcc3\\udca9"\nname: "Escaped Bytes"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\n',
        encoding="utf-8",
    )
    (models_dir / "utf8.yaml").write_text(
        'id: "mé"\nname: "Accented"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\n',
        encoding="utf-8",
    )

    registry = ModelProfileRegistry()
    registry.load_all(models_dir)
    manager = _profile_manager("Code", AgentProfileRegistry(), registry)
    manager.load_registries = lambda: None

    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())

    listed = _wire(await server.ext_method("profiles/models/list", {}))
    by_name = {entry["name"]: entry["id"] for entry in listed["models"]}
    first_wire_id = by_name["Escaped Bytes"]
    assert first_wire_id.startswith("profile-b64:")
    assert by_name["Accented"] == "mé"

    try:
        cfg = manager.set_config_option("model_profile", first_wire_id)
        assert cfg["value"] == first_wire_id
        assert yaml_store.read_yaml_doc(settings_path)["model"]["profile"]["active"] == "m\udcc3\udca9"

        loaded_in_proc = load_settings()
        assert loaded_in_proc.settings.model_profile == "m\udcc3\udca9"
        resolved_in_proc = resolve_profile_selector(registry, loaded_in_proc.settings.model_profile)
        assert resolved_in_proc is not None and resolved_in_proc.id == "m\udcc3\udca9"

        tok = runtime_pointer.set_model_pointer("mé", origin=SettingOrigin(layer=Source.PROCESS_RUNTIME))
        assert load_settings().settings.model_profile == "mé"
        assert runtime_pointer.restore_model_pointer(tok) is True
        assert load_settings().settings.model_profile == "m\udcc3\udca9"

        tok2 = runtime_pointer.set_model_pointer("m\udcc3\udca9", origin=SettingOrigin(layer=Source.PROCESS_RUNTIME))
        assert load_settings().settings.model_profile == "m\udcc3\udca9"
        assert runtime_pointer.restore_model_pointer(tok2) is True
        assert load_settings().settings.model_profile == "m\udcc3\udca9"

        monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)
        runtime_pointer._reset_model_pointer_for_tests()
        freeze_process_env()
        loaded_fresh = load_settings()
        assert loaded_fresh.settings.model_profile == "m\udcc3\udca9"
        resolved_fresh = resolve_profile_selector(registry, loaded_fresh.settings.model_profile)
        assert resolved_fresh is not None and resolved_fresh.id == "m\udcc3\udca9"
    finally:
        monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)
        runtime_pointer._reset_model_pointer_for_tests()


async def test_agent_profile_model_id_and_session_runtime_details_use_wire_profile_id(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace

    import yaml

    from chrys.foundation.events.types import (
        AgentRuntimeDetails,
        AgentRuntimeUpdated,
        ProfileSwitched,
        RuntimeModelDetails,
        SessionReady,
    )
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.platform_fakes import platform_with_config_dir

    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform_with_config_dir(tmp_path))
    models_dir = tmp_path / "models"
    agents_dir = tmp_path / "agents"
    models_dir.mkdir(parents=True)
    agents_dir.mkdir(parents=True)
    (models_dir / "pair.yaml").write_text(
        'id: "m\\ud83d\\ude00"\nname: "First"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\n',
        encoding="utf-8",
    )
    (models_dir / "emoji.yaml").write_text(
        'id: "m😀"\nname: "Second"\nprovider: "openai"\napi_style: "responses"\nmodel_id: "gpt-4o"\n',
        encoding="utf-8",
    )

    model_registry = ModelProfileRegistry()
    model_registry.load_all(models_dir)
    agent_registry = AgentProfileRegistry()
    agent_registry.load_all(agents_dir)

    host = _FakeHost(EventBus())
    host.engine.runtime_details = AgentRuntimeDetails(
        model=RuntimeModelDetails(profile_id="m\ud83d\ude00", name="First", max_context_tokens=8192)
    )
    manager = _profile_manager("Code", agent_registry, model_registry)
    manager.load_registries = lambda: None
    manager.get = lambda _sid: SimpleNamespace(session_id="s1", host=host, profile_name="Code")

    client = _FakeClient()
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(client)

    listed = _wire(await server.ext_method("profiles/models/list", {}))
    first_wire_id = next(entry["id"] for entry in listed["models"] if entry["name"] == "First")
    assert first_wire_id.startswith("profile-b64:")

    _wire(
        await server.ext_method(
            "profiles/agents/write",
            {"profile": {"name": "CustomAgent", "model": {"profile_id": first_wire_id}}},
        )
    )
    saved_yaml = yaml.safe_load((agents_dir / "CustomAgent.yaml").read_text(encoding="utf-8"))
    assert saved_yaml["model"]["profile_id"] == "m\ud83d\ude00"

    reloaded_agents = AgentProfileRegistry()
    reloaded_agents.load_all(agents_dir)
    reloaded_agent = reloaded_agents.get("CustomAgent")
    assert reloaded_agent is not None
    assert reloaded_agent.model.profile_id == "m\ud83d\ude00"
    assert model_registry.get(reloaded_agent.model.profile_id).name == "First"

    read_agent = _wire(await server.ext_method("profiles/agents/read", {"name": "CustomAgent"}))
    assert read_agent["profile"]["model"]["profile_id"] == first_wire_id

    _wire(await server.ext_method("profiles/agents/write", {"profile": read_agent["profile"]}))
    reloaded_agents_2 = AgentProfileRegistry()
    reloaded_agents_2.load_all(agents_dir)
    assert reloaded_agents_2.get("CustomAgent").model.profile_id == "m\ud83d\ude00"

    runtime = _wire(await server.ext_method("chrys/session_runtime", {"sessionId": "s1"}))
    assert runtime["modelProfileId"] == first_wire_id
    assert runtime["runtimeDetails"]["model"]["profile_id"] == first_wire_id

    details = host.engine.runtime_details
    await server._handle_chrys_extension_event(
        "s1",
        SessionReady(
            session_id="s1",
            agent_profile="Code",
            display_name="Code",
            model_profile_id="m\ud83d\ude00",
            max_context_tokens=8192,
            runtime_details=details,
        ),
    )
    await server._handle_chrys_extension_event(
        "s1",
        AgentRuntimeUpdated(
            session_id="s1",
            model_profile_id="m\ud83d\ude00",
            max_context_tokens=8192,
            runtime_details=details,
        ),
    )
    await server._handle_chrys_extension_event(
        "s1",
        ProfileSwitched(
            session_id="s1",
            from_profile="Code",
            to_profile="CustomAgent",
            from_display_name="Code",
            to_display_name="CustomAgent",
            message_count=0,
            model_profile_id="m\ud83d\ude00",
            max_context_tokens=8192,
            runtime_details=details,
        ),
    )
    for _method, payload in client.ext_notifications[-3:]:
        if "runtime" in payload:
            assert payload["runtime"]["modelProfileId"] == first_wire_id
            assert payload["runtime"]["runtimeDetails"]["model"]["profile_id"] == first_wire_id
        else:
            assert payload["modelProfileId"] == first_wire_id
            assert payload["runtimeDetails"]["model"]["profile_id"] == first_wire_id
