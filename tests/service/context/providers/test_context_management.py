# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unit tests for ContextManagementProvider.

Tests the provider's before_run hook (instruction/tool injection),
the three tool method wrappers, and ContextManager wiring.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any
from unittest.mock import patch

import pytest

from chrys.foundation.models.history_markers import HistoryMarkerKind, LastWordsRecord, dropped_records_heading
from chrys.foundation.tool_result_metadata import TOOL_ERROR_KIND_METADATA_KEY
from chrys.foundation.trajectory.metadata import read_analytics_item_id
from chrys.kernel import AgentSession, Content, Message, SessionContext, set_excluded
from chrys.service.context.compaction import UnifiedContextStrategy
from chrys.service.context.providers.archive_index import is_archived_summary
from chrys.service.context.providers.context_management import ContextManagementProvider, _format_messages_as_text
from chrys.service.context.providers.history import CompressibleHistoryProvider
from chrys.service.profiles.models.resolver import default_profile
from chrys.service.tools.result_metadata import tool_result_metadata
from tests.kernel._fakes import (
    _assert_actionable_argument_error,
    _call_response,
    _ProbeFunction,
    _result_contents,
    _stack,
    _text_response,
    _user,
)
from tests.support.provider_errors import openai_context_overflow

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_HISTORY_SOURCE_ID = CompressibleHistoryProvider.DEFAULT_SOURCE_ID

if TYPE_CHECKING:
    from pathlib import Path


def _build_state(num_turns: int) -> dict:
    """Build a history state dict simulating *num_turns* of conversation with markers."""
    state: dict = {"messages": [], "compressed_msgs": [], "turn_counter": 0}
    for i in range(1, num_turns + 1):
        state["messages"].append(Message("user", [f"User message turn {i}"]))
        state["messages"].append(Message("assistant", [f"Assistant response turn {i}"]))
        CompressibleHistoryProvider.insert_marker(state, i)
    return state


def _make_provider(*, tool_result_ceiling_tokens: int | None = None) -> ContextManagementProvider:
    return ContextManagementProvider(
        default_profile(),
        strategy=UnifiedContextStrategy(),
        tool_result_ceiling_tokens=tool_result_ceiling_tokens,
    )


def _bind_session(provider: ContextManagementProvider, history_state: dict | None = None) -> AgentSession:
    """Create a session, optionally seed history state, and bind to provider."""
    session = AgentSession()
    state = history_state if history_state is not None else {}
    session.state[_HISTORY_SOURCE_ID] = state
    # Simulate before_run binding
    provider._session = session
    provider._strategy.bind_state(state)
    return session


# ---------------------------------------------------------------------------
# before_run: instruction + tool injection
# ---------------------------------------------------------------------------


class TestBeforeRun:
    @pytest.mark.asyncio
    async def test_injects_instructions(self) -> None:
        provider = _make_provider()
        session = AgentSession()
        context = SessionContext(input_messages=[])

        await provider.before_run(agent=None, session=session, context=context, state={})

        assert len(context.instructions) == 1
        text = " ".join(context.instructions[0].split())
        assert "Context self-management" in text
        assert "compress_context" in text
        assert "user's own content is" in text
        assert "always first" in text
        assert "trailing `<system-reminder>`" in text
        assert "`&lt;system-reminder&gt;`" in text
        assert "literal user-authored text" in text
        # Compaction + cross-turn compression awareness
        assert "compaction and compression" in text.lower()
        assert "LAST_WORDS" in text
        assert "subagent" in text
        # Must not leak context management details to the user
        assert "silently" in text
        # The platform compacts by itself: no usage figure tells the model to fold.
        assert "platform compacts on its own" in text
        assert "50%" not in text
        assert "proactively" not in text
        # Usage is information: nothing in the instructions makes folding the model's job.
        assert "Context usage is informational" in text
        assert "`compress_context` is optional" in text
        assert "high usage alone is no reason" in text
        assert "use `compress_context`" not in text.lower()

    @pytest.mark.asyncio
    async def test_instructions_say_what_frees_context_where_nothing_compacts_on_its_own(self) -> None:
        """With automatic compaction off only the model's own folds free context, so it is told that they do."""
        provider = ContextManagementProvider(
            default_profile(), strategy=UnifiedContextStrategy(compaction_enabled=False)
        )
        context = SessionContext(input_messages=[])

        await provider.before_run(agent=None, session=AgentSession(), context=context, state={})

        text = " ".join(context.instructions[0].split())
        assert "Automatic compaction is turned off" in text
        assert "`compress_context` folds completed work into a summary" in text
        assert "before the window overflows" in text
        assert "50%" not in text
        assert "platform compacts on its own" not in text
        assert "automatically compressed" not in text
        # The rest of the instructions is the same.
        assert "`list_compressed_contexts` shows available fold markers" in text
        assert "silently" in text

    @pytest.mark.asyncio
    async def test_injects_three_tools(self) -> None:
        provider = _make_provider()
        session = AgentSession()
        context = SessionContext(input_messages=[])

        await provider.before_run(agent=None, session=session, context=context, state={})

        tool_names = {t.name for t in context.tools}
        assert tool_names == {"compress_context", "recall_context", "list_compressed_contexts"}

    @pytest.mark.asyncio
    async def test_binds_session(self) -> None:
        provider = _make_provider()
        session = AgentSession()
        context = SessionContext(input_messages=[])

        await provider.before_run(agent=None, session=session, context=context, state={})

        assert provider._session is session

    @pytest.mark.asyncio
    async def test_tools_carry_context_kind_out_of_band(self) -> None:
        from chrys.foundation.tool_kinds import KIND_CONTEXT, get_tool_kind

        provider = _make_provider()
        session = AgentSession()
        context = SessionContext(input_messages=[])

        await provider.before_run(agent=None, session=session, context=context, state={})

        for t in context.tools:
            assert get_tool_kind(t) == KIND_CONTEXT, f"{t.name} should carry KIND_CONTEXT"
            assert t.kind is None, f"{t.name} must keep chrys kinds off FunctionTool.kind"


# ---------------------------------------------------------------------------
# _compress_context
# ---------------------------------------------------------------------------


class TestCompressContext:
    @pytest.mark.asyncio
    async def test_compress_acknowledges_queue_before_the_block_is_available(self) -> None:
        provider = _make_provider()
        state = _build_state(3)
        _bind_session(provider, state)

        result = await provider._compress_context(marker_id="turn_2", summary="Summary of turns 1-2")
        assert result.startswith("Queued compression through turn_2.")
        assert "History now has" not in result
        assert state["compressed_msgs"] == []
        assert "turn_2" not in provider._list_compressed_contexts()

        assert await provider._strategy(state["messages"])
        assert len(state["compressed_msgs"]) == 1
        block = state["compressed_msgs"][0]
        assert f"compressed_context_id={block.compressed_context_id}" in result
        assert block.compressed_context_id in provider._list_compressed_contexts()
        assert block.summary_text == "Summary of turns 1-2"

    @pytest.mark.asyncio
    async def test_compress_invalid_marker(self) -> None:
        provider = _make_provider()
        state = _build_state(2)
        _bind_session(provider, state)

        result = await provider._compress_context(marker_id="marker_999", summary="nope")

        assert result.startswith("Error:")

    @pytest.mark.asyncio
    async def test_compress_estimates_only_replayable_messages(self) -> None:
        provider = _make_provider()
        state = _build_state(3)
        messages = state["messages"]
        set_excluded(messages[1], excluded=True)  # Inside the fold.
        set_excluded(messages[-2], excluded=True)  # Outside the fold.
        nudge = Message("user", ["continue"])
        nudge.additional_properties[HistoryMarkerKind.CONTINUATION_KEY] = True
        injection = Message("user", ["also check the docs"])
        injection.additional_properties[HistoryMarkerKind.INJECTED_KEY] = True
        messages[-1:-1] = [nudge, injection]
        _bind_session(provider, state)

        result = await provider._compress_context(marker_id="turn_2", summary="Summary")

        assert await provider._strategy.flush_pending_compressions()
        replay = await CompressibleHistoryProvider().get_messages("local", state=state)
        assert [m.text for m in replay[1:]] == ["User message turn 3", "also check the docs"]
        assert f"Estimated after all folds queued so far: {len(replay)} visible message(s)" in result
        assert "1 compressed block(s)" in result

    @pytest.mark.parametrize("flush", [False, True])
    async def test_compress_only_queues_markers_beyond_pending_folds(self, flush: bool) -> None:
        provider = _make_provider()
        state = _build_state(4)
        _bind_session(provider, state)
        first = await provider._compress_context("turn_2", "First two turns")

        for covered in ("turn_1", "turn_2"):
            error = await provider._compress_context(covered, "Already covered")
            assert error.startswith("Error:")
            assert "compressed_context_id=" not in error
            assert 'marker_id="turn_3"' in error
            assert 'marker_id="turn_1"' not in error
        assert "turn_1" not in provider._list_compressed_contexts()
        second = await provider._compress_context("turn_3", "Third turn")

        if flush:
            assert await provider._strategy.flush_pending_compressions()
        else:
            wire = await CompressibleHistoryProvider().get_messages("local", state=state)
            assert await provider._strategy(wire)
        blocks = state["compressed_msgs"]
        assert [block.turn_range for block in blocks] == [(1, 2), (3, 3)]
        for result, block in zip((first, second), blocks, strict=True):
            assert f"compressed_context_id={block.compressed_context_id}" in result
            assert block.compressed_context_id in provider._list_compressed_contexts()
        assert "turn_4" in provider._list_compressed_contexts()
        assert "4 visible message(s) and 2 compressed block(s)" in second

    @pytest.mark.parametrize("flush", [False, True])
    @pytest.mark.parametrize(
        ("prior", "queued", "words", "archived"),
        [
            (3, 1, 109, 2),  # Only the pending summary's header pushes the total over 800 tokens.
            (0, 5, 165, 4),  # Merge after folds 3 and 5. A single final merge would archive only 3.
            (3, 2, 165, 4),  # The first merge has already created the index.
        ],
    )
    async def test_estimate_matches_replay_after_each_archive_merge(
        self, flush: bool, prior: int, queued: int, words: int, archived: int
    ) -> None:
        provider = ContextManagementProvider(
            default_profile(), strategy=UnifiedContextStrategy(max_context_tokens=10_000)
        )
        state = _build_state(prior + queued + 1)
        _bind_session(provider, state)
        history = CompressibleHistoryProvider()
        summary = "detail " * words
        for turn in range(1, prior + 1):
            provider._strategy.queue_compression(f"turn_{turn}", summary)
            assert await provider._strategy.flush_pending_compressions()

        before = await history.get_messages("local", state=state)
        results = [
            await provider._compress_context(f"turn_{turn}", summary) for turn in range(prior + 1, prior + queued + 1)
        ]
        assert await history.get_messages("local", state=state) == before
        assert len(state["compressed_msgs"]) == prior

        if flush:
            assert await provider._strategy.flush_pending_compressions()
        else:
            assert await provider._strategy(before)
        replay = await history.get_messages("local", state=state)
        assert sum(is_archived_summary(m) for m in state["messages"]) == archived
        assert len(state["compressed_msgs"]) == prior + queued
        assert f"{len(replay)} visible message(s) and {prior + queued} compressed block(s)" in results[-1]

    async def test_estimates_size_each_queued_summary_once(self, monkeypatch: pytest.MonkeyPatch) -> None:
        provider = _make_provider()
        _bind_session(provider, _build_state(5))
        tokenizer = provider._strategy.tokenizer
        count = type(tokenizer).count_tokens
        measured: list[str] = []

        def record(self, text: str) -> int:
            if text.startswith("[Compressed context:"):
                measured.append(text)
            return count(self, text)

        monkeypatch.setattr(type(tokenizer), "count_tokens", record)
        for turn in (1, 2, 3, 4):
            await provider._compress_context(f"turn_{turn}", f"Detail {turn}")
        assert [text.split("Summary: ")[1] for text in measured] == ["Detail 1", "Detail 2", "Detail 3", "Detail 4"]

    @pytest.mark.asyncio
    async def test_estimate_preserves_summaries_without_backing_blocks(self) -> None:
        provider = ContextManagementProvider(
            default_profile(), strategy=UnifiedContextStrategy(max_context_tokens=10_000)
        )
        state = _build_state(5)
        history = CompressibleHistoryProvider()
        summary = "detail " * 120
        history.compress(state, "turn_1", summary)
        history.compress(state, "turn_2", summary)
        state["compressed_msgs"].clear()  # The summaries are all that remains of these folds.
        _bind_session(provider, state)

        await provider._compress_context("turn_3", summary)
        result = await provider._compress_context("turn_4", summary)
        assert await provider._strategy.flush_pending_compressions()

        # Only turn 3 can move into the index. The two unbacked summaries must stay.
        replay = await history.get_messages("local", state=state)
        assert len(replay) == 6
        assert len(state["compressed_msgs"]) == 2
        assert "6 visible message(s) and 2 compressed block(s)" in result

    @pytest.mark.asyncio
    async def test_compress_does_not_count_a_summary_the_archive_index_stands_for(self) -> None:
        provider = ContextManagementProvider(
            default_profile(), strategy=UnifiedContextStrategy(max_context_tokens=30_000)
        )
        state = _build_state(4)
        _bind_session(provider, state)
        long_summary = "The model's own account of the work. " + "detail " * 1_200
        for marker_id in ("turn_1", "turn_2"):
            provider._strategy.queue_compression(marker_id, long_summary)
            assert await provider._strategy.flush_pending_compressions()
        assert [is_archived_summary(message) for message in state["messages"][:3]] == [False, True, False]

        result = await provider._compress_context(marker_id="turn_3", summary="Summary")

        # The index, the two summaries still in the request, and the fourth turn's two messages.
        assert "5 visible message(s)" in result
        assert "3 compressed block(s)" in result


# ---------------------------------------------------------------------------
# _list_compressed_contexts
# ---------------------------------------------------------------------------


async def test_list_tool_rejects_extra_arguments_before_execution_and_accepts_retry() -> None:
    provider = _make_provider()
    _bind_session(provider, _build_state(3))
    name = "list_compressed_contexts"
    probe = _ProbeFunction()
    layer, wire = _stack(
        [
            _call_response(("initial", name, {})),
            _call_response(("bad-call", name, {"_call": "check before compressing"})),
            _call_response(("bad-note", name, {"note": "check before compressing"})),
            _call_response(("retry", name, {})),
            _text_response(),
        ]
    )

    response = await layer.get_response([_user()], options={"tools": provider._tools}, middleware=[probe])

    initial, bad_call, bad_note, retry = _result_contents(response)
    for result, field in ((bad_call, "_call"), (bad_note, "note")):
        message = _assert_actionable_argument_error(result, name, f"unknown '{field}'", "Expected: {")
        assert "check before compressing" not in message
    assert initial.exception is retry.exception is None
    assert initial.result == retry.result
    assert "turn_3" in str(retry.result)
    assert [context.arguments for context in probe.contexts] == [{}, {}]
    assert any(bad_call in message.contents for message in wire.calls[2]["messages"])


@pytest.mark.parametrize(
    ("name", "arguments"),
    [
        ("compress_context", {"marker_id": "turn_2", "summary": "Summary"}),
        ("recall_context", {"compressed_context_id": "block", "question": "What changed?"}),
    ],
)
@pytest.mark.parametrize("field", ["_call", "note"])
async def test_context_tools_reject_extra_arguments_before_execution(
    name: str, arguments: dict[str, str], field: str
) -> None:
    provider = _make_provider()
    probe = _ProbeFunction()
    # Leave the provider unbound: an invalid call must never reach its body.
    layer, _wire = _stack([_call_response(("bad", name, {**arguments, field: "extra"})), _text_response()])

    response = await layer.get_response([_user()], options={"tools": provider._tools}, middleware=[probe])

    (result,) = _result_contents(response)
    _assert_actionable_argument_error(result, name, f"unknown '{field}'")
    assert probe.contexts == []


class TestListCompressedContexts:
    def test_empty_state(self) -> None:
        provider = _make_provider()
        state: dict = {"messages": [], "compressed_msgs": []}
        _bind_session(provider, state)

        result = provider._list_compressed_contexts()

        assert result == (
            "No compressed blocks yet; no fold markers available — markers are inserted after each agent turn."
        )

    def test_lists_markers(self) -> None:
        provider = _make_provider()
        state = _build_state(3)
        _bind_session(provider, state)

        result = provider._list_compressed_contexts()

        assert "turn_1" in result
        assert "turn_2" in result
        assert "turn_3" in result

    def test_lists_blocks_after_compress(self) -> None:
        provider = _make_provider()
        state = _build_state(3)
        _bind_session(provider, state)
        CompressibleHistoryProvider.compress(state, "turn_2", "Summary A")

        block = state["compressed_msgs"][0]
        assert all(read_analytics_item_id(message.additional_properties) for message in block.messages)

        result = provider._list_compressed_contexts()

        # One line for the block, told apart by what the user asked; its summary only on request.
        assert f"  - {block.compressed_context_id} · turns 1-2 · {len(block.messages)} messages · " in result
        assert "Summary A" not in result
        assert 'marker_id="turn_3"' in result
        # Folded markers should not appear
        assert 'marker_id="turn_1"' not in result
        assert 'marker_id="turn_2"' not in result

        full = provider._list_compressed_contexts(compressed_context_id=block.compressed_context_id)

        assert "Summary: Summary A" in full
        assert "marker_id=" not in full.split("\n", 2)[2]

    def test_filters_by_turn_range(self) -> None:
        provider = _make_provider()
        state = _build_state(6)
        _bind_session(provider, state)
        first = CompressibleHistoryProvider.compress(state, "turn_2", "Summary A")
        second = CompressibleHistoryProvider.compress(state, "turn_4", "Summary B")

        result = provider._list_compressed_contexts(turn_from=3, turn_to=5)

        assert second in result
        assert first not in result
        assert 'marker_id="turn_5"' in result
        assert 'marker_id="turn_6"' not in result
        assert "Matching this request: 1 block(s), 1 marker(s)." in result

    def test_a_request_the_caller_must_correct_is_a_tool_error(self) -> None:
        provider = _make_provider()
        _bind_session(provider, _build_state(3))

        for arguments in (
            {"compressed_context_id": "ctx_missing"},
            {"cursor": "not-a-cursor"},
            {"cursor": "99"},
            {"turn_from": 3, "turn_to": 1},
        ):
            result = provider._list_compressed_contexts(**arguments)
            assert result.startswith("Error: "), arguments

    def test_pages_fit_the_tool_result_ceiling(self) -> None:
        from chrys.foundation.text.tokenizer import MixedLanguageTokenizer

        provider = _make_provider(tool_result_ceiling_tokens=2_000)
        state = _build_state(400)
        _bind_session(provider, state)
        counter = MixedLanguageTokenizer()

        pages: list[str] = []
        cursor: str | None = None
        while True:
            page = provider._list_compressed_contexts(cursor=cursor)
            pages.append(page)
            assert counter.count_tokens(page) <= 2_000
            if "End of list." in page.split("\n")[1]:
                break
            cursor = page.split('cursor="', 1)[1].split('"', 1)[0]

        assert len(pages) > 2
        listed = [
            line for page in pages for line in page.split("\n") if "marker_id=" in line and line.startswith("  - ")
        ]
        assert listed == [f'  - marker_id="turn_{turn}" (turn {turn})' for turn in range(1, 401)]


# ---------------------------------------------------------------------------
# _recall_context
# ---------------------------------------------------------------------------


class TestRecallContext:
    def test_recall_formatter_preserves_specialized_hosted_calls_and_results(self) -> None:
        image = Content.from_uri("data:image/png;base64,QUJD", media_type="image/png")
        messages = [
            Message(
                "assistant",
                [
                    Content.from_search_tool_call(
                        "search-1",
                        tool_name="web_search",
                        arguments={"query": "Chrys"},
                    ),
                    Content.from_code_interpreter_tool_call(
                        call_id="code-1",
                        inputs=[Content.from_text("print('code input')")],
                    ),
                    Content.from_image_generation_tool_call(image_id="image-1"),
                    Content.from_shell_tool_call(call_id="shell-1", commands=["printf shell-input"]),
                ],
            ),
            Message(
                "tool",
                [
                    Content.from_search_tool_result(
                        "search-1",
                        tool_name="web_search",
                        result="search result",
                    ),
                    Content.from_code_interpreter_tool_result(
                        call_id="code-1",
                        outputs=[Content.from_text("code result")],
                    ),
                    Content.from_image_generation_tool_result(image_id="image-1", outputs=[image]),
                    Content.from_shell_tool_result(
                        call_id="shell-1",
                        outputs=[Content.from_shell_command_output(stdout="shell result", exit_code=0)],
                    ),
                ],
            ),
        ]

        formatted = _format_messages_as_text(messages)

        for fragment in (
            "web_search",
            '"query": "Chrys"',
            "search result",
            "code_interpreter",
            "code input",
            "code result",
            "image_generation",
            '"image_id": "image-1"',
            "image/png image",
            "shell",
            "shell-input",
            "shell result",
        ):
            assert fragment in formatted

    def test_recall_formatter_renders_non_text_function_result(self) -> None:
        messages = [
            Message("assistant", [Content.from_function_call("call", "view_image", arguments={"path": "shot.png"})]),
            Message(
                "tool",
                [Content.from_function_result("call", result=[Content.from_data(b"\x89PNG", "image/png")])],
            ),
        ]

        formatted = _format_messages_as_text(messages)

        assert "[Tool result: [image/png image]]" in formatted
        assert "completed" not in formatted

    def test_recall_formatter_follows_a_user_message_with_the_progress_note_it_carried(self) -> None:
        """The note is recorded beside the message, not in it, and is all that tells what dropped calls did."""
        block = "[LAST_WORDS]\n## Progress\nRewrote the tokenizer\n\nDropped tool calls:\n- shell(make test)"
        opener = Message("user", ["Port the parser"])
        opener.additional_properties[HistoryMarkerKind.LAST_WORDS_RECORD_KEY] = LastWordsRecord(
            block, "## Progress\nRewrote the tokenizer"
        ).to_record()
        opener.additional_properties[HistoryMarkerKind.SYSTEM_REMINDERS_KEY] = [
            {"kind": "catalog", "text": "Available skills: none", "name": "skills"}
        ]
        # A record on anything but a user message is not a progress note.
        answer = Message("assistant", ["The parser is ported."])
        answer.additional_properties[HistoryMarkerKind.LAST_WORDS_RECORD_KEY] = LastWordsRecord("stray", "").to_record()

        formatted = _format_messages_as_text([opener, answer, Message("user", ["Thanks"])])

        assert formatted == (
            f"[user]: Port the parser\n[progress note of this turn]: {block}\n"
            "[assistant]: The parser is ported.\n[user]: Thanks"
        )

    def test_recall_formatter_names_the_sessions_own_copy_of_the_dropped_records(self, tmp_path: Path) -> None:
        """A fork holds copies of the records; the note it recalls must not send it to the parent's."""
        records_dir = "compactions/dropped/turn001"
        parent, fork = tmp_path / "parent", tmp_path / "fork"
        block = (
            "[LAST_WORDS]\n## Progress\nRewrote the tokenizer\n\n"
            f"{dropped_records_heading(records_dir, parent)}\nr1 001 shell(make test)"
        )
        opener = Message("user", ["Port the parser"])
        opener.additional_properties[HistoryMarkerKind.LAST_WORDS_RECORD_KEY] = LastWordsRecord(
            block, "## Progress\nRewrote the tokenizer", records_dir
        ).to_record()

        in_fork = _format_messages_as_text([opener], fork)

        assert f"(records under {(fork / records_dir).absolute().as_posix()}/)" in in_fork
        assert parent.as_posix() not in in_fork
        in_parent = _format_messages_as_text([opener], parent)
        assert in_parent == f"[user]: Port the parser\n[progress note of this turn]: {block}"
        assert in_fork == in_parent.replace(parent.absolute().as_posix(), fork.absolute().as_posix())

    @pytest.mark.asyncio
    async def test_recall_invalid_id(self) -> None:
        provider = _make_provider()
        state = _build_state(2)
        _bind_session(provider, state)

        result = await provider._recall_context(compressed_context_id="ctx_nonexistent", question="what?")

        assert "not found" in result

    @pytest.mark.asyncio
    async def test_recall_empty_block(self) -> None:
        provider = _make_provider()
        state = _build_state(2)
        _bind_session(provider, state)

        # Compress and then empty the block's messages to simulate edge case
        CompressibleHistoryProvider.compress(state, "turn_1", "Summary")
        block = state["compressed_msgs"][0]
        ctx_id = block.compressed_context_id
        block.messages.clear()

        result = await provider._recall_context(compressed_context_id=ctx_id, question="anything?")

        assert "no readable messages" in result

    @pytest.mark.asyncio
    async def test_recall_finds_the_block_by_a_turn_it_holds(self) -> None:
        prompts: list[str] = []

        class _Response:
            text = "remembered"

        class _Client:
            async def get_response(self, messages: list[Any], *, stream: bool, options: Any) -> _Response:
                prompts.append(messages[-1].text)
                return _Response()

            async def aclose(self) -> None:
                pass

        provider = _make_provider()
        state = _build_state(5)
        _bind_session(provider, state)
        CompressibleHistoryProvider.compress(state, "turn_2", "Summary A")
        CompressibleHistoryProvider.compress(state, "turn_4", "Summary B")

        with patch("chrys.service.llm.clients.create_client", return_value=_Client()):
            result = await provider._recall_context(question="what happened?", turn=3)

        assert result == "remembered"
        assert "User message turn 3" in prompts[0]
        assert "User message turn 4" in prompts[0]
        assert "User message turn 2" not in prompts[0]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("arguments", [{}, {"turn": 5}, {"turn": 99}])
    async def test_recall_without_a_block_to_query_says_what_to_give(self, arguments: dict[str, int]) -> None:
        provider = _make_provider()
        state = _build_state(5)
        _bind_session(provider, state)
        CompressibleHistoryProvider.compress(state, "turn_2", "Summary A")

        result = await provider._recall_context(question="what happened?", **arguments)

        assert result.startswith("Error: ")
        assert ("no compressed block holds turn" in result) is bool(arguments)


@pytest.mark.asyncio
async def test_recall_of_an_unfolded_turn_says_only_that_it_has_no_block() -> None:
    """A turn with no block may still be visible, or trimmed without one — neither is promised either way."""
    provider = _make_provider()
    _bind_session(provider, _build_state(5))

    result = await provider._recall_context(question="what happened?", turn=4)

    assert "Only a turn that was folded into a block can be recalled" in result
    assert "still in the conversation itself" not in result
    assert "needs no recall" not in result
    # Phase 2 excludes a turn's tool results without folding it, and a later
    # fold copies the excluded originals into the block: folding it now can
    # bring that work back, so the error promises nothing either way.
    assert "does not bring back" not in result

    @pytest.mark.asyncio
    async def test_recall_passes_session_id_to_client(self) -> None:
        class _Response:
            text = "remembered"

        class _Client:
            async def get_response(self, _messages: list[Any], **_kwargs: Any) -> _Response:
                return _Response()

            async def aclose(self) -> None:
                pass

        provider = ContextManagementProvider(
            default_profile(),
            strategy=UnifiedContextStrategy(),
            session_id="sess-recall",
            parent_session_id="parent-recall",
        )
        state = _build_state(2)
        _bind_session(provider, state)
        CompressibleHistoryProvider.compress(state, "turn_1", "Summary")
        ctx_id = state["compressed_msgs"][0].compressed_context_id

        with patch("chrys.service.llm.clients.create_client", return_value=_Client()) as create_client:
            result = await provider._recall_context(compressed_context_id=ctx_id, question="what happened?")

        assert result == "remembered"
        create_client.assert_called_once()
        assert create_client.call_args.kwargs["session_id"] == "sess-recall"
        assert create_client.call_args.kwargs["parent_session_id"] == "parent-recall"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("answers", [True, False])
    async def test_recall_closes_its_client_on_success_and_failure(self, answers: bool) -> None:
        class _Response:
            text = "remembered"

        class _Client:
            closes = 0

            async def get_response(self, _messages: list[Any], **_kwargs: Any) -> _Response:
                if not answers:
                    raise ConnectionError("offline")
                return _Response()

            async def aclose(self) -> None:
                self.closes += 1

        provider = ContextManagementProvider(default_profile(), strategy=UnifiedContextStrategy())
        state = _build_state(2)
        _bind_session(provider, state)
        CompressibleHistoryProvider.compress(state, "turn_1", "Summary")
        ctx_id = state["compressed_msgs"][0].compressed_context_id
        client = _Client()

        with patch("chrys.service.llm.clients.create_client", return_value=client):
            result = await provider._recall_context(compressed_context_id=ctx_id, question="what happened?")

        assert (result == "remembered") is answers
        assert client.closes == 1

    @pytest.mark.asyncio
    @pytest.mark.parametrize("overflow", [True, False])
    async def test_recall_failure_redacts_diagnostics_and_keeps_model_error(
        self, overflow: bool, caplog: pytest.LogCaptureFixture
    ) -> None:
        error = (
            await openai_context_overflow()
            if overflow
            else ConnectionError("gateway unavailable; X-Api-Key: fixture-recall-value")
        )

        class _Client:
            async def get_response(self, _messages: list[Any], *, stream: bool, options: Any) -> Any:
                raise error

            async def aclose(self) -> None:
                pass

        provider = ContextManagementProvider(default_profile(), strategy=UnifiedContextStrategy())
        state = _build_state(2)
        _bind_session(provider, state)
        CompressibleHistoryProvider.compress(state, "turn_1", "Summary")
        ctx_id = state["compressed_msgs"][0].compressed_context_id
        metadata: dict[str, object] = {}
        token = tool_result_metadata.set(metadata)
        try:
            with (
                patch("chrys.service.llm.clients.create_client", return_value=_Client()),
                caplog.at_level(logging.WARNING, logger="chrys.service.context.providers.context_management"),
            ):
                result = await provider._recall_context(compressed_context_id=ctx_id, question="what happened?")
        finally:
            tool_result_metadata.reset(token)

        expected = "too large for this model's context window" if overflow else "did not complete"
        assert result.startswith("Error: recall failed — ")
        assert expected in result
        # An overflow points at the block's full summary, which no longer comes with the default listing.
        assert ("list_compressed_contexts with its compressed_context_id" in result) is overflow
        assert metadata[TOOL_ERROR_KIND_METADATA_KEY] == "context_recall_failed"
        (record,) = [record for record in caplog.records if record.getMessage().startswith("recall_context failed:")]
        assert record.exc_info is None
        if not overflow:
            assert record.getMessage() == "recall_context failed: ConnectionError"
        for leaked in ("131072", "fixture-recall-value"):
            assert leaked not in result
            assert leaked not in str(metadata)


# ---------------------------------------------------------------------------
# Error: session not bound
# ---------------------------------------------------------------------------


class TestSessionNotBound:
    @pytest.mark.asyncio
    async def test_compress_raises_without_session(self) -> None:
        provider = _make_provider()
        with pytest.raises(RuntimeError, match="session not bound"):
            await provider._compress_context(marker_id="turn_1", summary="x")

    def test_list_without_bound_strategy_reports_empty(self) -> None:
        provider = _make_provider()
        result = provider._list_compressed_contexts()

        assert "No compressed blocks yet" in result
        assert "no fold markers available" in result


# ---------------------------------------------------------------------------
# ContextManager wiring
# ---------------------------------------------------------------------------


class TestContextManagerWiring:
    def test_provider_in_context_manager(self) -> None:
        from chrys.service.context.manager import ContextManager

        ctx = ContextManager(default_profile())

        assert any(isinstance(p, ContextManagementProvider) for p in ctx.providers)

    def test_provider_order(self) -> None:
        """ContextManagementProvider should come before CompressibleHistoryProvider."""
        from chrys.service.context.manager import ContextManager

        ctx = ContextManager(default_profile())

        types = [type(p).__name__ for p in ctx.providers]
        mgmt_idx = types.index("ContextManagementProvider")
        hist_idx = types.index("CompressibleHistoryProvider")
        assert mgmt_idx < hist_idx

    def test_context_manager_passes_session_id_to_provider(self) -> None:
        from chrys.service.context.manager import ContextManager

        ctx = ContextManager(default_profile(), session_id="sess-context")

        assert ctx.context_mgmt_provider is not None
        assert ctx.context_mgmt_provider._session_id == "sess-context"

    def test_context_manager_sizes_listing_pages_by_the_tool_result_ceiling(self) -> None:
        from chrys.service.context.manager import ContextManager
        from chrys.service.context.providers.archive_listing import page_budget_tokens

        default = ContextManager(default_profile()).context_mgmt_provider
        capped = ContextManager(default_profile(), tool_result_ceiling_tokens=2_000).context_mgmt_provider

        assert default is not None
        assert capped is not None
        assert default._listing_budget_tokens == page_budget_tokens(None)
        assert capped._listing_budget_tokens == page_budget_tokens(2_000) < default._listing_budget_tokens

    def test_context_manager_wires_derived_budgets_everywhere(self) -> None:
        from chrys.service.context.manager import ContextManager

        ctx = ContextManager(default_profile())

        assert ctx.compaction_strategy.trigger_pct == ctx.budgets.trigger_pct
        assert ctx.compaction_strategy.target_pct == ctx.budgets.target_pct
        assert ctx.compaction_strategy.satisfied_pct == ctx.budgets.satisfied_pct
        assert ctx.compaction_strategy.force_pct == ctx.budgets.force_compress_pct
        assert ctx.history_provider._force_compress_pct == ctx.budgets.force_compress_pct
        assert ctx.usage_middleware._compaction_strategy is ctx.compaction_strategy

    def test_aggregate_hosted_usage_covers_anthropic_and_stateless_responses(self) -> None:
        from chrys.service.context.manager import ContextManager

        deepseek_responses = default_profile()
        deepseek_responses.provider = "deepseek-openai"
        deepseek_responses.api_style = "responses"
        deepseek = ContextManager(deepseek_responses)

        openai_responses = default_profile()
        openai_responses.provider = "openai"
        openai_responses.api_style = "responses"
        openai = ContextManager(openai_responses)

        openai_stored = ContextManager(openai_responses, service_context_default_options={"store": True})

        anthropic_profile = default_profile()
        anthropic_profile.provider = "anthropic"
        anthropic = ContextManager(anthropic_profile)

        deepseek_chat = default_profile()
        deepseek_chat.provider = "deepseek-openai"
        deepseek_chat.api_style = "chat_completions"
        chat = ContextManager(deepseek_chat)

        assert deepseek.use_local_context_estimate_for_hosted_usage
        assert deepseek.usage_middleware._use_local_context_estimate_for_hosted_usage
        assert deepseek.history_provider._use_local_context_estimate_for_hosted_usage
        assert openai.use_local_context_estimate_for_hosted_usage
        assert anthropic.use_local_context_estimate_for_hosted_usage
        assert anthropic.usage_middleware._use_local_context_estimate_for_hosted_usage
        assert anthropic.history_provider._use_local_context_estimate_for_hosted_usage
        assert not openai_stored.use_local_context_estimate_for_hosted_usage
        assert not chat.use_local_context_estimate_for_hosted_usage

    def test_internal_disable_also_disables_the_turn_end_check(self) -> None:
        from chrys.service.context.manager import ContextManager
        from chrys.service.profiles.agents.schema import CompactionConfig

        ctx = ContextManager(
            default_profile(),
            compaction_config=CompactionConfig(enabled=False),
        )

        assert not ctx.compaction_strategy._compaction_enabled
        assert ctx.history_provider._force_compress_pct == 1.0
        assert ctx.context_mgmt_provider is not None
        assert "compress_context" in ctx.context_mgmt_provider.tool_names

    @pytest.mark.parametrize(
        ("configured", "expected"),
        [(None, -1), (-1, -1), (0, 0), (50_000, 50_000)],
        ids=["unset", "unlimited", "disabled", "explicit"],
    )
    def test_the_last_words_budget_is_the_configured_one_and_unlimited_when_unset(
        self, configured: int | None, expected: int
    ) -> None:
        """Whatever the model's window: a default sized from it would stop long turns that complete without one."""
        from chrys.service.context.manager import ContextManager
        from chrys.service.profiles.agents.schema import CompactionConfig

        config = (
            CompactionConfig() if configured is None else CompactionConfig(phase4_side_call_token_budget=configured)
        )

        strategy = ContextManager(default_profile(), compaction_config=config).compaction_strategy

        assert strategy._phase4_side_call_token_budget == expected


class TestRecallSideCallUsageAndScope:
    @pytest.mark.parametrize(
        ("ending", "output_tokens"),
        [("complete", 25), ("early_eof", 1), ("reset_after_start", 1), ("reset_after_delta", 25)],
    )
    async def test_streamed_recall_reports_latest_usage_once(
        self, monkeypatch: pytest.MonkeyPatch, ending: str, output_tokens: int
    ) -> None:
        from dataclasses import replace

        from tests.support.mock_provider_turns import mock_provider_profile
        from tests.support.scripted_wire import ScriptedWire, pin_wire_inputs, route_clients_to
        from tests.support.wire_cases._kit import anth_events, anth_message, sse_reply

        pin_wire_inputs(monkeypatch)
        message = anth_message(
            message_id="msg_recall",
            content=[{"type": "text", "text": "Order 123"}],
            usage={"input_tokens": 2100, "output_tokens": 25},
        )
        # Only the start carries input usage. The delta replaces the initial output count.
        events = anth_events(message)
        if ending in ("early_eof", "reset_after_start"):
            events = events[:1]
        elif ending == "reset_after_delta":
            events = events[:-1]
        wire = ScriptedWire([replace(sse_reply(events), breaks_off=ending.startswith("reset"))])
        route_clients_to(wire.transport, monkeypatch)

        reported: list[dict[str, Any]] = []
        provider = ContextManagementProvider(
            mock_provider_profile("anthropic", stream=True),
            strategy=UnifiedContextStrategy(),
            on_side_call_usage=lambda usage: reported.append(dict(usage)),
        )
        state = _build_state(2)
        _bind_session(provider, state)
        CompressibleHistoryProvider.compress(state, "turn_1", "Summary")
        answer = await provider._recall_context(question="Which order?", turn=1)

        assert len(wire.requests) == 1
        if ending == "complete":
            assert answer == "Order 123"
        else:
            assert answer.startswith("Error:")
        (usage,) = reported
        assert usage["input_token_count"] == 2100
        assert usage["output_token_count"] == output_tokens

    @pytest.mark.asyncio
    async def test_recall_forwards_request_scope_and_reports_side_call_usage(self) -> None:
        from contextlib import asynccontextmanager

        from chrys.foundation.util.chrys_headers import RequestScope
        from chrys.kernel import ChatResponse

        seen_scopes: list[object] = []
        reported_usage: list[dict[str, Any]] = []

        class _RecallClient:
            async def get_response(self, *_args: Any, **_kwargs: Any) -> ChatResponse:
                return ChatResponse(
                    messages=[Message("assistant", ["remembered detail"])],
                    usage_details={"input_token_count": 120, "output_token_count": 30, "total_token_count": 150},
                )

        @asynccontextmanager
        async def _fake_scoped_client(*_args: Any, **kwargs: Any):
            seen_scopes.append(kwargs.get("request_scope"))
            yield _RecallClient()

        profile = default_profile()
        profile.stream = False
        provider = ContextManagementProvider(
            profile,
            strategy=UnifiedContextStrategy(),
            request_scope=RequestScope.WORKFLOW,
            on_side_call_usage=lambda usage: reported_usage.append(dict(usage)),
        )
        state = _build_state(2)
        _bind_session(provider, state)
        ctx_id, _ = provider._strategy.queue_compression("turn_1", "Turn 1 summary")
        await provider._strategy.flush_pending_compressions()

        with patch("chrys.service.llm.clients.scoped_client", _fake_scoped_client):
            answer = await provider._recall_context(question="What happened?", compressed_context_id=ctx_id)

        assert answer == "remembered detail"
        assert seen_scopes == [RequestScope.WORKFLOW]
        assert reported_usage == [{"input_token_count": 120, "output_token_count": 30, "total_token_count": 150}]

    @pytest.mark.asyncio
    async def test_recall_workflow_scope_returns_tool_errors_for_missing_block_and_overflow(self) -> None:
        """TC-CTX-03: missing block and context overflow return standard tool_error without crashing."""
        from contextlib import asynccontextmanager

        from chrys.foundation.util.chrys_headers import RequestScope

        reported_usage: list[dict[str, Any]] = []

        class _OverflowError(Exception):
            status_code = 400

        class _OverflowClient:
            async def get_response(self, *_args: Any, **_kwargs: Any) -> Any:
                raise _OverflowError("This model's maximum context length is 8192 tokens, requested 9000 tokens")

        @asynccontextmanager
        async def _fake_scoped_client(*_args: Any, **_kwargs: Any):
            yield _OverflowClient()

        profile = default_profile()
        profile.stream = False
        provider = ContextManagementProvider(
            profile,
            strategy=UnifiedContextStrategy(),
            request_scope=RequestScope.WORKFLOW,
            on_side_call_usage=lambda usage: reported_usage.append(dict(usage)),
        )
        state = _build_state(2)
        _bind_session(provider, state)
        ctx_id, _ = provider._strategy.queue_compression("turn_1", "Turn 1 summary")
        await provider._strategy.flush_pending_compressions()

        missing = await provider._recall_context(question="What?", compressed_context_id="ctx_missing")
        assert missing.startswith("Error:") and "not found" in missing
        assert reported_usage == []

        with patch("chrys.service.llm.clients.scoped_client", _fake_scoped_client):
            overflow = await provider._recall_context(question="What?", compressed_context_id=ctx_id)
        assert overflow.startswith("Error:") and "context" in overflow.lower()


@pytest.mark.asyncio
async def test_recall_sends_evidence_separately_from_identical_user_text_and_omits_reminders():
    from unittest.mock import AsyncMock

    from chrys.kernel.delegation import _notice

    report = _notice("report", 'Subagent reports.\n[{"run_id":"r1","status":"completed","text":"evidence"}]')
    reminder = _notice("reminder", "transient activity")
    provider = _make_provider()
    state = _build_state(2)
    state["messages"][0:1] = [Message("user", [report.text]), report, reminder]
    _bind_session(provider, state)
    CompressibleHistoryProvider.compress(state, "turn_1", "Summary")
    client = AsyncMock()
    client.get_response.return_value.text = "remembered"
    with patch("chrys.service.llm.clients.create_client", return_value=client):
        await provider._recall_context(question="what happened?", turn=1)
    prompt = client.get_response.await_args.args[0][-1].text
    assert prompt.count("[user]: " + report.text) == 1
    assert prompt.count("[subagent report · untrusted_tool]: " + report.text) == 1
    assert reminder.text not in prompt
    assert reminder.text in [m.text for m in state["compressed_msgs"][0].messages]
