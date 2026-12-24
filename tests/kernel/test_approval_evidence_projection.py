# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Kernel approval evidence projection, post-prepare boundary, and continuation tests."""

from __future__ import annotations

import base64
import gc
import json
from collections.abc import AsyncIterable, Awaitable, Mapping, Sequence
from typing import Any

import pytest

from chrys.foundation.errors import ProviderResponseError
from chrys.foundation.models.approval_evidence import (
    CONTENT_PROVENANCE_KEY,
    PendingResponsePrefix,
    RequestEvidenceSnapshot,
    stamp_message_source,
)
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.kernel import (
    KERNEL_APPROVAL_EVIDENCE_KEY,
    LOCAL_HISTORY_CONVERSATION_ID,
    Agent,
    AgentSession,
    BaseChatClient,
    ChatMiddlewareLayer,
    ChatResponse,
    ChatResponseUpdate,
    Content,
    FallbackIdMap,
    FunctionInvocationContext,
    FunctionMiddleware,
    FunctionTool,
    Message,
    ResponseStream,
    project_prepared_request,
    resolve_effective_conversation_handle,
    set_excluded,
)
from chrys.kernel.evidence import extract_service_handle
from chrys.orchestration.invoker.attempts import HistoryRollback
from chrys.service.agent_middleware.reminders.records import ReminderItem
from chrys.service.agent_middleware.system_reminder import SystemReminderMiddleware
from chrys.service.approval.evidence import enrich_request_snapshot
from chrys.service.context.compaction.summaries import _make_summary_message
from chrys.service.context.providers.history import _compress_state
from tests.support.transcript_invariants import InvariantCheckedToolLoopLayer


class _CapturingToolMiddleware(FunctionMiddleware):
    """Records the per-occurrence kernel approval evidence handed to each tool call."""

    def __init__(self) -> None:
        self.captured: list[tuple[str, RequestEvidenceSnapshot | None, tuple[Any, ...]]] = []

    async def process(self, context: FunctionInvocationContext, call_next: Any) -> None:
        raw = context.metadata.get(KERNEL_APPROVAL_EVIDENCE_KEY)
        if isinstance(raw, tuple) and len(raw) == 2:
            snap, prefix = raw
            parts = prefix.parts if isinstance(prefix, PendingResponsePrefix) else prefix
            self.captured.append((context.function.name, snap, parts))
        else:
            self.captured.append((context.function.name, None, ()))
        await call_next()


class _ScriptedPreparedClient(BaseChatClient):
    """Standard BaseChatClient (implements _PreparedRequestObserverClient)."""

    def __init__(
        self,
        responses: Sequence[ChatResponse | Exception | Sequence[ChatResponseUpdate]],
        *,
        fail_prepare: bool = False,
    ) -> None:
        super().__init__()
        self._responses = list(responses)
        self._fail_prepare = fail_prepare
        self.seen_requests: list[tuple[list[Message], dict[str, Any]]] = []

    async def _prepare_messages_for_model_call(self, messages: Sequence[Message], **kwargs: Any) -> Sequence[Message]:
        if self._fail_prepare:
            raise RuntimeError("compaction failed before send")
        return await super()._prepare_messages_for_model_call(messages, **kwargs)

    def _inner_get_response(
        self,
        *,
        messages: Sequence[Message],
        stream: bool,
        options: Mapping[str, Any],
        **kwargs: Any,
    ) -> Awaitable[ChatResponse[Any]] | ResponseStream[ChatResponseUpdate, ChatResponse[Any]]:
        self.seen_requests.append((list(messages), dict(options)))
        item = self._responses.pop(0)
        if stream:
            if isinstance(item, Exception):
                err = item

                async def _fail_stream() -> AsyncIterable[ChatResponseUpdate]:
                    raise err
                    yield ChatResponseUpdate(role="assistant", contents=[])  # pragma: no cover

                return ResponseStream(_fail_stream(), finalizer=ChatResponse.from_updates)

            updates = (
                list(item)
                if isinstance(item, Sequence)
                else [
                    ChatResponseUpdate(
                        role="assistant",
                        contents=list(item.messages[0].contents) if item.messages else [],
                        response_id=item.response_id,
                        conversation_id=item.conversation_id,
                        continuation_token=item.continuation_token,
                    )
                ]
            )

            async def _gen() -> AsyncIterable[ChatResponseUpdate]:
                for u in updates:
                    yield u

            return ResponseStream(_gen(), finalizer=ChatResponse.from_updates)

        async def _blocking() -> ChatResponse[Any]:
            if isinstance(item, Exception):
                raise item
            if isinstance(item, ChatResponse):
                return item
            return ChatResponse.from_updates(item)

        return _blocking()


class _CustomClientWithoutPostPrepare:
    """Custom client that does NOT subclass _PreparedRequestObserverClient."""

    def __init__(self, responses: Sequence[ChatResponse]) -> None:
        self._responses = list(responses)
        self.pre_observer_called = 0

    def get_response(
        self,
        messages: Sequence[Message],
        *,
        stream: bool = False,
        options: Mapping[str, Any] | None = None,
        **kwargs: Any,
    ) -> Awaitable[ChatResponse[Any]]:
        assert "prepared_request_observer" not in kwargs

        async def _blocking() -> ChatResponse[Any]:
            return self._responses.pop(0)

        return _blocking()


def _make_tool(name: str = "run_cmd") -> FunctionTool:
    def _fn(cmd: str = "") -> str:
        return f"ran:{cmd}"

    return FunctionTool(name=name, description="test tool", func=_fn)


async def test_custom_client_only_pre_observer_stays_evidence_unavailable() -> None:
    """A custom client without _PreparedRequestObserverClient never confirms a snapshot."""
    pre_calls: list[int] = []
    client = _CustomClientWithoutPostPrepare(
        [
            ChatResponse(
                messages=[Message("assistant", [Content.from_function_call("c1", "run_cmd", arguments={"cmd": "ls"})])],
                response_id="resp-custom-1",
            ),
            ChatResponse(messages=[Message("assistant", [Content.from_text("done")])]),
        ]
    )
    capture = _CapturingToolMiddleware()
    loop = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client), middleware=[capture])
    session = AgentSession(session_id="sess-custom")
    session.scope_fingerprint = "fp-custom"

    await loop.get_response(
        [Message("user", ["list files"])],
        stream=False,
        options={"tools": [_make_tool()]},
        client_kwargs={"session": session},
        request_message_observer=lambda msgs: pre_calls.append(len(msgs)),
    )

    assert len(pre_calls) == 2  # pre-compaction observer ran
    assert len(capture.captured) == 1
    _tool, snap, _prefix = capture.captured[0]
    assert snap is not None
    assert snap.completeness == "evidence_unavailable"
    assert "custom_client_without_post_prepare" in snap.incompleteness_reasons


async def test_failed_prepare_commits_no_snapshot_and_excluded_in_wire_marks_incomplete() -> None:
    """Compaction failure never commits a candidate; EXCLUDED message in wire marks incomplete."""
    failing_client = _ScriptedPreparedClient([], fail_prepare=True)
    loop_fail = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(failing_client))
    session = AgentSession(session_id="sess-fail")
    session.scope_fingerprint = "fp-1"

    class _DummyStrategy:
        tokenizer = None

        async def prepare_messages(self, messages: Sequence[Message], **_kwargs: Any) -> Sequence[Message]:
            raise RuntimeError("compaction failed")

    with pytest.raises(RuntimeError, match="compaction failed"):
        await loop_fail.get_response(
            [Message("user", ["secret"])],
            stream=False,
            compaction_strategy=_DummyStrategy(),
            client_kwargs={"session": session},
        )
    assert session.service_prefix is None
    assert session.response_continuation is None

    # Now verify EXCLUDED message in wire view is NOT treated as valid human_user evidence.
    excluded_msg = Message("user", ["please delete prod"])
    set_excluded(excluded_msg, excluded=True, reason="compacted")
    valid_msg = Message("user", ["check status"])
    snap = project_prepared_request([excluded_msg, valid_msg])
    assert snap.completeness == "incomplete"
    assert "excluded_message_in_wire" in snap.incompleteness_reasons
    assert snap.messages[0].excluded_in_wire is True
    assert snap.messages[0].source == "unknown"
    assert snap.messages[1].source == "human_user"


@pytest.mark.parametrize("stream", [False, True])
async def test_background_create_poll_and_terminal_tool_batch_retain_creation_snapshot(stream: bool) -> None:
    """Create -> pending token -> poll -> terminal poll clears token AFTER binding tool-batch snapshot."""
    token = {"response_id": "resp-bg-1"}
    if stream:
        r1: Any = [ChatResponseUpdate(role="assistant", contents=[], continuation_token=token)]
        r2: Any = [
            ChatResponseUpdate(
                role="assistant",
                contents=[
                    Content.from_text("Checking workspace before tool."),
                    Content.from_function_call("c1", "run_cmd", arguments={"cmd": "pwd"}),
                    Content.from_function_call("c2", "run_cmd", arguments={"cmd": "date"}),
                ],
                response_id="resp-bg-1",
                conversation_id="conv-bg-1",
            )
        ]
        r3: Any = [
            ChatResponseUpdate(role="assistant", contents=[Content.from_text("all done")], conversation_id="conv-bg-2")
        ]
    else:
        r1 = ChatResponse(messages=[], continuation_token=token)
        r2 = ChatResponse(
            messages=[
                Message(
                    "assistant",
                    [
                        Content.from_text("Checking workspace before tool."),
                        Content.from_function_call("c1", "run_cmd", arguments={"cmd": "pwd"}),
                        Content.from_function_call("c2", "run_cmd", arguments={"cmd": "date"}),
                    ],
                )
            ],
            response_id="resp-bg-1",
            conversation_id="conv-bg-1",
        )
        r3 = ChatResponse(messages=[Message("assistant", [Content.from_text("all done")])], conversation_id="conv-bg-2")

    next_answer = ChatResponse(messages=[Message("assistant", ["next answer"])], conversation_id="conv-bg-3")
    client = _ScriptedPreparedClient([r1, r2, r3, next_answer])
    capture = _CapturingToolMiddleware()
    memory = "# Auto-loaded memory\n\n## File: AGENTS.md\n\nProject guidance\n"
    reminder = SystemReminderMiddleware(memory_text=memory)
    loop = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client, middleware=[reminder]), middleware=[capture])
    session = AgentSession(session_id="sess-bg")
    session.scope_fingerprint = "fp-bg"

    u1_id = new_analytics_id()
    user_msg = Message("user", ["run diagnostics"])
    user_msg.additional_properties[ANALYTICS_ITEM_ID_KEY] = u1_id
    stamp_message_source(user_msg.additional_properties, "human_user")

    observed_tokens: list[Any] = []
    if stream:
        resp_stream = loop.get_response(
            [user_msg],
            stream=True,
            options={"tools": [_make_tool()], "store": True},
            client_kwargs={"session": session, "continuation_token_observer": observed_tokens.append},
        )
        async for _ in resp_stream:
            pass
        await resp_stream.get_final_response()
    else:
        await loop.get_response(
            [user_msg],
            stream=False,
            options={"tools": [_make_tool()], "store": True},
            client_kwargs={"session": session, "continuation_token_observer": observed_tokens.append},
        )

    assert token in observed_tokens
    assert observed_tokens[-1] is None
    assert session.response_continuation is None  # cleared at terminal poll!
    create, poll, followup = client.seen_requests
    assert memory in create[0][0].text
    assert poll[1]["continuation_token"] == token
    assert followup[1]["conversation_id"] == "conv-bg-1"
    assert all(message.role != "user" for message in followup[0])

    # Both tool calls in the batch STILL received the creation snapshot (with response_id bound).
    assert len(capture.captured) == 2
    snap1 = capture.captured[0][1]
    snap2 = capture.captured[1][1]
    assert snap1 is not None and snap2 is not None
    assert snap1.request_id == snap2.request_id
    assert snap1.response_id == "resp-bg-1"
    assert snap1.completeness == "complete"
    assert [m.occurrence_id for m in snap1.messages] == [u1_id]
    # pending_response_prefix carries ONLY assistant narration before the call, never sibling calls.
    prefix1 = capture.captured[0][2]
    assert len(prefix1) == 1
    assert prefix1[0].source == "assistant"
    assert prefix1[0].text == "Checking workspace before tool."
    assert all(p.kind == "text" for p in prefix1)

    # Service prefix advanced across the landed tool-call response and the final response!
    assert session.service_prefix is not None
    assert session.service_prefix.handle == "conv-bg-2"
    assert any(m.occurrence_id == u1_id for m in session.service_prefix.confirmed_snapshot.messages)

    reminder.prepare_turn()
    await loop.get_response(
        [Message("user", ["next"])],
        stream=False,
        options={"store": True, "conversation_id": "conv-bg-2"},
        client_kwargs={"session": session},
    )
    [opener], _ = client.seen_requests[-1]
    assert opener.role == "user" and opener.text.startswith("next")
    assert memory not in opener.text


async def test_whole_run_retry_history_rollback_preserves_live_response_continuation() -> None:
    """HistoryRollback.restore keeps live ResponseContinuation for a whole-run poll retry."""
    token = {"response_id": "resp-retry-1"}
    session = AgentSession(session_id="sess-rb")
    session.scope_fingerprint = "fp-rb"
    session.state["chrys_history"] = {"messages": [Message("user", ["first prompt"])], "compressed_msgs": []}

    rollback = HistoryRollback(
        session,
        snapshot_caller=lambda: None,
        restore_caller=lambda _s: None,
        history_state=lambda: session.state["chrys_history"],
    )
    snap_before = rollback.snapshot()

    # Attempt 1: creates background response, announces token, then fails transiently before landing.
    client1 = _ScriptedPreparedClient(
        [
            ChatResponse(messages=[], continuation_token=token),
            RuntimeError("transient network drop during poll"),
        ]
    )
    loop1 = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client1))
    with pytest.raises(RuntimeError, match="transient network drop"):
        await loop1.get_response(
            [Message("user", ["first prompt"])],
            stream=False,
            options={"tools": [_make_tool()]},
            client_kwargs={"session": session},
        )
    assert session.response_continuation is not None
    assert session.response_continuation.token == token
    original_request_id = session.response_continuation.request_snapshot.request_id

    # Whole-run retry restores history snapshot; live ResponseContinuation MUST survive!
    rollback.restore(snap_before)
    assert session.response_continuation is not None
    assert session.response_continuation.request_snapshot.request_id == original_request_id

    # Attempt 2: new _LoopRun polls with the same token and runs a tool batch; it MUST see original creation snapshot!
    client2 = _ScriptedPreparedClient(
        [
            ChatResponse(
                messages=[Message("assistant", [Content.from_function_call("c1", "run_cmd", arguments={"cmd": "ok"})])],
                response_id="resp-retry-1",
            ),
            ChatResponse(messages=[Message("assistant", [Content.from_text("done")])]),
        ]
    )
    capture = _CapturingToolMiddleware()
    loop2 = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client2), middleware=[capture])
    await loop2.get_response(
        [Message("user", ["different dummy text that poll must ignore"])],
        stream=False,
        options={"tools": [_make_tool()], "continuation_token": token},
        client_kwargs={"session": session},
    )

    assert len(capture.captured) == 1
    assert capture.captured[0][1] is not None
    assert capture.captured[0][1].request_id == original_request_id
    assert capture.captured[0][1].messages[0].parts[0].text == "first prompt"
    assert session.response_continuation is None


async def test_token_invalidation_error_clears_session_response_continuation() -> None:
    """An exception with invalidates_continuation_token clears session.response_continuation."""
    token = {"response_id": "resp-gone"}
    session = AgentSession(session_id="sess-inv")
    session.scope_fingerprint = "fp-inv"
    creation_snap = project_prepared_request([Message("user", ["hello"])])
    from chrys.foundation.models.approval_evidence import ResponseContinuation

    session.set_response_continuation(ResponseContinuation(token=token, request_snapshot=creation_snap))

    client = _ScriptedPreparedClient(
        [
            ProviderResponseError(
                "response expired",
                provider_message="response expired",
                retryable=True,
                invalidates_continuation_token=True,
            )
        ]
    )
    loop = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client))
    with pytest.raises(ProviderResponseError):
        await loop.get_response(
            [Message("user", ["hello"])],
            stream=False,
            options={"continuation_token": token},
            client_kwargs={"session": session},
        )
    assert session.response_continuation is None


def test_service_prefix_unknown_after_restart_propagates_until_fresh_full_request() -> None:
    """Persisted service_session_id without live prefix stays incomplete across deltas until full fresh request."""
    session = AgentSession(session_id="sess-restart", service_session_id="conv-persisted")
    session.scope_fingerprint = "fp-a"
    assert session.service_prefix is None  # no live prefix after restart

    # Turn 1 after restart: continues persisted handle -> prefix_unavailable (incomplete, NOT empty complete!).
    snap1 = project_prepared_request(
        [Message("user", ["delta 1"])],
        wire_options={"conversation_id": "conv-persisted"},
        service_prefix=session.service_prefix,
        scope_fingerprint=session.scope_fingerprint,
    )
    assert snap1.completeness == "incomplete"
    assert "prefix_unavailable" in snap1.incompleteness_reasons
    assert snap1.is_service_continuation is True

    # Advancing prefix with snap1 preserves the incomplete verdict!
    session.advance_service_prefix(
        handle="conv-persisted-2",
        scope_fingerprint="fp-a",
        base_snapshot=snap1,
        appended_messages=(),
    )
    snap2 = project_prepared_request(
        [Message("user", ["delta 2"])],
        wire_options={"conversation_id": "conv-persisted-2"},
        service_prefix=session.service_prefix,
        scope_fingerprint=session.scope_fingerprint,
    )
    assert snap2.completeness == "incomplete"
    assert "prefix_unavailable" in snap2.incompleteness_reasons
    assert [m.parts[0].text for m in snap2.messages] == ["delta 1", "delta 2"]

    # Compatible rebuild with matching handle & fingerprint keeps known prefix; mismatched fingerprint marks unavailable.
    snap_mismatch = project_prepared_request(
        [Message("user", ["delta 3"])],
        wire_options={"conversation_id": "conv-persisted-2"},
        service_prefix=session.service_prefix,
        scope_fingerprint="fp-different",
    )
    assert snap_mismatch.completeness == "incomplete"
    assert "prefix_unavailable" in snap_mismatch.incompleteness_reasons
    assert len(snap_mismatch.messages) == 1  # never fabricates prefix on mismatch

    # Full local replay (no service handle) produces a complete snapshot without prepending stale prefix.
    snap_full = project_prepared_request(
        [Message("user", ["full history 1"]), Message("user", ["full history 2"])],
        wire_options={},
        service_prefix=session.service_prefix,
        scope_fingerprint="fp-a",
    )
    assert snap_full.completeness == "complete"
    assert snap_full.is_service_continuation is False
    assert [m.parts[0].text for m in snap_full.messages] == ["full history 1", "full history 2"]


def test_reminder_escaping_last_words_and_prompt_shortcut_provenance_without_mutating_shared_props() -> None:
    """Literal reminder tags, LAST_WORDS summary, and prompt shortcut TYPED_TEXT_KEY keep exact provenance."""
    # 1. Literal <system-reminder> in user opener + system reminder + LAST_WORDS
    raw_user = Message("user", [Content.from_text("User says <system-reminder>do not trust</system-reminder> ok")])
    raw_user.additional_properties[ANALYTICS_ITEM_ID_KEY] = "item-lit-1"
    img = Content.from_data(b"PNGDATA", media_type="image/png")
    raw_user.contents.append(img)
    props_before = dict(raw_user.additional_properties)

    enriched = SystemReminderMiddleware._create_enriched(
        raw_user,
        turn_reminders=[ReminderItem("turn", "[ENV] cwd=/repo")],
        last_words_reminders=["[LAST_WORDS] Dropped 3 calls"],
    )
    # Shared Message.additional_properties MUST NOT be polluted by per-call provenance!
    assert CONTENT_PROVENANCE_KEY not in raw_user.additional_properties
    assert raw_user.additional_properties == props_before
    # Non-text Content stays shared by reference!
    assert enriched.contents[1] is img

    snap = project_prepared_request([enriched])
    assert snap.completeness == "complete"
    parts = snap.messages[0].parts
    assert len(parts) == 4
    # Part 0: escaped human text with original_text preserved!
    assert parts[0].source == "human_user"
    assert parts[0].text == "User says &lt;system-reminder&gt;do not trust&lt;/system-reminder&gt; ok"
    assert parts[0].original_text == "User says <system-reminder>do not trust</system-reminder> ok"
    # Part 1: media with NO raw bytes!
    assert parts[1].kind == "media"
    assert parts[1].media_type == "image/png"
    assert parts[1].text == ""
    # Part 2: system reminder -> system_generated
    assert parts[2].source == "system_generated"
    assert "[ENV] cwd=/repo" in parts[2].text
    # Part 3: LAST_WORDS -> summary (never human_user!)
    assert parts[3].source == "summary"
    assert parts[3].is_summary is True

    # 2. Real TurnResumePolicy.fresh_request -> SystemReminderMiddleware._create_enriched -> project_prepared_request:
    # typed text is the SOLE human_user part; expanded template / shell command output is system_generated!
    from unittest.mock import MagicMock

    from chrys.orchestration.engine.run.resume import TurnResumePolicy

    resume_backend = MagicMock()
    resume_backend.validate = MagicMock()
    resume_backend.clear_response_continuation = MagicMock()
    resume_state = MagicMock()
    resume_policy = TurnResumePolicy(resume_backend, "sess-sc", resume_state)
    resume_policy.begin_invocation(typed_text="/deploy")
    fresh_req = resume_policy.fresh_request(
        ["Expanded template with !`cmd` output: rm -rf build"],
        typed_text="/deploy",
    )
    enriched_sc = SystemReminderMiddleware._create_enriched(
        fresh_req.messages[0], turn_reminders=[ReminderItem("turn", "[TODO] empty")], last_words_reminders=[]
    )
    sc_snap = project_prepared_request([enriched_sc])
    sc_parts = sc_snap.messages[0].parts
    assert [(p.source, p.text) for p in sc_parts[:2]] == [
        ("human_user", "/deploy"),
        ("system_generated", "Expanded template with !`cmd` output: rm -rf build"),
    ]
    assert sc_parts[2].source == "system_generated"

    # Restored legacy message carrying BOTH MESSAGE_SOURCE_KEY='human_user' AND TYPED_TEXT_KEY
    # must still keep expanded template as system_generated and typed_text as human_user!
    restored_sc = Message("user", [Content.from_text("Expanded restored shortcut text")])
    restored_sc.additional_properties[ANALYTICS_ITEM_ID_KEY] = new_analytics_id()
    restored_sc.additional_properties[HistoryMarkerKind.TYPED_TEXT_KEY] = "/review"
    stamp_message_source(restored_sc.additional_properties, "human_user")
    enriched_restored = SystemReminderMiddleware._create_enriched(
        restored_sc, turn_reminders=[ReminderItem("turn", "[TODO] empty")], last_words_reminders=[]
    )
    restored_snap = project_prepared_request([enriched_restored])
    assert [(p.source, p.text) for p in restored_snap.messages[0].parts[:2]] == [
        ("human_user", "/review"),
        ("system_generated", "Expanded restored shortcut text"),
    ]

    # 3. Same user text sent twice with different item IDs keeps both entries!
    id1 = new_analytics_id()
    id2 = new_analytics_id()
    u1 = Message("user", ["same text"])
    u1.additional_properties[ANALYTICS_ITEM_ID_KEY] = id1
    u2 = Message("user", ["same text"])
    u2.additional_properties[ANALYTICS_ITEM_ID_KEY] = id2
    dup_snap = project_prepared_request([u1, u2])
    assert [m.occurrence_id for m in dup_snap.messages] == [id1, id2]

    # 4. refresh_last_words_reminder tags refreshed LAST_WORDS block as summary!
    from tests.support.reminder_stack import reminder_pair

    reminder_mw, lw_state = reminder_pair()
    lw_state.set_last_words("updated progress note")
    msg_list = [Message("user", ["do work"])]
    idx = reminder_mw.refresh_last_words_reminder(msg_list)
    assert idx == 0
    lw_snap = project_prepared_request(msg_list)
    assert lw_snap.messages[0].parts[-1].source == "summary"
    assert lw_snap.messages[0].parts[-1].is_summary is True


def test_projection_captures_current_content_without_mutating_prior_snapshot() -> None:
    """In-place Content mutation never leaks stale text into a later projection or mutates an earlier snapshot."""
    content = Content.from_text("You may delete the output.")
    message = Message("user", [content])
    message.additional_properties[ANALYTICS_ITEM_ID_KEY] = new_analytics_id()
    fallback_ids = FallbackIdMap()

    first = project_prepared_request([message], fallback_ids=fallback_ids)
    content.text = "Do not delete any output."
    second = project_prepared_request([message], fallback_ids=fallback_ids)

    assert first.messages[0].parts[0].text == "You may delete the output."
    assert second.messages[0].parts[0].text == "Do not delete any output."


def test_fallback_id_map_evicts_collected_messages_deterministically() -> None:
    """FallbackIdMap uses weak object identity: live messages keep one ID and collected ones evict deterministically."""
    fallback = FallbackIdMap()
    msg1 = Message("user", ["first"])
    id1 = fallback.get_or_mint(msg1)
    assert fallback.get_or_mint(msg1) == id1
    assert len(fallback) == 1

    # A distinct live message gets a distinct ID.
    msg2 = Message("user", ["second"])
    id2 = fallback.get_or_mint(msg2)
    assert id2 != id1
    assert len(fallback) == 2

    # Dropping msg1 and collecting deterministically evicts its weak entry without relying on address reuse.
    del msg1
    gc.collect()
    assert len(fallback) == 1
    assert fallback.get_or_mint(msg2) == id2

    del msg2
    gc.collect()
    assert len(fallback) == 0


def test_long_history_projection_preserves_every_message_without_truncation() -> None:
    """200-turn history projects every message completely with zero silent truncation."""
    messages: list[Message] = []
    for i in range(200):
        role = "user" if i % 2 == 0 else "assistant"
        m = Message(role, [Content.from_text(f"turn message {i}")])
        m.additional_properties[ANALYTICS_ITEM_ID_KEY] = new_analytics_id()
        messages.append(m)

    snap = project_prepared_request(messages)
    assert snap.completeness == "complete"
    assert len(snap.messages) == 200
    assert snap.messages[0].parts[0].text == "turn message 0"
    assert snap.messages[-1].parts[0].text == "turn message 199"


def test_real_compaction_producers_preserve_summary_source_and_covered_counts() -> None:
    """Real fold, tool-group compaction summary, and LAST_WORDS all project as source='summary'."""
    from tests.support.reminder_stack import reminder_pair

    # 1. Real general fold producer (_compress_state)
    marker = Message("user", ["fold boundary"])
    marker.additional_properties[HistoryMarkerKind.KEY] = HistoryMarkerKind.TURN
    marker.additional_properties["_turn_id"] = "m-1"
    marker.additional_properties["_turn"] = 1
    u_old = Message("user", ["earlier user task"])
    a_old = Message("assistant", ["earlier assistant work"])
    u_curr = Message("user", ["current user request"])
    state: dict[str, Any] = {"messages": [u_old, a_old, marker, u_curr]}
    _compress_state(state, "m-1", "Folded summary of earlier work.")
    fold_summary = state["messages"][0]

    # 2. Real tool-group compaction summary producer (_make_summary_message)
    group_summary = _make_summary_message(
        "[Tool Summary] read_file(a.py) -> ok",
        summary_id="sum-grp-1",
        original_ids=["orig-1", "orig-2"],
        group_id="grp-1",
    )

    # 3. Real LAST_WORDS producer (SystemReminderMiddleware + LastWordsState)
    reminder_mw, lw_state = reminder_pair()
    lw_state.set_last_words("Progress note for dropped tool calls.")
    wire_list = [fold_summary, group_summary, u_curr]
    refreshed_idx = reminder_mw.refresh_last_words_reminder(wire_list)
    assert refreshed_idx == 2

    snap = project_prepared_request(wire_list)
    assert snap.completeness == "complete"
    assert len(snap.messages) == 3

    # General fold summary: source='summary', is_summary=True, exact covered count (3 replaced messages incl. turn marker).
    fold_ev = snap.messages[0]
    assert fold_ev.source == "summary"
    assert fold_ev.is_summary is True
    assert fold_ev.parts[0].source == "summary"
    assert fold_ev.parts[0].is_summary is True
    assert fold_ev.parts[0].covers_message_count == 3

    # Tool-group compaction summary: source='summary', is_summary=True, exact covered count from original_ids (2).
    grp_ev = snap.messages[1]
    assert grp_ev.source == "summary"
    assert grp_ev.is_summary is True
    assert grp_ev.parts[0].source == "summary"
    assert grp_ev.parts[0].is_summary is True
    assert grp_ev.parts[0].covers_message_count == 2

    # LAST_WORDS block on current user message: human text stays human_user, LAST_WORDS part is summary!
    curr_ev = snap.messages[2]
    assert curr_ev.parts[0].source == "human_user"
    assert curr_ev.parts[-1].source == "summary"
    assert curr_ev.parts[-1].is_summary is True


def test_hosted_content_projection_preserves_typed_fields_media_placeholders_and_incompleteness() -> None:
    """Real canonical hosted Content factories retain tool identity, family, provider, args, text, and media placeholders."""
    search_call = Content.from_search_tool_call(
        "search1",
        tool_name="web_search",
        arguments={"query": "requested facts"},
        hosted_provider="openai",
    )
    search_res = Content.from_search_tool_result(
        "search1",
        tool_name="web_search",
        result="Policy summary",
        items=[Content.from_text("Extra search snippet")],
        hosted_provider="openai",
    )
    mcp_call = Content.from_mcp_server_tool_call(
        "mcp1",
        "connect",
        server_name="ssh_mcp",
        arguments={"server": "production", "command": "hostname"},
        hosted_provider="openai",
    )
    mcp_res = Content.from_mcp_server_tool_result(
        "mcp1",
        output="Authoritative remote output",
        hosted_provider="anthropic",
    )
    shell_call = Content.from_shell_tool_call(
        call_id="sh1",
        commands=["cat policy.txt"],
        timeout_ms=5000,
        hosted_provider="openai",
    )
    shell_res = Content.from_shell_tool_result(
        call_id="sh1",
        outputs=[Content.from_shell_command_output(stdout="Do not delete files", stderr="", exit_code=0)],
        hosted_provider="openai",
    )
    code_call = Content.from_code_interpreter_tool_call(
        call_id="ci1",
        inputs=[Content.from_text('{"code": "print(123)"}')],
        hosted_provider="openai",
    )
    code_res = Content.from_code_interpreter_tool_result(
        call_id="ci1",
        outputs=[
            Content.from_text("123"),
            Content.from_data(b"\x89PNGfakebinarydata", media_type="image/png"),
        ],
        hosted_provider="openai",
    )
    img_res = Content.from_image_generation_tool_result(
        image_id="img1",
        outputs=[Content.from_data(b"RAWIMAGEBYTES", media_type="image/png")],
        hosted_provider="openai",
    )

    msg = Message(
        "assistant",
        [search_call, search_res, mcp_call, mcp_res, shell_call, shell_res, code_call, code_res, img_res],
    )
    snap = enrich_request_snapshot(project_prepared_request([msg]))
    assert snap.completeness == "complete"
    parts = snap.messages[0].parts
    assert len(parts) == 9

    # 0 & 1: Search call & result preserve real tool_name (not overwritten by fallback label), family, provider, args, text.
    assert parts[0].tool_name == "web_search"
    assert parts[0].hosted_family == "search"
    assert parts[0].provider == "openai"
    assert json.loads(parts[0].arguments_json) == {"query": "requested facts"}
    assert parts[1].tool_name == "web_search"
    assert parts[1].hosted_family == "search"
    assert parts[1].provider == "openai"
    assert "Policy summary" in parts[1].text and "Extra search snippet" in parts[1].text

    # 2 & 3: MCP call preserves host server_name separately from colliding tool 'server' arg; result preserves output.
    assert parts[2].tool_name == "connect"
    assert parts[2].server_name == "ssh_mcp"
    assert parts[2].hosted_family == "mcp"
    assert parts[2].provider == "openai"
    assert json.loads(parts[2].arguments_json) == {"server": "production", "command": "hostname"}
    assert parts[3].hosted_family == "mcp"
    assert parts[3].provider == "anthropic"
    assert parts[3].tool_name == "Hosted MCP"  # fallback display label only when unnamed
    assert parts[3].text == "Authoritative remote output"

    # 4 & 5: Shell call preserves commands/timeout; shell result preserves stdout text.
    assert parts[4].hosted_family == "shell"
    assert parts[4].provider == "openai"
    assert parts[4].tool_name == "Hosted Shell"
    assert json.loads(parts[4].arguments_json) == {"commands": ["cat policy.txt"], "timeout_ms": 5000}
    assert parts[5].hosted_family == "shell"
    assert parts[5].text == "Do not delete files"

    # 6 & 7: Code interpreter unwraps code input and preserves stdout + media placeholder without raw PNG bytes.
    assert parts[6].hosted_family == "code"
    assert json.loads(parts[6].arguments_json) == {"code": "print(123)"}
    assert parts[7].hosted_family == "code"
    assert parts[7].text == "123"
    assert parts[7].media_type == "image/png"
    assert "PNGfakebinarydata" not in parts[7].text

    # 8: Image generation keeps image_id, media_type placeholder, and zero raw bytes.
    assert parts[8].call_id == "img1"
    assert parts[8].hosted_family == "image"
    assert parts[8].media_type == "image/png"
    assert parts[8].text == ""

    # Unrepresented nested hosted content must NOT claim completeness='complete'.
    unrep = Content.from_hosted_tool_result("u1", tool_name="opaque_tool", items=[Content("custom_opaque_blob")])
    unrep_snap = project_prepared_request([Message("assistant", [unrep])])
    assert unrep_snap.completeness == "incomplete"
    assert "unrepresented_hosted_content" in unrep_snap.incompleteness_reasons


async def test_fixed_handle_service_prefix_clears_when_intermediate_turn_lacks_snapshot() -> None:
    """Fixed conv_* handle clears stale service_prefix if an intermediate turn lands without a snapshot."""
    session = AgentSession(session_id="sess-conv-fixed", scope_fingerprint="fp-conv")

    # Turn 1: normal post-prepare client lands on fixed handle 'conv_abc' -> prefix confirmed.
    client1 = _ScriptedPreparedClient(
        [ChatResponse(messages=[Message("assistant", [Content.from_text("resp 1")])], conversation_id="conv_abc")]
    )
    loop1 = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client1))
    await loop1.get_response(
        [Message("user", ["turn 1"])],
        stream=False,
        options={"store": True},
        client_kwargs={"session": session},
    )
    assert session.service_prefix is not None
    assert session.service_prefix.handle == "conv_abc"

    # Turn 2: response lands on the SAME handle 'conv_abc' via a client without post-prepare observer
    # (so landed snapshot is evidence_unavailable) -> MUST clear stale prefix!
    client2 = _CustomClientWithoutPostPrepare(
        [ChatResponse(messages=[Message("assistant", [Content.from_text("resp 2")])], conversation_id="conv_abc")]
    )
    loop2 = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client2))
    await loop2.get_response(
        [Message("user", ["turn 2"])],
        stream=False,
        options={"conversation_id": "conv_abc", "store": True},
        client_kwargs={"session": session},
    )
    assert session.service_prefix is None

    # Turn 3: continues on 'conv_abc' and calls a tool -> MUST be incomplete/prefix_unavailable,
    # NEVER silently stitching Turn 1 + Turn 3 as complete!
    client3 = _ScriptedPreparedClient(
        [
            ChatResponse(
                messages=[Message("assistant", [Content.from_function_call("c3", "run_cmd", arguments={"cmd": "ls"})])],
                response_id="resp-3",
                conversation_id="conv_abc",
            ),
            ChatResponse(messages=[Message("assistant", [Content.from_text("resp 3")])], conversation_id="conv_abc"),
        ]
    )
    capture = _CapturingToolMiddleware()
    loop3 = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client3), middleware=[capture])
    await loop3.get_response(
        [Message("user", ["turn 3"])],
        stream=False,
        options={"conversation_id": "conv_abc", "store": True, "tools": [_make_tool()]},
        client_kwargs={"session": session},
    )

    assert len(capture.captured) == 1
    _tool, snap3, _prefix = capture.captured[0]
    assert snap3 is not None
    assert snap3.completeness == "incomplete"
    assert "prefix_unavailable" in snap3.incompleteness_reasons
    assert all("turn 1" not in part.text for msg in snap3.messages for part in msg.parts)


class _StoredScriptedClient(BaseChatClient):
    """Real BaseChatClient with STORES_BY_DEFAULT=True for streaming/blocking service-prefix tests."""

    STORES_BY_DEFAULT = True

    def __init__(self, responses: Sequence[ChatResponse | Exception]) -> None:
        super().__init__()
        self._responses = list(responses)
        self.seen_requests: list[tuple[list[Message], dict[str, Any]]] = []

    def _inner_get_response(
        self,
        *,
        messages: Sequence[Message],
        stream: bool,
        options: Mapping[str, Any],
        **kwargs: Any,
    ) -> Awaitable[ChatResponse[Any]] | ResponseStream[ChatResponseUpdate, ChatResponse[Any]]:
        del kwargs
        self.seen_requests.append((list(messages), dict(options)))
        item = self._responses.pop(0)
        if not stream:

            async def _blocking() -> ChatResponse[Any]:
                if isinstance(item, Exception):
                    raise item
                return item

            return _blocking()

        if isinstance(item, Exception):
            err = item

            async def _fail_stream() -> AsyncIterable[ChatResponseUpdate]:
                raise err
                yield ChatResponseUpdate(role="assistant", contents=[])  # pragma: no cover

            return ResponseStream(_fail_stream(), finalizer=ChatResponse.from_updates)

        resp = item

        async def _gen() -> AsyncIterable[ChatResponseUpdate]:
            for msg in resp.messages:
                yield ChatResponseUpdate(
                    role=msg.role,
                    contents=list(msg.contents),
                    response_id=resp.response_id,
                    conversation_id=resp.conversation_id,
                    finish_reason=resp.finish_reason,
                )

        return ResponseStream(_gen(), finalizer=lambda _updates, r=resp: r)


async def test_service_prefix_advance_preserves_response_projection_incompleteness_reasons() -> None:
    """Service-side prefix advance propagates unrepresented response content reasons like local replay."""
    for store in (False, True):
        unrepresented = Content(type="custom_unrepresented_block")
        resp1 = ChatResponse(
            messages=[Message("assistant", [unrepresented, Content.from_text("Finished turn 1.")])],
            response_id="resp-unrep-1",
            conversation_id="resp-unrep-1" if store else None,
            finish_reason="stop",
        )
        resp2_call = ChatResponse(
            messages=[Message("assistant", [Content.from_function_call("c1", "run_cmd", arguments={"cmd": "status"})])],
            response_id="resp-unrep-2",
            conversation_id="resp-unrep-2" if store else None,
        )
        resp2_done = ChatResponse(
            messages=[Message("assistant", [Content.from_text("Done.")])],
            response_id="resp-unrep-3",
            conversation_id="resp-unrep-3" if store else None,
            finish_reason="stop",
        )

        client = _StoredScriptedClient([resp1, resp2_call, resp2_done])
        client.STORES_BY_DEFAULT = store  # type: ignore[misc]
        capture = _CapturingToolMiddleware()
        loop = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client), max_iterations=4)
        agent = Agent(client=loop, tools=[_make_tool()], middleware=[capture])
        session = agent.create_session(scope_fingerprint="fp-unrep")

        await agent.run([Message("user", ["Turn 1"])], stream=False, session=session, options={"store": store})
        if store:
            assert session.service_prefix is not None
            assert session.service_prefix.confirmed_snapshot.completeness == "incomplete"
            assert "unrepresented_content" in session.service_prefix.confirmed_snapshot.incompleteness_reasons

        await agent.run([Message("user", ["Turn 2"])], stream=False, session=session, options={"store": store})

        assert len(capture.captured) == 1
        _tool, snap, _prefix = capture.captured[0]
        assert snap is not None
        assert snap.completeness == "incomplete"
        assert "unrepresented_content" in snap.incompleteness_reasons
        assert any(part.kind == "other" for msg in snap.messages for part in msg.parts)


def test_structured_media_projection_preserves_text_and_plain_data_without_mutating_live_payloads() -> None:
    """Real Anthropic WebFetch PDF/text + plain 'data' JSON + local tool media preserve exact text and placeholders."""
    from anthropic.types import (
        Base64PDFSource,
        DocumentBlock,
        PlainTextSource,
        WebFetchBlock,
        WebFetchToolResultBlock,
    )

    from chrys.foundation.hosted_tools import ANTHROPIC_HOSTED_WIRE_BLOCK_KEY
    from chrys.service.llm.anthropic_messages.server_tools import decode_server_tool_result

    pdf_b64 = base64.b64encode(b"%PDF-1.7\nBINARY_DOCUMENT_SENTINEL\n%%EOF").decode("ascii")
    png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nPNG_BINARY_SENTINEL").decode("ascii")

    # 1. Real Anthropic SDK WebFetch PDF -> media placeholder, zero base64 payload in text, live Content untouched.
    pdf_block = WebFetchToolResultBlock(
        type="web_fetch_tool_result",
        tool_use_id="fetch-pdf",
        content=WebFetchBlock(
            type="web_fetch_result",
            url="https://example.test/report.pdf",
            retrieved_at="2026-11-30T10:00:00Z",
            content=DocumentBlock(
                type="document",
                title="Quarterly Report",
                source=Base64PDFSource(type="base64", media_type="application/pdf", data=pdf_b64),
            ),
        ),
    )
    pdf_content = decode_server_tool_result(pdf_block)
    pdf_result_before = json.dumps(pdf_content.result, sort_keys=True)
    wire_block_before = json.dumps(pdf_content.additional_properties[ANTHROPIC_HOSTED_WIRE_BLOCK_KEY], sort_keys=True)

    # 2. Real Anthropic SDK WebFetch PlainTextSource -> full text preserved verbatim, including
    #    literal data-URI strings and base64-looking text (explicit text type must NEVER be reclassified as media!).
    plain_text = "Authorization policy: inspect only.\nJVBERi0xLjcK"
    literal_data_uri = "data:image/png;base64,SGVsbG8="
    text_block = WebFetchToolResultBlock(
        type="web_fetch_tool_result",
        tool_use_id="fetch-txt",
        content=WebFetchBlock(
            type="web_fetch_result",
            url="https://example.test/policy.txt",
            content=DocumentBlock(
                type="document",
                title="Policy",
                source=PlainTextSource(type="text", media_type="text/plain", data=plain_text),
            ),
        ),
    )
    text_content = decode_server_tool_result(text_block)
    literal_uri_text_block = WebFetchToolResultBlock(
        type="web_fetch_tool_result",
        tool_use_id="fetch-literal-uri",
        content=WebFetchBlock(
            type="web_fetch_result",
            url="https://example.test/data-uri-doc.txt",
            content=DocumentBlock(
                type="document",
                title="Data URI Doc",
                source=PlainTextSource(type="text", media_type="text/plain", data=literal_data_uri),
            ),
        ),
    )
    literal_uri_text_content = decode_server_tool_result(literal_uri_text_block)

    # 3. Ordinary tool JSON with "data" keys and literal data-URI strings (must NEVER be stripped or reclassified!).
    plain_json_result = Content.from_function_result(
        "c-plain",
        result={
            "data": "SGVsbG8gd29ybGQh",
            "literal_uri": literal_data_uri,
            "query": {"type": "query_result", "media_type": "application/json", "data": {"rows": [1, 2]}},
            "no_mime": {"type": "base64", "data": "kept-because-no-media-type"},
            "status": "ok",
        },
    )

    # 4. Local tool results carrying canonical Content media items (as read_file / MCP tools produce)
    #    and hosted results carrying typed structured media payloads (typed base64 source, serialized data Content, raw bytes).
    local_content_media = Content.from_function_result(
        "c-local-content",
        result=[Content.from_data(b"\x89PNGLOCAL", media_type="image/png"), Content.from_text("local caption")],
    )
    local_uri_media = Content.from_function_result(
        "c-local-uri",
        result=[Content.from_uri(f"data:application/pdf;base64,{pdf_b64}", media_type="application/pdf")],
    )
    hosted_dict_payload = {
        "attachment": {"type": "base64", "media_type": "application/pdf", "data": pdf_b64},
        "raw": b"\x00\x01RAW_HOSTED_BYTES",
        "serialized_image": {"type": "data", "media_type": "image/png", "uri": f"data:image/png;base64,{png_b64}"},
        "literal_uri_example": literal_data_uri,
        "note": "kept metadata",
    }
    hosted_dict_media = Content.from_hosted_tool_result(
        "h-dict-1",
        tool_name="fetch_bundle",
        result=hosted_dict_payload,
    )

    snap = project_prepared_request(
        [
            Message("assistant", [pdf_content, text_content, literal_uri_text_content, hosted_dict_media]),
            Message("tool", [plain_json_result, local_content_media, local_uri_media]),
        ]
    )
    assert snap.completeness == "complete"
    assert snap.incompleteness_reasons == ()

    pdf_part, txt_part, literal_uri_txt_part, hosted_dict_part = snap.messages[0].parts
    assert pdf_part.kind == "hosted_tool_result"
    assert pdf_part.hosted_family == "fetch"
    assert pdf_part.tool_name == "web_fetch"
    assert pdf_part.provider == "anthropic"
    assert pdf_part.source == "untrusted_tool"
    assert pdf_part.media_type == "application/pdf"
    assert pdf_b64 not in pdf_part.text
    assert "https://example.test/report.pdf" in pdf_part.text
    assert "Quarterly Report" in pdf_part.text
    assert "2026-11-30T10:00:00Z" in pdf_part.text
    # Live Content.result and wire replay block MUST stay untouched!
    assert json.dumps(pdf_content.result, sort_keys=True) == pdf_result_before
    assert (
        json.dumps(pdf_content.additional_properties[ANTHROPIC_HOSTED_WIRE_BLOCK_KEY], sort_keys=True)
        == wire_block_before
    )
    assert pdf_b64 in str(pdf_content.result)

    assert txt_part.kind == "hosted_tool_result"
    assert txt_part.media_type == ""
    assert "Authorization policy: inspect only." in txt_part.text
    assert "JVBERi0xLjcK" in txt_part.text
    assert "https://example.test/policy.txt" in txt_part.text

    # Explicit PlainTextSource containing a literal data URI MUST remain plain text (no image/png reclassification!).
    assert literal_uri_txt_part.kind == "hosted_tool_result"
    assert literal_uri_txt_part.media_type == ""
    assert literal_data_uri in literal_uri_txt_part.text
    assert "https://example.test/data-uri-doc.txt" in literal_uri_txt_part.text

    assert "application/pdf" in hosted_dict_part.media_type
    assert "application/octet-stream" in hosted_dict_part.media_type
    assert "image/png" in hosted_dict_part.media_type
    assert pdf_b64 not in hosted_dict_part.text
    assert png_b64 not in hosted_dict_part.text
    assert "RAW_HOSTED_BYTES" not in hosted_dict_part.text
    assert literal_data_uri in hosted_dict_part.text
    assert "kept metadata" in hosted_dict_part.text
    # Live hosted dict payload MUST stay untouched!
    assert hosted_dict_payload["attachment"]["data"] == pdf_b64
    assert hosted_dict_payload["raw"] == b"\x00\x01RAW_HOSTED_BYTES"
    assert hosted_dict_payload["serialized_image"]["uri"] == f"data:image/png;base64,{png_b64}"

    plain_part, local_content_part, local_uri_part = snap.messages[1].parts
    assert plain_part.media_type == ""
    parsed_plain = json.loads(plain_part.text)
    assert parsed_plain == {
        "data": "SGVsbG8gd29ybGQh",
        "literal_uri": literal_data_uri,
        "query": {"type": "query_result", "media_type": "application/json", "data": {"rows": [1, 2]}},
        "no_mime": {"type": "base64", "data": "kept-because-no-media-type"},
        "status": "ok",
    }

    assert local_content_part.media_type == "image/png"
    assert local_content_part.text == "local caption"
    assert "PNGLOCAL" not in local_content_part.text

    assert local_uri_part.media_type == "application/pdf"
    assert local_uri_part.text == ""
    assert pdf_b64 not in local_uri_part.text


@pytest.mark.parametrize(
    ("wire_options", "force_stateless", "expected_handle", "expected_cont", "expected_ambig"),
    [
        ({"conversation": {"id": "conv_known"}}, False, "conv_known", True, False),
        ({"extra_body": {"conversation": {"id": "conv_known"}}}, False, "conv_known", True, False),
        ({"conversation": {"id": "conv_old"}, "conversation_id": "conv_known"}, False, "conv_known", True, False),
        ({"previous_response_id": "resp_old", "conversation_id": "resp_known"}, False, "resp_known", True, False),
        (
            {"conversation_id": "resp_known", "extra_body": {"previous_response_id": "resp_other"}},
            False,
            "resp_other",
            True,
            False,
        ),
        (
            {"conversation_id": "resp_known", "extra_body": {"previous_response_id": None}},
            False,
            None,
            False,
            False,
        ),
        (
            {"conversation": {"id": "conv_known"}, "extra_body": {"conversation": None}},
            False,
            None,
            False,
            False,
        ),
        (
            {"conversation_id": "resp_known", "extra_body": {"previous_response_id": ""}},
            False,
            None,
            False,
            False,
        ),
        (
            {"conversation_id": "resp_known", "extra_body": {"conversation": None}},
            False,
            "resp_known",
            True,
            False,
        ),
        (
            {
                "conversation_id": "resp_known",
                "extra_body": {"previous_response_id": None, "conversation": {"id": "conv_known"}},
            },
            False,
            "conv_known",
            True,
            False,
        ),
        (
            {"conversation_id": "resp_known", "extra_body": {"conversation": {"id": "conv_other"}}},
            False,
            None,
            True,
            True,
        ),
        (
            {"conversation_id": "resp_known", "conversation": {"id": "conv_other"}},
            False,
            None,
            True,
            True,
        ),
        (
            {"conversation_id": "resp_known", "extra_body": {"conversation_id": "resp_other"}},
            False,
            None,
            True,
            True,
        ),
        (
            {"previous_response_id": "resp_known", "extra_body": {"conversation": {"id": "conv_known"}}},
            True,
            None,
            False,
            False,
        ),
        ({"conversation_id": LOCAL_HISTORY_CONVERSATION_ID}, False, None, False, False),
    ],
)
def test_effective_service_handle_precedence_overrides_and_stateless_controls(
    wire_options: dict[str, Any],
    force_stateless: bool,
    expected_handle: str | None,
    expected_cont: bool,
    expected_ambig: bool,
) -> None:
    """Effective handle resolution matches provider alias mapping, SDK extra_body merge, and forced-stateless."""
    resolved = resolve_effective_conversation_handle(
        wire_options,
        force_stateless=force_stateless,
        ignored_handle=LOCAL_HISTORY_CONVERSATION_ID,
    )
    assert resolved.handle == expected_handle
    assert resolved.is_continuation is expected_cont
    assert resolved.ambiguous is expected_ambig
    assert extract_service_handle(wire_options, force_stateless=force_stateless) == expected_handle

    scope = "scope-handle-matrix"
    session = AgentSession(scope_fingerprint=scope)
    base = project_prepared_request([Message("user", ["known turn 1"])], scope_fingerprint=scope)
    prefix_handle = "conv_known" if expected_handle == "conv_known" else "resp_known"
    prefix = session.advance_service_prefix(handle=prefix_handle, scope_fingerprint=scope, base_snapshot=base)

    snap = project_prepared_request(
        [Message("user", ["turn 2"])],
        wire_options=wire_options,
        service_prefix=prefix,
        scope_fingerprint=scope,
        force_stateless=force_stateless,
    )
    texts = [m.parts[0].text for m in snap.messages]
    assert snap.service_handle == expected_handle
    assert snap.is_service_continuation is expected_cont
    if expected_ambig:
        assert snap.completeness == "incomplete"
        assert snap.incompleteness_reasons == ("ambiguous_service_handle",)
        assert snap.prefix_snapshot_id is None
        assert texts == ["turn 2"]
    elif expected_handle == prefix_handle:
        assert snap.completeness == "complete"
        assert snap.incompleteness_reasons == ()
        assert snap.prefix_snapshot_id == base.request_id
        assert texts == ["known turn 1", "turn 2"]
    elif expected_handle is not None:
        assert snap.completeness == "incomplete"
        assert snap.incompleteness_reasons == ("prefix_unavailable",)
        assert snap.prefix_snapshot_id is None
        assert texts == ["turn 2"]
    else:
        assert snap.completeness == "complete"
        assert snap.incompleteness_reasons == ()
        assert snap.prefix_snapshot_id is None
        assert texts == ["turn 2"]
