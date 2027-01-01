# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Fresh prompts preserve completed boundaries and retire only no-work turns."""

from __future__ import annotations

import pytest

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.kernel import Content, Message
from chrys.service import extension_state
from chrys.service.extension_events import ExtensionEvents
from chrys.service.session.history import SessionHistoryManager


def _history(contents: list[Message]) -> SessionHistoryManager:
    manager = SessionHistoryManager()
    manager.bind({"messages": [Message("user", ["before"]), Message("assistant", ["done"])], "turn_counter": 0})
    manager.insert_turn_marker()
    manager.messages.extend(contents)
    manager.insert_interrupted_marker()
    manager.insert_turn_marker()
    return manager


def _guidance(item_id: str = "guidance") -> Message:
    note = Message("user", ["try differently"], additional_properties={ANALYTICS_ITEM_ID_KEY: item_id})
    note.additional_properties[HistoryMarkerKind.INJECTED_KEY] = True
    return note


def _opener(text: str, item_id: str = "opener") -> Message:
    return Message("user", [text], additional_properties={ANALYTICS_ITEM_ID_KEY: item_id})


def test_retry_carries_pending_input_withdrawals_across_marker_cleanup() -> None:
    manager = _history([_opener("original"), Message("assistant", ["partial"]), _guidance()])
    events = ExtensionEvents({})
    events.history.accept("opener")
    events.history.accept("guidance")
    extension_state.checkpoint(manager.state, {}, events)

    manager.prepare_fresh_turn()
    manager.remove_trailing_markers()

    record = extension_state.restore(manager.state)
    assert record["inputs"] == ["opener"]
    assert record["withdrawn_inputs"] == ["guidance"]
    assert record["version"] == events.version


@pytest.mark.parametrize("opener_encoded", [False, True])
@pytest.mark.parametrize("delta_encoded", [False, True])
async def test_fresh_turn_only_keeps_notices_recorded_on_the_retained_opener(opener_encoded, delta_encoded) -> None:
    from chrys.service.agent_middleware.reminders.hook_notices import observe_hook_notices, recorded_hook_notices
    from tests.support.reminder_calls import enrich_call
    from tests.support.reminder_stack import reminder_pair

    middleware, _ = reminder_pair(runtime=None)
    middleware.prepare_turn()
    middleware.queue_hook_reminders(["first"])
    opener, injected = _opener("go"), _guidance()
    observe_hook_notices(await enrich_call(middleware, [opener], requests=int(opener_encoded)))
    middleware.queue_drained_injection_reminders(["second"])
    # A service continuation renders the current turn's notices on the delta alone.
    delta = await enrich_call(
        middleware, [injected], options={"previous_response_id": "resp_1"}, requests=int(delta_encoded)
    )
    observe_hook_notices(delta)
    [first] = recorded_hook_notices([opener], include_pending=True)
    shared, removed = recorded_hook_notices([injected], include_pending=True)
    assert first == shared != removed
    manager = _history([opener, Message("assistant", ["partial"]), injected])
    extension_state.checkpoint(manager.state, {}, ExtensionEvents({}))

    edit = manager.prepare_fresh_turn()
    expected = (removed,) if opener_encoded else (removed, first)
    assert edit.removed_notices == expected
    assert HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY not in opener.additional_properties
    saved = extension_state.restore(manager.state)
    assert saved and extension_state.restore_for_activation(manager.state) is saved
    assert extension_state.EventHistory.load(saved).drain_notices() == expected


@pytest.mark.parametrize("folded", [False, True])
def test_retry_keeps_pending_hook_until_a_fresh_turn_abandons_it(folded) -> None:
    from chrys.service.context.providers.history import CompressedBlock

    notice = new_analytics_id()
    carrier = _opener("old")
    pending = HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY
    carrier.additional_properties[pending] = [notice]
    manager = _history([_opener("go") if folded else carrier, Message("assistant", ["partial"])])
    if folded:
        manager.state["compressed_msgs"] = [CompressedBlock("old", messages=[carrier])]
    extension_state.checkpoint(manager.state, {}, ExtensionEvents({}))
    manager.remove_trailing_markers()
    assert carrier.additional_properties[pending] == [notice]
    assert extension_state.restore(manager.state)["removed_notices"] == []

    # No tail left to trim. The old reminder queue still ends with this turn.
    assert manager.prepare_fresh_turn().removed_notices == (notice,)
    assert pending not in carrier.additional_properties
    assert not manager.prepare_fresh_turn().removed_notices
    assert extension_state.restore_for_activation(manager.state)["removed_notices"] == [notice]


@pytest.mark.parametrize("folded", [False, True])
@pytest.mark.parametrize("trim_first", [False, True])
def test_restored_notices_keep_recorded_carriers_and_withdraw_abandoned_ids_once(folded, trim_first) -> None:
    from chrys.kernel import EXCLUDED_KEY
    from chrys.service.context.providers.history import CompressedBlock

    shared, abandoned = new_analytics_id(), new_analytics_id()
    pending = HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY
    carrier = _opener("previous")
    carrier.additional_properties[HistoryMarkerKind.SYSTEM_REMINDERS_KEY] = [
        {"kind": "event", "text": "replayable", "notice_id": shared}
    ]
    carrier.additional_properties[EXCLUDED_KEY] = True
    guidance = _guidance()
    guidance.additional_properties[pending] = [shared, abandoned, abandoned]
    manager = _history([_opener("start"), Message("assistant", ["partial"]), guidance])
    if folded:
        manager.state["compressed_msgs"] = [CompressedBlock("earlier", messages=[carrier])]
    else:
        manager.messages.insert(0, carrier)
    events = ExtensionEvents({})
    extension_state.checkpoint(manager.state, {}, events)

    if trim_first:
        assert manager.prepare_fresh_turn().removed_notices == (abandoned,)
    record = extension_state.restore_for_activation(manager.state)
    assert record["version"] == events.version
    assert extension_state.restore(manager.state) == record
    # An activation cancelled before the callback can reopen the same checkpoint.
    restored = extension_state.EventHistory.load(extension_state.restore_for_activation(manager.state))
    assert restored.drain_notices() == (abandoned,)
    assert not restored.drain_notices()
    if not trim_first:
        assert pending not in guidance.additional_properties
        assert not manager.prepare_fresh_turn().removed_notices


def test_restored_notices_cannot_revive_a_stale_checkpoint() -> None:
    opener = _opener("original")
    manager = _history([opener])
    extension_state.checkpoint(manager.state, {}, ExtensionEvents({}))
    opener.additional_properties[HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY] = [new_analytics_id()]
    assert not extension_state.restore_for_activation(manager.state)
    assert not extension_state.restore(manager.state)


async def test_retry_promotes_only_the_hooks_that_reach_encoding() -> None:
    from chrys.foundation.models.history_markers import copy_reminder_record
    from chrys.service.agent_middleware.reminders.hook_notices import observe_hook_notices, recorded_hook_notices
    from tests.support.reminder_calls import enrich_call, expected_hook_record
    from tests.support.reminder_stack import reminder_pair

    middleware, _ = reminder_pair(runtime=None)
    middleware.prepare_turn()
    middleware.queue_hook_reminders(["new hook"])
    opener = _opener("go")
    earlier = new_analytics_id()
    key = HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY
    opener.additional_properties[key] = [earlier, "invalid", {}]
    prepared = await enrich_call(middleware, [opener], requests=0)
    observe_hook_notices(prepared)
    observe_hook_notices(prepared)
    assert not recorded_hook_notices([opener])
    old, new = recorded_hook_notices([opener], include_pending=True)
    assert old == earlier
    retry = _opener("go")
    copy_reminder_record(opener.additional_properties, retry.additional_properties)
    await enrich_call(middleware, [retry])
    assert expected_hook_record(retry, "new hook")["notice_id"] == new
    assert retry.additional_properties[key] == [earlier]
    assert opener.additional_properties[key] == [earlier, new]
    assert _history([retry]).prepare_fresh_turn().removed_notices == (new, earlier)


def test_live_and_saved_history_apply_the_same_withdrawals_once() -> None:
    guidance = _guidance()
    notice = new_analytics_id()
    guidance.additional_properties[HistoryMarkerKind.SYSTEM_REMINDERS_KEY] = [
        {"kind": "event", "text": "hook", "notice_id": notice},
        {"kind": "event", "text": "legacy"},
        {"kind": "event", "text": "host", "source": "host"},
    ]
    manager = _history([_opener("original"), Message("assistant", ["partial"]), guidance, _guidance("pending")])
    events = ExtensionEvents({})
    live = events.history
    live.retain("pending")
    live.accept("guidance")
    live.retain("guidance")
    live.record_answer("a", "reply")
    live.record_answer("b", "reply")
    live.record_answer("c", "other")
    extension_state.checkpoint(manager.state, {}, events)

    live.withdraw(("b",), inputs=("guidance", "pending"), notices=(notice,))
    live.withdraw(("a",))
    manager.prepare_fresh_turn()
    edit = extension_state.HistoryEdit(manager.state)
    edit.withdrawn_segments = ("b",)
    edit.commit(manager.state)
    saved = extension_state.EventHistory.load(extension_state.restore(manager.state))

    assert saved.snapshot() == live.snapshot()
    assert saved.snapshot()["answers"] == {"c": "other"}
    assert not saved.take_pending()
    assert saved.drain_withdrawals() == live.drain_withdrawals() == ("guidance", "reply")
    assert not saved.drain_withdrawals()
    assert saved.drain_notices() == live.drain_notices() == (notice,)
    assert not saved.drain_notices()


@pytest.mark.parametrize(
    ("operation", "location"),
    [
        ("trim", "none"),
        ("trim", "tail"),
        ("trim", "opener"),
        ("trim", "folded"),
        ("trim", "earlier"),
        ("no_trim", "none"),
        ("no_trim", "opener"),
        ("no_trim", "folded"),
        ("no_trim", "earlier"),
        ("activate", "none"),
        ("activate", "opener"),
        ("activate", "folded"),
        ("activate", "earlier"),
    ],
)
def test_history_cleanup_serializes_each_unchanged_message_once(operation, location, monkeypatch) -> None:
    from chrys.service.context.providers.history import CompressedBlock
    from chrys.service.state import serializers

    opener, guidance = _opener("go"), _guidance()
    manager = _history([opener, Message("assistant", ["partial"]), guidance])
    if operation == "no_trim":
        manager.prepare_fresh_turn()
    # An older pending observation can split the unchanged history in two.
    unchanged = [Message("assistant", [str(i)]) for i in range(10)]
    earlier = _opener("earlier", "old")
    manager.messages[1:1] = [*unchanged[:5], earlier, *unchanged[5:]]
    folded = _opener("folded")
    manager.state["compressed_msgs"] = [CompressedBlock("old", messages=[folded])]
    notice = new_analytics_id()
    carriers = {"tail": guidance, "opener": opener, "folded": folded, "earlier": earlier}
    if location != "none":
        carriers[location].additional_properties[HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY] = [notice]
    extension_state.checkpoint(manager.state, {}, ExtensionEvents({}))
    original = serializers.serialized_message_payload
    visits = []

    def count(message):
        if message in unchanged:
            visits.append(message)
        return original(message)

    with monkeypatch.context() as patch:
        patch.setattr(serializers, "serialized_message_payload", count)
        if operation == "activate":
            saved = extension_state.restore_for_activation(manager.state)
            removed = tuple(saved["removed_notices"])
        else:
            removed = manager.prepare_fresh_turn().removed_notices
    no_edit = operation == "no_trim" and location == "none"
    assert visits == ([] if no_edit else unchanged)
    assert removed == (() if location == "none" else (notice,))
    assert extension_state.restore(manager.state)["removed_notices"] == list(removed)


def test_fresh_turn_withdraws_tail_then_surviving_pending_notices_newest_first() -> None:
    from chrys.service.context.providers.history import CompressedBlock

    opener, guidance, folded = _opener("go"), _guidance(), _opener("folded", "old")
    manager = _history([opener, Message("assistant", ["partial"]), guidance])
    manager.state["compressed_msgs"] = [CompressedBlock("old", messages=[folded])]
    pending = HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY
    earlier = manager.messages[0]
    tail_id, opener_id, earlier_id, folded_id = (new_analytics_id() for _ in range(4))
    guidance.additional_properties[pending] = [earlier_id, tail_id]
    opener.additional_properties[pending] = [opener_id]
    earlier.additional_properties[pending] = [earlier_id]
    folded.additional_properties[pending] = [folded_id, opener_id]
    extension_state.checkpoint(manager.state, {}, ExtensionEvents({}))

    removed = manager.prepare_fresh_turn().removed_notices
    assert removed == (tail_id, opener_id, earlier_id, folded_id)
    assert all(pending not in message.additional_properties for message in (opener, earlier, folded))
    assert extension_state.restore(manager.state)["removed_notices"] == list(removed)


def test_fresh_turn_clears_pending_even_when_a_record_protects_every_notice() -> None:
    notice = new_analytics_id()
    opener = _opener("go")
    pending = HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY
    opener.additional_properties[pending] = [notice]
    manager = _history([opener, Message("assistant", ["partial"]), _guidance()])
    manager.messages[0].additional_properties[HistoryMarkerKind.SYSTEM_REMINDERS_KEY] = [
        {"kind": "event", "text": "delivered", "notice_id": notice}
    ]
    extension_state.checkpoint(manager.state, {}, ExtensionEvents({}))
    original = manager.state[extension_state.STATE_KEY]

    assert not manager.prepare_fresh_turn().removed_notices
    assert pending not in opener.additional_properties
    saved = extension_state.restore(manager.state)
    assert saved["removed_notices"] == []
    assert original["history"] != saved["history"]


@pytest.mark.parametrize("stale", [False, True])
def test_fresh_turn_with_no_valid_checkpoint_still_withdraws_in_order(stale) -> None:
    shared, tail_only = new_analytics_id(), new_analytics_id()
    opener, guidance = _opener("go"), _guidance()
    pending = HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY
    opener.additional_properties[pending] = [shared]
    guidance.additional_properties[pending] = [shared, tail_only]
    manager = _history([opener, Message("assistant", ["partial"]), guidance])
    if stale:
        extension_state.checkpoint(manager.state, {}, ExtensionEvents({}))
        # The mismatch is about to disappear with the unanswered input.
        guidance.additional_properties["changed"] = True

    assert manager.prepare_fresh_turn().removed_notices == (tail_only, shared)
    assert pending not in opener.additional_properties
    assert extension_state.STATE_KEY not in manager.state
    assert not manager.prepare_fresh_turn().removed_notices


def test_tail_edit_hashes_the_live_prefix_once_and_rejects_in_place_changes(monkeypatch) -> None:
    from chrys.service.state import serializers

    manager = _history([_opener("drop")])
    events = ExtensionEvents({})
    extension_state.checkpoint(manager.state, {}, events)
    prefix = manager.messages[0]
    original = serializers.serialized_message_payload
    visits = []

    def count(message):
        if message is prefix:
            visits.append(message)
        return original(message)

    monkeypatch.setattr(serializers, "serialized_message_payload", count)
    manager.remove_trailing_markers()
    assert len(visits) == 1
    assert extension_state.restore(manager.state)["version"] == events.version

    manager.insert_interrupted_marker()
    extension_state.checkpoint(manager.state, {}, events)
    prefix.additional_properties["changed"] = True
    manager.remove_trailing_markers()
    assert extension_state.STATE_KEY not in manager.state


def test_activation_rebase_only_advances_the_edit_owning_the_verified_checkpoint() -> None:
    from copy import deepcopy

    notice = new_analytics_id()
    opener = _opener("original")
    opener.additional_properties[HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY] = [notice]
    state = {"messages": [opener]}
    extension_state.checkpoint(state, {}, ExtensionEvents({}))
    original = state[extension_state.STATE_KEY]
    saved = {"messages": deepcopy(state["messages"]), extension_state.STATE_KEY: original}
    edit = extension_state.HistoryEdit(state, opening_id="retry")
    stale = extension_state.HistoryEdit(state, opening_id="other")
    replacement = extension_state.restore_for_activation(state, edit=edit)
    assert replacement is not original
    assert extension_state.restore(saved) is original
    assert original["removed_notices"] == []
    stale.commit(state)
    assert state[extension_state.STATE_KEY] is replacement

    state["messages"].append(Message("assistant", ["activation failed"]))
    edit.commit(state)
    record = extension_state.restore(state)
    assert record["pending_inputs"] == ["retry"]
    assert record["removed_notices"] == [notice]


def test_activation_cannot_transfer_an_unrelated_checkpoint_to_an_older_edit() -> None:
    opener = _opener("original")
    opener.additional_properties[HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY] = [new_analytics_id()]
    state = {"messages": [opener]}
    extension_state.checkpoint(state, {}, ExtensionEvents({}))
    edit = extension_state.HistoryEdit(state, opening_id="late")
    extension_state.checkpoint(state, {}, ExtensionEvents({}))
    replacement = extension_state.restore_for_activation(state, edit=edit)
    edit.commit(state)
    assert extension_state.restore(state) is replacement
    assert not replacement["pending_inputs"]


def test_pending_history_edit_cannot_replace_a_newer_checkpoint() -> None:
    state = {"messages": [_opener("original")]}
    extension_state.checkpoint(state, {}, ExtensionEvents({}))
    edit = extension_state.HistoryEdit(state, opening_id="late")
    newer = ExtensionEvents({})
    extension_state.checkpoint(state, {}, newer)

    edit.commit(state)

    saved = extension_state.restore(state)
    assert saved["version"] == newer.version
    assert not saved["pending_inputs"]


def test_retry_cannot_revive_a_snapshot_that_was_already_stale() -> None:
    manager = SessionHistoryManager()
    manager.bind({"messages": [_opener("original")]})
    extension_state.checkpoint(manager.state, {}, ExtensionEvents({}))
    manager.insert_interrupted_marker()
    assert not extension_state.restore(manager.state)

    manager.remove_trailing_markers()

    assert not extension_state.restore(manager.state)


@pytest.mark.parametrize("thought", [False, True])
@pytest.mark.parametrize("guidance", [False, True])
def test_no_work_retires_the_entire_turn_including_its_guidance(thought: bool, guidance: bool) -> None:
    contents = [_opener("failed opener")]
    if thought:
        contents.append(Message("assistant", [Content.from_text_reasoning(text="private thought")]))
    if guidance:
        contents.append(_guidance())
    manager = _history(contents)
    before = list(manager.messages)
    preview = manager.fresh_turn_replay_prefix()
    assert manager.messages == before
    assert manager.state["turn_counter"] == 2

    result = manager.prepare_fresh_turn()

    assert preview == manager.messages
    assert result.retired_previous_turn is True
    assert result.removed_item_ids == (("opener", "guidance") if guidance else ("opener",))

    assert manager.state["turn_counter"] == 1
    assert [message.text for message in manager.messages[:2]] == ["before", "done"]
    assert len(manager.messages) == 3
    assert manager.messages[-1].additional_properties["_turn"] == 1


@pytest.mark.parametrize("work", [Message("assistant", ["partial answer"]), Message("tool", ["tool result"])])
def test_retained_work_keeps_its_marker_and_drops_only_unanswered_guidance(work: Message) -> None:
    manager = _history([_opener("retained opener"), work, _guidance()])
    marker = manager.messages[-1]
    preview = manager.fresh_turn_replay_prefix()
    assert manager.has_trailing_error_markers()

    result = manager.prepare_fresh_turn()

    assert preview == manager.messages[:-1]
    assert result.retired_previous_turn is False
    assert result.removed_item_ids == ("guidance",)

    assert manager.state["turn_counter"] == 2
    assert manager.messages[-1] is marker
    assert manager.messages[-2] is work
    assert [message.text for message in manager.messages if message.role == "user"] == ["before", "retained opener"]
    assert manager.trailing_status_marker() is None


def test_tracker_work_keeps_a_turn_without_model_output() -> None:
    manager = _history([Message("user", ["retained opener"]), _guidance()])
    marker = manager.messages[-1]

    assert manager.prepare_fresh_turn(other_records_present=True).retired_previous_turn is False

    assert manager.state["turn_counter"] == 2
    assert manager.messages[-1] is marker
    assert [message.text for message in manager.messages if message.role == "user"] == ["before", "retained opener"]
    assert manager.trailing_status_marker() is None


@pytest.mark.parametrize("awaiting", [False, True])
def test_restored_unfinished_turn_gets_exactly_one_terminal_boundary(awaiting: bool) -> None:
    manager = SessionHistoryManager()
    manager.bind({"messages": [Message("user", ["unfinished"]), Message("assistant", ["partial"])], "turn_counter": 0})
    if awaiting:
        manager.upsert_awaiting_sub_agents_marker(["child"])

    assert manager.close_unfinished_turn() is True
    assert manager.close_unfinished_turn() is False

    assert manager.state["turn_counter"] == 1
    assert manager.messages[-1].additional_properties[HistoryMarkerKind.KEY] == HistoryMarkerKind.TURN
    assert manager.trailing_status_marker() is not None


@pytest.mark.parametrize("other_records", [False, True])
def test_summary_survives_empty_failed_turn_cleanup(other_records: bool) -> None:
    summary = Message(
        "assistant", ["Completed context"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
    )
    manager = SessionHistoryManager()
    manager.bind({"messages": [summary, Message("user", ["empty opener"])], "turn_counter": 4})
    manager.insert_interrupted_marker()
    manager.insert_turn_marker()

    result = manager.prepare_fresh_turn(other_records_present=other_records)

    assert result.retired_previous_turn is (not other_records)
    assert manager.messages[0] is summary
    assert manager.state["turn_counter"] == (5 if other_records else 4)
    assert [message.text for message in manager.messages if message.role == "user"] == (
        ["empty opener"] if other_records else []
    )


def test_retained_turn_reports_all_unanswered_notes_and_removes_their_thinking() -> None:
    answer = Message("assistant", ["Partial answer"])
    earlier_thought = Message("assistant", [Content.from_text_reasoning(text="Earlier thought")])
    manager = _history(
        [
            Message("user", ["opener"]),
            answer,
            earlier_thought,
            _guidance("first"),
            Message("assistant", [Content.from_text_reasoning(text="First unlanded thought")]),
            _guidance("second"),
            Message("assistant", [Content.from_text_reasoning(text="Second unlanded thought")]),
        ]
    )

    result = manager.prepare_fresh_turn()

    assert result.retired_previous_turn is False
    assert result.removed_item_ids == ("first", "second")
    assert manager.messages[-2] is earlier_thought
    assert manager.messages[-1].additional_properties[HistoryMarkerKind.KEY] == HistoryMarkerKind.TURN


def test_retained_turn_names_a_legacy_nudge_but_never_an_answered_note() -> None:
    """A hidden pre-v0.26 ``continue`` nudge is named by id, so no frontend counts it against a visible note."""
    answered = _guidance("answered")
    answer = Message("assistant", ["Answer to the note"])
    nudge = Message(
        "user",
        ["continue"],
        additional_properties={ANALYTICS_ITEM_ID_KEY: "nudge", HistoryMarkerKind.CONTINUATION_KEY: True},
    )
    manager = _history([_opener("opener"), answered, answer, _guidance("unanswered"), nudge])

    result = manager.prepare_fresh_turn()

    assert result.removed_item_ids == ("unanswered", "nudge")
    assert manager.messages[-2] is answer
    assert answered in manager.messages


def test_restoring_summary_alone_does_not_create_an_unfinished_turn() -> None:
    summary = Message(
        "assistant", ["Completed context"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
    )
    manager = SessionHistoryManager()
    manager.bind({"messages": [summary], "turn_counter": 4})
    assert manager.close_unfinished_turn() is False
    assert manager.messages == [summary]
    assert manager.state["turn_counter"] == 4
