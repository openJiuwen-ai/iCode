# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read-only host facts through live hooks, replay, compaction and history edits."""

from __future__ import annotations

import sys
from dataclasses import FrozenInstanceError

import pytest

from chrys.extensions import Catalog, ContextView, HistorySummary, ModelRequest, ToolContext
from chrys.foundation.models.approval_evidence import RequestEvidenceSnapshot, ServicePrefixState, stamp_message_source
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.invocations import InvocationOrigin, current_invocation_origin
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.kernel import EXCLUDED_KEY, AgentSession, Content, Message
from chrys.kernel.context_delivery import ContextDelivery, ContextPrefix
from chrys.kernel.context_marks import input_marks
from chrys.service.agent_middleware.reminders.skills import SkillReferenceReminder, SkillsSource
from chrys.service.context.compaction.summaries import _make_summary_message
from chrys.service.extension_context import DynamicContext, _RequestSnapshot, _view
from chrys.service.session.history import SessionHistoryManager
from chrys.service.tools.packs import assemble_extensions
from tests.service.extensions._support import extension_build
from tests.support.extensions import install_file_extension
from tests.support.reminder_calls import enrich_call, expected_hook_record
from tests.support.reminder_stack import reminder_pair


def test_old_request_constructor_is_unknown_and_presence_wins(tmp_path):
    request = ModelRequest(ToolContext.for_testing(tmp_path), "request", "version", (), False, ())
    view = request.visible_context
    assert view.has_catalog("skills") is None and view.has_compacted_history is None
    assert view.hook_notices == view.summaries == ()
    known = ContextView((Catalog("skills"), HistorySummary("history_fold")))
    assert known.has_catalog("skills") and known.has_compacted_history
    assert known.has_catalog("mcp") is None
    with pytest.raises(FrozenInstanceError):
        known.items = ()


async def test_first_render_and_replay_keep_ids_and_distinguish_host_events():
    mw, words = reminder_pair(
        runtime=None,
        skill_catalog_provider=lambda: "skill secret",
        mcp_instructions_provider=lambda: "mcp secret",
    )
    mw.prepare_turn()
    mw.queue_hook_reminders(["hook secret", "hook secret", SkillReferenceReminder("plain reference")])
    words.set_last_words("private progress")
    opener = Message("user", ["hello"])
    prepared = await enrich_call(mw, [opener])
    marks = input_marks(prepared)
    first = _view(marks)
    assert _view(input_marks(prepared, marks)) == first
    assert first.complete
    assert first.has_catalog("skills") and first.has_catalog("mcp")
    assert first.has_compacted_history is False
    assert first.summaries == (HistorySummary("progress_note"),)
    (notice,) = first.hook_notices
    assert notice.notice_id == expected_hook_record(opener, "hook secret")["notice_id"]
    assert "secret" not in repr(first)
    assert _view(input_marks(await enrich_call(mw, [opener]))) == first
    mw.prepare_turn()
    mw.queue_hook_reminders(["hook secret"])
    later = _view(input_marks(await enrich_call(mw, [opener, Message("assistant", ["ok"]), Message("user", ["next"])])))
    old, new = later.hook_notices
    assert old == notice and new != notice


async def test_appending_a_message_with_new_marks_extends_the_pending_request():
    mw, _ = reminder_pair(runtime=None)
    mw.prepare_turn()
    mw.queue_hook_reminders(["first"])
    first = Message("user", ["one"])
    initial = _RequestSnapshot.capture(await enrich_call(mw, [first]), None)
    mw.prepare_turn()
    mw.queue_hook_reminders(["second"])
    expanded = await enrich_call(mw, [first, Message("user", ["two"])])
    appended = _RequestSnapshot.capture(expanded, initial)
    assert len(_view(appended.marks).hook_notices) == 2
    assert appended.extends_previous
    expanded[0].additional_properties[EXCLUDED_KEY] = True
    assert not _RequestSnapshot.capture(expanded, appended).extends_previous
    assert _view(input_marks(expanded)).hook_notices == _view(appended.marks).hook_notices[1:]


@pytest.mark.parametrize("image_only", [False, True])
async def test_new_marks_on_the_old_opener_invalidate_pending_updates_even_when_appending(image_only):
    mw, _ = reminder_pair(runtime=None)
    mw.prepare_turn()
    opener = Message("user", [Content.from_data(b"image", "image/png")] if image_only else ["one"])
    stamp_message_source(opener.additional_properties, "human_user")
    initial = _RequestSnapshot.capture(await enrich_call(mw, [opener]), None)
    assert bool(initial.messages) == (not image_only)
    assert _RequestSnapshot.capture([opener, Message("user", ["two"])], initial).extends_previous
    mw.queue_hook_reminders(["late event"])
    await enrich_call(mw, [opener])
    expanded = await enrich_call(mw, [opener, Message("assistant", ["done"]), Message("user", ["two"])])
    assert _view(input_marks(expanded[:1])).hook_notices
    assert not _RequestSnapshot.capture(expanded, initial).extends_previous


def test_appended_hidden_summary_cannot_mask_a_changed_prefix():
    opener = Message("user", ["one"])
    summary = _make_summary_message("hidden", "sum", ["a"], "g")
    extra = Message("user", ["two"], additional_properties={HistoryMarkerKind.INJECTED_KEY: True})
    original = _RequestSnapshot.capture([opener], None)
    expanded = _RequestSnapshot.capture([opener, summary, extra], original)
    assert expanded.extends_previous
    assert not _RequestSnapshot.capture([summary, opener, extra], original).extends_previous
    assert not _RequestSnapshot.capture([summary, extra], original).extends_previous

    with_summary = _RequestSnapshot.capture([opener, summary], None)
    assert _RequestSnapshot.capture([opener, summary, extra], with_summary).extends_previous
    assert not _RequestSnapshot.capture([opener, extra], with_summary).extends_previous


async def test_catalog_withdrawal_only_has_a_directory_when_its_old_body_is_visible():
    directory = "available skills"
    mw, _ = reminder_pair(runtime=None, skill_catalog_provider=lambda: directory)
    mw.prepare_turn()
    opener = Message("user", ["one"])
    await enrich_call(mw, [opener])
    directory = None
    mw.prepare_turn()
    current = await enrich_call(mw, [opener, Message("assistant", ["done"]), Message("user", ["two"])])
    assert SkillsSource.withdrawn in current[-1].text
    assert _view(input_marks(current)).has_catalog("skills")
    assert _view(input_marks(current[-1:])).has_catalog("skills") is False


async def test_saved_empty_skill_catalog_replays_verbatim_without_claiming_a_directory():
    legacy = (
        "<available_skills>\n"
        "  <none>No runtime skills are available for the current agent and workspace.</none>\n"
        "</available_skills>"
    )
    opener = Message("user", ["one"])
    opener.additional_properties[HistoryMarkerKind.SYSTEM_REMINDERS_KEY] = [
        {"kind": "catalog", "name": "skills", "text": legacy}
    ]
    mw, _ = reminder_pair(runtime=None, skill_catalog_provider=lambda: SkillsSource.withdrawn)
    mw.prepare_turn()
    current = await enrich_call(mw, [opener, Message("assistant", ["done"]), Message("user", ["two"])])
    assert legacy in current[0].text
    assert _view(input_marks(current)).has_catalog("skills") is False


async def test_unmarked_event_in_old_record_cannot_establish_absence():
    mw, _ = reminder_pair(runtime=None)
    mw.prepare_turn()
    old = Message(
        "user",
        ["hi"],
        additional_properties={HistoryMarkerKind.SYSTEM_REMINDERS_KEY: [{"kind": "event", "text": "old hook"}]},
    )
    view = _view(input_marks(await enrich_call(mw, [old])))
    assert not view.complete and not view.hook_notices
    assert view.incomplete_reason == "legacy_reminders"
    assert view.has_compacted_history is False
    assert view.has_catalog("skills") is False
    assert old.additional_properties[HistoryMarkerKind.SYSTEM_REMINDERS_KEY] == [{"kind": "event", "text": "old hook"}]


async def test_empty_skill_reference_does_not_create_a_reminder():
    mw, _ = reminder_pair(runtime=None)
    mw.prepare_turn()
    mw.queue_hook_reminders([SkillReferenceReminder("")])
    opener = Message("user", ["go"])
    await enrich_call(mw, [opener])
    assert all(r["text"] for r in opener.additional_properties.get(HistoryMarkerKind.SYSTEM_REMINDERS_KEY, ()))


_OBSERVER = """from chrys.extensions import Extension
extension = Extension()
requests = []
changes = []
@extension.before_model
async def inspect_request(request):
    requests.append(request)
@extension.on_history_change
async def changed(event):
    changes.append(event)
"""


@pytest.mark.parametrize("append_summary", [False, True])
async def test_retry_keeps_one_time_update_across_hidden_summaries(tmp_path, monkeypatch, append_summary):
    install_file_extension(
        monkeypatch,
        "retry_view",
        """from chrys.extensions import ContextUpdate, Extension
extension = Extension()
requests = []
@extension.before_model
async def update(request):
    requests.append(request)
    if len(requests) == 1:
        return ContextUpdate("status", "one-time update")
""",
    )
    parts = await assemble_extensions(extension_build(tmp_path), ["retry_view"], taken=[])
    scope = parts.new_scope([])
    origin = InvocationOrigin("turn", "session", "turn", None)
    await scope.activate(origin)
    observer = sys.modules["_chrys_extension_retry_view"]

    async def publish(event):
        pytest.fail("unconfirmed updates must not publish")

    source = DynamicContext(scope.events, origin, publish)
    plan = ContextDelivery().begin(AgentSession(), False, None).prepare({}, len)
    first = _make_summary_message("summary A", "s1", ["a"], "g1")
    second = _make_summary_message("summary B", "s2", ["b"], "g2")
    opener = Message("user", ["go"])
    try:
        with current_invocation_origin.set(origin):
            original = await source.collect(plan, [first, second, opener])
            assert original.result.targets[0].text == "one-time update"
            first.additional_properties[EXCLUDED_KEY] = True
            retry = await source.collect(plan, [first, second, opener])
            assert len(observer.requests) == 1
            assert retry.result.targets == original.result.targets

            mw, _ = reminder_pair(runtime=None)
            mw.prepare_turn()
            mw.queue_hook_reminders(["new"])
            extra = await enrich_call(mw, [Message("user", ["next"])])
            suffix = []
            if append_summary:
                suffix.append(
                    Message(
                        "assistant", ["fold"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
                    )
                )
            appended = await source.collect(plan, [second, opener, *suffix, *extra])
            assert len(observer.requests) == 2
            assert observer.requests[-1].visible_context.hook_notices
            assert len(observer.requests[-1].visible_context.summaries) == 1 + int(append_summary)
            assert appended.result.targets == original.result.targets
    finally:
        await scope.aclose()


@pytest.mark.parametrize("encoded", [False, True])
async def test_hidden_input_change_refreshes_view_and_only_a_withdrawal_removes_the_notice(
    tmp_path, monkeypatch, encoded
):
    install_file_extension(monkeypatch, "inspect_view", _OBSERVER)
    parts = await assemble_extensions(extension_build(tmp_path), ["inspect_view"], taken=[])
    scope = parts.new_scope([])
    origin = InvocationOrigin("turn", "session", "turn", None)
    await scope.activate(origin)
    observer = sys.modules["_chrys_extension_inspect_view"]

    async def publish(event):
        pytest.fail("observing must not publish")

    source = DynamicContext(scope.events, origin, publish)
    session = AgentSession()
    delivery = session.context_delivery = ContextDelivery()
    plan = delivery.begin(session, False, None).prepare({}, len)
    carrier = new_analytics_id()
    opener = Message("user", ["<available_skills>"], additional_properties={ANALYTICS_ITEM_ID_KEY: carrier})
    stamp_message_source(opener.additional_properties, "human_user")
    mw, _ = reminder_pair(runtime=None)
    mw.prepare_turn()
    try:
        with current_invocation_origin.set(origin):
            await source.collect(plan, await enrich_call(mw, [opener]))
            assert observer.requests[-1].visible_context.has_catalog("skills") is False
            mw.queue_hook_reminders(["private notice"])
            prepared = await enrich_call(mw, [opener], requests=int(encoded))
            await source.collect(plan, prepared)
            await source.collect(plan, prepared)
            initial, updated = observer.requests
            assert initial.messages == updated.messages
            assert "private notice" not in repr(updated)
            (notice,) = updated.visible_context.hook_notices
            summary = _make_summary_message("private summary", "sum", ["a"], "g")
            fold = Message(
                "assistant", ["private fold"], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY}
            )
            prepared[0].additional_properties[EXCLUDED_KEY] = True
            await source.collect(plan, [*prepared, summary, fold])
            folded = observer.requests[-1]
            assert folded.visible_context.has_compacted_history
            assert folded.visible_context.summaries == (HistorySummary("tool_group"), HistorySummary("history_fold"))
            assert not folded.messages and not folded.visible_context.hook_notices
            assert not any(c.removed_hook_notices for c in observer.changes)
            history = SessionHistoryManager()
            history.bind({"messages": [], "turn_counter": 0})
            history.insert_turn_marker()
            history.messages.append(opener)
            history.insert_interrupted_marker()
            history.insert_turn_marker()
            edit = history.prepare_fresh_turn()
            assert edit.removed_item_ids == (carrier,)
            await scope.withdraw(origin, inputs=edit.removed_item_ids, notices=edit.removed_notices)
            assert observer.changes[-1].removed_hook_notices == (notice,)
    finally:
        await scope.aclose()


async def test_incremental_request_inherits_only_confirmed_prefix_facts(tmp_path, monkeypatch):
    install_file_extension(monkeypatch, "prefix_view", _OBSERVER)
    parts = await assemble_extensions(extension_build(tmp_path), ["prefix_view"], taken=[])
    scope = parts.new_scope([])
    origin = InvocationOrigin("turn", "session", "turn", None)
    await scope.activate(origin)
    observer = sys.modules["_chrys_extension_prefix_view"]

    async def publish(event):
        pytest.fail("observing must not publish")

    session = AgentSession(scope_fingerprint="scope")
    delivery = session.context_delivery = ContextDelivery()
    local = delivery.begin(session, False, None).prepare({}, len)
    mw, _ = reminder_pair(runtime=None, skill_catalog_provider=lambda: "private catalog")
    mw.prepare_turn()
    mw.queue_hook_reminders(["private hook"])
    summary = _make_summary_message("private summary", "sum", ["a"], "g")
    prepared = await enrich_call(mw, [summary, Message("user", ["first"])])
    projection, _ = local.project(prepared)
    prefix = ServicePrefixState("resp_1", "scope", RequestEvidenceSnapshot("creation", ()))
    confirmed = ContextPrefix.confirmed(prefix, projection, [], [])
    options = {"previous_response_id": "resp_1"}
    delta = [Message("user", ["delta"])]
    try:
        with current_invocation_origin.set(origin):
            source = DynamicContext(scope.events, origin, publish)
            await source.collect(local, prepared)
            remote = delivery.begin(session, False, confirmed).prepare(options, len)
            await source.collect(remote, delta)
            first, continued = observer.requests
            assert continued.incremental and [m.text for m in continued.messages] == ["delta"]
            view = continued.visible_context
            assert view.complete and view == first.visible_context
            assert view.has_catalog("skills") and view.has_compacted_history
            assert len(view.hook_notices) == 1
            assert HistoryMarkerKind.PENDING_HOOK_NOTICES_KEY not in delta[0].additional_properties
            # A projected but unanswered change cannot advance the prefix.
            mw.prepare_turn()
            mw.queue_hook_reminders(["speculative"])
            candidate, _ = remote.project(await enrich_call(mw, delta))
            assert len(_view(candidate.marks).hook_notices) == 2
            assert _view(delivery.begin(session, False, confirmed).prepare(options, len).remote.marks) == view
            legacy = delivery.begin(session, False, prefix).prepare(options, len)
            await source.collect(legacy, [Message("user", ["delta"])])
            assert observer.requests[-1].visible_context == ContextView()
            await source.collect(local, [Message("user", ["delta"])])
            assert observer.requests[-1].visible_context == ContextView(incomplete_reason=None)
    finally:
        await scope.aclose()


async def test_notification_only_request_keeps_report_provenance_on_rebuild():
    from chrys.kernel.delegation import _notice
    from chrys.service.state.serializers import deserialize_message, serialize_message

    mw, _ = reminder_pair(runtime=None)
    mw.prepare_turn()
    report = _notice("report", "same evidence")
    reminder = _notice("reminder", "work in progress")
    messages = [deserialize_message(serialize_message(m)) for m in (report, reminder)]
    delta = await enrich_call(mw, messages)
    (evidence,) = _RequestSnapshot.capture(delta, None).messages
    assert (evidence.source, evidence.text) == ("untrusted_tool", "same evidence")
    human = Message("user", ["same evidence"])
    stamp_message_source(human.additional_properties, "human_user")
    assert [m.source for m in _RequestSnapshot.capture([*delta, human], None).messages] == [
        "untrusted_tool",
        "human_user",
    ]
