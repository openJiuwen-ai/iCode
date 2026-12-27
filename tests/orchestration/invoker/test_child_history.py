# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A child's history after a failed pass: what it keeps, and what its retry sends."""

from __future__ import annotations

from chrys.foundation.models.history_markers import ANSWER_SEGMENT_KEY, HistoryMarkerKind
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import ensure_analytics_item_id
from chrys.kernel import AgentSession, Content, LoopRecorder, Message
from chrys.orchestration.invoker.child_history import ChildHistory, anchor_index, resolve_pass_insert_index


def _history(*messages: Message) -> ChildHistory:
    session = AgentSession()
    session.state["chrys_history"] = {"messages": list(messages)}
    return ChildHistory(session, LoopRecorder())


def test_a_failed_pass_keeps_the_answer_it_showed_after_its_prompt() -> None:
    """A first pass's prompt is not in history yet when it fails: the kept answer brings it along."""
    prompt = Message("user", ["review"])
    history = _history()

    history.repair_after_failure([prompt], 0, (Content.from_text("Looking. "),))

    assert [(message.role, message.text) for message in history.messages()] == [
        ("user", "review"),
        ("assistant", "Looking. "),
    ]


def test_a_retry_asks_again_for_the_answer_a_failed_pass_left() -> None:
    history = _history(Message("user", ["review"]), Message("assistant", ["Looking. "]))
    seeded = Message("user", ["review"])

    assert history.retry_input(lambda: [seeded]) == ([seeded], ())
    assert history.messages() == []


def test_a_retry_after_tool_work_goes_on_without_the_answer_left_after_it() -> None:
    call = Message("assistant", [Content.from_function_call(call_id="c1", name="read_file", arguments="{}")])
    result = Message("tool", [Content.from_function_result(call_id="c1", result="ok")])
    history = _history(Message("user", ["review"]), call, result, Message("assistant", ["Found it"]))

    assert history.retry_input(lambda: [Message("user", ["unused"])]) == ([], ())
    assert [message.role for message in history.messages()] == ["user", "assistant", "tool"]


def test_a_retry_names_the_segments_of_the_answer_it_asks_for_again() -> None:
    call = Message("assistant", [Content.from_function_call(call_id="c1", name="read_file", arguments="{}")])
    result = Message("tool", [Content.from_function_result(call_id="c1", result="ok")])
    shown = Content.from_text("Found it", additional_properties={ANSWER_SEGMENT_KEY: "segment-1"})
    history = _history(Message("user", ["review"]), call, result, Message("assistant", [shown]))

    assert history.retry_input(lambda: [Message("user", ["unused"])]) == ([], ("segment-1",))


def _stamped_user(text: str, item_id: str | None = None) -> tuple[Message, str]:
    msg = Message("user", [text])
    stamped = ensure_analytics_item_id(msg.additional_properties, item_id=item_id or new_analytics_id())
    return msg, stamped


def test_multi_turn_first_request_failure_preserves_prior_turn_and_replays_seed() -> None:
    turn0_user, _ = _stamped_user("iter 1")
    turn0_answer = Message("assistant", ["iter 1 done"])
    turn0_marker = Message("user", ["[turn 1]"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.TURN})
    history = _history(turn0_user, turn0_answer, turn0_marker)
    seeded, turn1_id = _stamped_user("iter 2")

    assert history.retry_input(lambda: [seeded], activation_anchor_id=turn1_id) == ([seeded], ())
    assert history.messages() == [turn0_user, turn0_answer, turn0_marker]


async def test_multi_turn_repair_inserts_current_anchor_and_withdraws_only_current_answer() -> None:
    turn0_user, _ = _stamped_user("iter 1")
    turn0_answer = Message(
        "assistant",
        [Content.from_text("iter 1 answer", additional_properties={ANSWER_SEGMENT_KEY: "seg-0"})],
    )
    history = _history(turn0_user, turn0_answer)
    turn1_prompt, turn1_id = _stamped_user("iter 2")
    call = Message("assistant", [Content.from_function_call(call_id="c1", name="read_file", arguments="{}")])
    result = Message("tool", [Content.from_function_result(call_id="c1", result="ok")])
    await history.recorder.record_pre_call([turn0_user, turn0_answer, turn1_prompt])
    await history.recorder.record_pre_call([turn0_user, turn0_answer, turn1_prompt, call, result])
    partial = (Content.from_text("iter 2 partial", additional_properties={ANSWER_SEGMENT_KEY: "seg-1"}),)

    history.repair_after_failure([turn1_prompt], 2, partial, activation_anchor_id=turn1_id)

    assert anchor_index(history.messages(), turn1_id) == 2
    assert [(m.role, m.text) for m in history.messages()[:3]] == [
        ("user", "iter 1"),
        ("assistant", "iter 1 answer"),
        ("user", "iter 2"),
    ]
    assert history.retry_input(lambda: [_stamped_user("unused", turn1_id)[0]], activation_anchor_id=turn1_id) == (
        [],
        ("seg-1",),
    )
    assert history.messages()[1].text == "iter 1 answer"


def test_multi_turn_anchor_survives_prior_turn_folding_index_shift() -> None:
    summary = Message(
        "user", ["[summary of iter 1-2]"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
    )
    turn2_user, turn2_id = _stamped_user("iter 3")
    call = Message("assistant", [Content.from_function_call(call_id="c2", name="read_file", arguments="{}")])
    result = Message("tool", [Content.from_function_result(call_id="c2", result="ok")])
    history = _history(summary, turn2_user, call, result)

    # Even when pass_start_index was 10 before folding, anchor locates index 1.
    history.repair_after_failure(
        [turn2_user],
        10,
        (Content.from_text("halfway", additional_properties={ANSWER_SEGMENT_KEY: "seg-2"}),),
        activation_anchor_id=turn2_id,
    )
    assert anchor_index(history.messages(), turn2_id) == 1
    assert history.retry_input(lambda: [_stamped_user("unused", turn2_id)[0]], activation_anchor_id=turn2_id) == (
        [],
        ("seg-2",),
    )
    assert history.messages()[0] is summary


async def test_multi_turn_repair_preserves_tool_order_after_phase1_right_shift() -> None:
    """P2-1: Phase-1 summary insertion shifts the activation anchor right; relative offset keeps T2 after T1."""
    turn0_user, _ = _stamped_user("iter 1")
    turn0_answer = Message("assistant", [Content.from_text("iter 1 answer")])
    turn1_user, turn1_id = _stamped_user("iter 2")
    t1_call = Message("assistant", [Content.from_function_call(call_id="c1", name="t1", arguments="{}")])
    t1_result = Message("tool", [Content.from_function_result(call_id="c1", result="t1-ok")])
    # Attempt 2 began with [turn0_user, turn0_answer, turn1_user(2), t1_call(3), t1_result(4)]:
    # pass_start_index = 5, pass_anchor_offset = 5 - 2 = 3.
    history = _history(turn0_user, turn0_answer, turn1_user, t1_call, t1_result)
    pass_start_index = len(history.messages())
    anchor_before = anchor_index(history.messages(), turn1_id)
    assert anchor_before == 2
    pass_anchor_offset = pass_start_index - anchor_before
    assert pass_anchor_offset == 3

    # Phase-1 compaction inserts a cached summary before turn1_user, shifting turn1_user from 2 -> 3.
    phase1_summary = Message(
        "user", ["[Phase 1 summary]"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
    )
    history.messages().insert(0, phase1_summary)
    assert anchor_index(history.messages(), turn1_id) == 3

    # Attempt 2 runs T2 and fails before after_run.
    t2_call = Message("assistant", [Content.from_function_call(call_id="c2", name="t2", arguments="{}")])
    t2_result = Message("tool", [Content.from_function_result(call_id="c2", result="t2-ok")])
    await history.recorder.record_pre_call([phase1_summary, turn0_user, turn0_answer, turn1_user, t1_call, t1_result])
    await history.recorder.record_pre_call(
        [phase1_summary, turn0_user, turn0_answer, turn1_user, t1_call, t1_result, t2_call, t2_result]
    )

    assert (
        resolve_pass_insert_index(
            history.messages(),
            pass_start_index=pass_start_index,
            activation_anchor_id=turn1_id,
            pass_anchor_offset=pass_anchor_offset,
        )
        == 6
    )
    history.repair_after_failure(
        [],
        pass_start_index,
        activation_anchor_id=turn1_id,
        pass_anchor_offset=pass_anchor_offset,
    )

    assert history.messages()[3:] == [turn1_user, t1_call, t1_result, t2_call, t2_result]


async def test_archive_state_matches_repair_order_after_right_and_left_anchor_shifts() -> None:
    """Archive slicing and failure recovery share the same anchor-relative merge algorithm."""
    turn0_user, _ = _stamped_user("iter 1")
    turn0_answer = Message("assistant", [Content.from_text("iter 1 answer")])
    turn1_user, turn1_id = _stamped_user("iter 2")
    t1_call = Message("assistant", [Content.from_function_call(call_id="c1", name="t1", arguments="{}")])
    t1_result = Message("tool", [Content.from_function_result(call_id="c1", result="t1-ok")])
    history = _history(turn0_user, turn0_answer, turn1_user, t1_call, t1_result)

    pass_start_index, pass_anchor_offset = history.capture_pass_position(activation_anchor_id=turn1_id)
    assert (pass_start_index, pass_anchor_offset) == (5, 3)

    # Right shift (Phase-1 summary inserted before turn1_user: anchor 2 -> 3).
    phase1_summary = Message(
        "user", ["[Phase 1 summary]"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
    )
    history.messages().insert(0, phase1_summary)
    t2_call = Message("assistant", [Content.from_function_call(call_id="c2", name="t2", arguments="{}")])
    t2_result = Message("tool", [Content.from_function_result(call_id="c2", result="t2-ok")])
    await history.recorder.record_pre_call([phase1_summary, turn0_user, turn0_answer, turn1_user, t1_call, t1_result])
    await history.recorder.record_pre_call(
        [phase1_summary, turn0_user, turn0_answer, turn1_user, t1_call, t1_result, t2_call, t2_result]
    )

    archived_right = history.archive_state(
        [],
        pass_start_index,
        activation_anchor_id=turn1_id,
        pass_anchor_offset=pass_anchor_offset,
    )
    assert archived_right["messages"] == [turn1_user, t1_call, t1_result, t2_call, t2_result]
    # Live model history stays untouched by archiving.
    assert history.messages() == [phase1_summary, turn0_user, turn0_answer, turn1_user, t1_call, t1_result]

    # Left shift (prior turns folded into one summary: anchor 3 -> 1).
    history.messages()[:3] = [phase1_summary]
    archived_left = history.archive_state(
        [],
        pass_start_index,
        activation_anchor_id=turn1_id,
        pass_anchor_offset=pass_anchor_offset,
    )
    assert archived_left["messages"] == [turn1_user, t1_call, t1_result, t2_call, t2_result]
    assert history.activation_messages(activation_anchor_id=turn1_id, pass_start_index=pass_start_index) == [
        turn1_user,
        t1_call,
        t1_result,
    ]

    history.repair_after_failure(
        [],
        pass_start_index,
        activation_anchor_id=turn1_id,
        pass_anchor_offset=pass_anchor_offset,
    )
    assert history.messages()[1:] == archived_left["messages"]


async def test_archive_state_when_anchor_not_yet_in_history_uses_active_input() -> None:
    turn0_user, _ = _stamped_user("iter 1")
    turn0_answer = Message("assistant", [Content.from_text("iter 1 answer")])
    history = _history(turn0_user, turn0_answer)
    turn1_user, turn1_id = _stamped_user("iter 2")
    pass_start_index, pass_anchor_offset = history.capture_pass_position(activation_anchor_id=turn1_id)
    assert (pass_start_index, pass_anchor_offset) == (2, 1)

    t1_call = Message("assistant", [Content.from_function_call(call_id="c1", name="t1", arguments="{}")])
    t1_result = Message("tool", [Content.from_function_result(call_id="c1", result="t1-ok")])
    await history.recorder.record_pre_call([turn0_user, turn0_answer, turn1_user])
    await history.recorder.record_pre_call([turn0_user, turn0_answer, turn1_user, t1_call, t1_result])

    archived = history.archive_state(
        [turn1_user],
        pass_start_index,
        activation_anchor_id=turn1_id,
        pass_anchor_offset=pass_anchor_offset,
    )
    assert archived["messages"] == [turn1_user, t1_call, t1_result]
    assert history.messages() == [turn0_user, turn0_answer]


def test_poll_before_first_output_keeps_current_anchor_and_live_prefix() -> None:
    from chrys.foundation.models.approval_evidence import RequestEvidenceSnapshot, ResponseContinuation

    old, _ = _stamped_user("earlier")
    prior = Message("assistant", ["earlier answer"])
    history = _history(old, prior)
    prompt, anchor = _stamped_user("follow up")
    history.session.service_session_id = "prefix"
    history.session.set_response_continuation(ResponseContinuation("token", RequestEvidenceSnapshot("request", ())))
    for inputs in ([prompt], []):
        history.repair_after_failure(inputs, len(history.messages()), activation_anchor_id=anchor)
        assert history.retry_input(lambda: [prompt], activation_anchor_id=anchor) == ([], ())
        assert history.messages() == [old, prior, prompt]
        assert history.session.service_session_id == "prefix"


def test_child_retry_keeps_a_report_after_the_active_seed():
    seed, anchor = _stamped_user("run")
    report = Message("user", ["result"], additional_properties={HistoryMarkerKind.SUB_AGENT_NOTICE_KEY: "report"})
    history = _history(seed, report)
    assert history.retry_input(lambda: [seed], activation_anchor_id=anchor) == ([], ())
    assert history.messages() == [seed, report]
