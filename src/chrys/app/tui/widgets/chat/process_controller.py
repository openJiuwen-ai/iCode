# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Apply one process plan to live and restored transcripts without copying widget state."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Protocol
from weakref import WeakKeyDictionary, WeakSet, ref

from textual.widget import Widget

from chrys.app.tui.util.removal import remove_all_shielded
from chrys.app.tui.widgets.chat.compaction_card import CompactionCard
from chrys.app.tui.widgets.chat.context_fold import ContextFoldWidget
from chrys.app.tui.widgets.chat.fold_rows import ToolTally
from chrys.app.tui.widgets.chat.live_process_row import LiveProcessMember, LiveProcessRow
from chrys.app.tui.widgets.chat.messages import (
    AgentMessage,
    ErrorMessage,
    InterruptedMessage,
    RetryMessage,
    SystemMessage,
    ThinkingMessage,
    UserMessage,
    folds_with_turn,
)
from chrys.app.tui.widgets.chat.process_block import ProcessBlock
from chrys.app.tui.widgets.chat.process_model import ProcessEntry, plan_process_segments
from chrys.app.tui.widgets.chat.process_visibility import ProcessMember
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.app.tui.widgets.chat.transcript_panel import note_fold

if TYPE_CHECKING:
    from collections.abc import Callable, Collection, Iterable, Mapping, Sequence

    from chrys.foundation.i18n import MessageRef


class ProcessHost(Protocol):
    def current_turn_children(self) -> list[Widget]: ...

    def transcript_content_children(self) -> list[Widget]: ...

    async def mount_transcript_widget(self, widget: Widget) -> bool: ...

    async def place_transcript_entry(self, widget: Widget, anchor: Widget, *, before: bool = False) -> bool: ...

    async def move_transcript_entry_to_turn_end(self, widget: Widget) -> bool: ...

    def transcript_occurrence(self, widget: Widget) -> int | None: ...

    def record_transcript_occurrences(self, widgets: Iterable[Widget]) -> None: ...

    def apply_transcript_order(self, widgets: list[Widget]) -> None: ...

    def process_members_changed(self) -> None: ...

    def forget_transcript_widget(self, widget: Widget) -> None: ...

    def clear_selection_for(self, widgets: Collection[Widget]) -> None: ...


def _display_order(
    occurrences: list[Widget],
    *,
    headers: dict[Widget, Widget] | None = None,
    answers: dict[Widget, Widget] | None = None,
) -> list[Widget]:
    """Keep occurrence order except for process titles and final answers."""
    if not headers and not answers:
        return occurrences
    headers = headers or {}
    after_member: dict[Widget, Widget] = {}
    if answers:
        positions = {entry: index for index, entry in enumerate(occurrences)}
        after_member = {member: answer for answer, member in answers.items() if positions[answer] < positions[member]}
    displaced = set(after_member.values())
    result: list[Widget] = []
    for entry in occurrences:
        if entry not in displaced:
            result.append(entry)
        if header := headers.get(entry):
            result.append(header)
        if answer := after_member.get(entry):
            result.append(answer)
    return result


def process_entry(widget: Widget, *, kept_on_continue: bool = False) -> ProcessEntry:
    """Classify transcript entries, including notices already admitted to a process."""
    if isinstance(widget, UserMessage):
        return ProcessEntry("injection" if widget.is_injection else "user")
    if isinstance(widget, ThinkingMessage):
        return ProcessEntry("thinking")
    if isinstance(widget, AgentMessage):
        if widget.is_status:
            return ProcessEntry("failure")
        if widget.is_structured_completion:
            return ProcessEntry("completion")
        return ProcessEntry("answer" if widget.is_process_final else "intermediate", kept_on_continue=kept_on_continue)
    if isinstance(widget, ToolGroup):
        return ProcessEntry("tool")
    if isinstance(widget, (ErrorMessage, InterruptedMessage)):
        return ProcessEntry("failure")
    if isinstance(widget, RetryMessage):
        return ProcessEntry("retry")
    if isinstance(widget, SystemMessage) and widget.fold_with_process:
        return ProcessEntry("notice")
    if isinstance(widget, (CompactionCard, ContextFoldWidget)):
        return ProcessEntry("compaction")
    return ProcessEntry("other")


def process_tally(members: Iterable[Widget]) -> ToolTally:
    """What the calls of *members*' tool groups were, as their process header counts them."""
    return sum((member.tool_tally for member in members if isinstance(member, ToolGroup)), ToolTally())


def _standalone_text(members: Sequence[ProcessMember]) -> AgentMessage | None:
    """Keep a section containing only an intermediate reply on that reply's own row."""
    if len(members) == 1 and isinstance(message := members[0], AgentMessage) and message.foldable:
        return message
    return None


@dataclass(frozen=True, slots=True)
class _StoppedSection:
    title: ProcessBlock | LiveProcessMember
    members: tuple[ProcessMember, ...]
    collapsed: bool
    answering: AgentMessage | None
    retained_reply: AgentMessage | None


@dataclass(frozen=True, slots=True)
class _PendingTurnEnd:
    anchor: ref[Widget]
    stopped: bool
    fold_choice: Callable[[], bool | None] | None
    preserved_folds: Mapping[Widget, bool] | None


class ProcessController:
    """Own live segment rows and completed process headers."""

    def __init__(self, host: ProcessHost) -> None:
        self._host = host
        self.resume_status: MessageRef | None = None
        self.retry_admission_status: MessageRef | None = None
        self._retry_admission_section: _StoppedSection | None = None
        self._completed: WeakSet[Widget] = WeakSet()
        self._blocks: WeakSet[ProcessBlock] = WeakSet()
        self._standalone_steps: WeakSet[Widget] = WeakSet()
        self._owners: WeakKeyDictionary[ProcessMember, ref[ProcessBlock | LiveProcessRow]] = WeakKeyDictionary()
        self._replay_failures_after: WeakSet[Widget] = WeakSet()
        self._live_rows: list[LiveProcessRow] = []
        self._active_row: LiveProcessRow | None = None
        self._segment_start: Widget | None = None
        self._released_rows: list[LiveProcessRow] = []
        self._resume_anchor: ProcessBlock | LiveProcessMember | None = None
        # A stop before the prompt mounts releases the row without rebuilding its title yet.
        self._resumed_title_members: WeakSet[LiveProcessMember] = WeakSet()
        # The reply last shown outside a row; later activity opens a section below it instead of
        # moving that row's title over it.
        self._retained_reply: ref[AgentMessage] | None = None
        # A later stop must remember this boundary after releasing the running rows.
        self._kept_replies: WeakSet[Widget] = WeakSet()
        self._continued = False
        self._pending_turn_end: _PendingTurnEnd | None = None

    def clear(self) -> None:
        self.resume_status = None
        self.set_retry_admission_status(None)
        # The panel removes all children itself.
        self._release_live_rows(reveal_members=False)
        self._released_rows.clear()
        self._resume_anchor = None
        self._resumed_title_members.clear()
        self._retained_reply = None
        self._kept_replies.clear()
        self._continued = False
        self._pending_turn_end = None
        self._completed.clear()
        self._blocks.clear()
        self._standalone_steps.clear()
        self._owners.clear()
        self._replay_failures_after.clear()

    @property
    def new_members_collapsed(self) -> bool:
        return self._active_row is None or self._active_row.collapsed

    def waiting_live_row(self, *, expanded_continue: bool) -> LiveProcessRow | None:
        """Only the last section can cover the wait at the end of the turn."""
        if not self._live_rows:
            return None
        row = self._live_rows[-1]
        if row.parent is not self._host or not row.display:
            return None
        if row.collapsed:
            return row
        # An expanded lone thought or intermediate reply can wait on its own.
        if expanded_continue and len(row.members) == 1 and folds_with_turn(row.members[0]):
            return None
        return row if row.resumed else None

    def set_resume_status(self, status: MessageRef | None) -> None:
        if self.resume_status != status:
            self.resume_status = status
            if self._active_row is not None:
                self._update_live_row(self._active_row)

    def set_retry_admission_status(self, status: MessageRef | None) -> None:
        """Show the resume status on the stopped title while Continue is awaiting admission."""
        self.retry_admission_status = status
        if (previous := self._retry_admission_section) is not None:
            self._set_stopped_resume_status(previous, None)
        self._retry_admission_section = None
        if status is None:
            return
        widgets = self._turn_occurrences()
        section = self._find_stopped_section(widgets, self._stopped_reply(widgets))
        if section is not None:
            self._retry_admission_section = section
            self._set_stopped_resume_status(section, status)

    @staticmethod
    def _set_stopped_resume_status(section: _StoppedSection, status: MessageRef | None) -> None:
        title = section.title
        if section.retained_reply is None and (isinstance(title, ProcessBlock) or folds_with_turn(title)):
            title.set_resume_status(status)

    @property
    def expanded_resume_title(self) -> bool:
        """Whether the visible section being continued is open, including above a kept reply."""
        if (row := self._active_row) is not None and row.parent is self._host and row.display:
            return not row.collapsed
        if (section := self._retry_admission_section) is not None:
            title = section.title
            return title.parent is self._host and title.display and not title.collapsed
        return False

    @property
    def has_active_title(self) -> bool:
        if (section := self._retry_admission_section) is not None and section.retained_reply is None:
            title = section.title
            if (
                title.parent is self._host
                and title.display
                and (isinstance(title, ProcessBlock) or folds_with_turn(title))
            ):
                return True
        row = self._active_row
        return row is not None and row.parent is self._host and row.display and self._retained_reply_after(row) is None

    def section_fold_states(self) -> dict[Widget, bool]:
        """Remember each section's visibility before an interrupt rebuilds its title."""
        states: dict[Widget, bool] = {}
        for section in self._host.current_turn_children():
            if isinstance(section, (LiveProcessRow, ProcessBlock)):
                states.update((member, section.collapsed) for member in section.members)
            elif section in self._standalone_steps and isinstance(section, AgentMessage):
                states[section] = section.collapsed
        return states

    def _resume_status_for(self, row: LiveProcessRow) -> MessageRef | None:
        if self.resume_status is not None and row is self._active_row and self._retained_reply_after(row) is None:
            return self.resume_status
        return None

    def begin_segment(self, start: Widget) -> None:
        self._seal_segment(before_injection=isinstance(start, UserMessage) and start.is_injection)
        # A reply above the new boundary is not this section's.
        self._retained_reply = None
        self._segment_start = start

    async def _mount_live_header(self, row: LiveProcessRow, *, before: AgentMessage | None = None) -> bool:
        anchor, self._resume_anchor = self._resume_anchor, None
        if anchor is not None:
            placed = await self._host.place_transcript_entry(row, anchor, before=True)
            if isinstance(anchor, ProcessBlock):
                self._host.forget_transcript_widget(anchor)
                await remove_all_shielded([anchor])
            if placed or row.is_attached:
                return placed
        start = self._segment_start
        if start is not None and start.is_attached and not isinstance(start, AgentMessage):
            return await self._host.place_transcript_entry(row, start)
        # A continued run starts after the steps already left in the transcript.
        if before is not None:
            return await self._host.place_transcript_entry(row, before, before=True)
        return await self._host.mount_transcript_widget(row)

    async def mount_live_member(self, member: LiveProcessMember, *, answer: AgentMessage | None = None) -> bool:
        """Mount activity in occurrence order and attach any pending reply preview to the row."""
        if answer is not None and not answer.is_attached:
            answer = None
        collapsed = self._open_section_after_reply(member)
        row, new = self._register_live_member(member, answer=answer, collapsed=collapsed)
        if new and (not await self._mount_live_header(row, before=answer) or self._active_row is not row):
            await self.remove_live_members((member,))
            return False
        mounted = await self._host.mount_transcript_widget(member)
        if not mounted:
            await self.remove_live_members((member,))
        elif self._active_row is row:
            self._host.process_members_changed()
        return mounted

    def _turn_occurrences(self) -> list[Widget]:
        return sorted(
            (
                entry
                for entry in self._host.current_turn_children()
                if not isinstance(entry, (LiveProcessRow, ProcessBlock))
            ),
            key=lambda entry: self._host.transcript_occurrence(entry) or 0,
        )

    async def add_intermediate(self, message: AgentMessage) -> None:
        """Keep a settled reply with the section in which it appeared."""
        if not message.is_attached:
            return
        if isinstance(owner := self.owner_of(message), LiveProcessRow) and owner.answering is message:
            self._detach_answer(owner, reveal=False)
            self._join_row(owner, message)
            self._update_live_row(owner, resample=True)
        else:
            collapsed = self._open_section_after_reply(message)
            row, new = self._register_live_member(message, collapsed=collapsed)
            if new and not await self._mount_live_header(row, before=message):
                await self.remove_live_members((message,))
                return
        self._host.process_members_changed()

    def add_live_notice(self, notice: SystemMessage) -> None:
        """Keep a passive notice in the segment where it appeared."""
        if (row := self._active_row) is not None and self._retained_reply_after(row) is None:
            notice.fold_with_process = True
            self._join_notice(row, notice)

    def _join_notice(self, row: LiveProcessRow, notice: SystemMessage) -> None:
        row.notices.add(notice)
        self._owners[notice] = ref(row)
        notice.set_process_hidden(row.collapsed)

    def forget_live_notice(self, notice: SystemMessage) -> None:
        if isinstance(row := self.owner_of(notice), LiveProcessRow):
            row.notices.discard(notice)
            self._owners.pop(notice, None)
            notice.fold_with_process = False

    def _release_notices(self, row: LiveProcessRow, *, reveal: bool) -> None:
        for notice in row.notices:
            self._owners.pop(notice, None)
            if reveal:
                notice.set_process_hidden(False)
        row.notices.clear()

    def _register_live_member(
        self, member: LiveProcessMember, *, answer: AgentMessage | None = None, collapsed: bool | None = None
    ) -> tuple[LiveProcessRow, bool]:
        self._host.record_transcript_occurrences((member,))
        row = self._active_row
        new = row is None
        if row is None:
            row = self._active_row = LiveProcessRow(self._host.transcript_occurrence, self._resume_status_for)
            if collapsed is not None:
                row.collapsed = collapsed
            elif answer is not None and not answer.collapsed:
                row.collapsed = False
            self._live_rows.append(row)
            if self._segment_start is None:
                self._resume_stopped_segment(row)
        if self.owner_of(member) is row:
            return row, False
        if answer is not None or row.answering is member:
            self._attach_answer(row, answer)
        self._join_row(row, member)
        self._sync_answer_visibility(row)
        self._update_live_row(row)
        return row, new

    def _open_section_after_reply(self, member: LiveProcessMember) -> bool | None:
        """Start this section below a reply the transcript already shows, and return the row's folded state.

        A row's title stands where the row does. A reply that was shown and kept stays outside the
        row; activity arriving after it cannot name the row above a reply it followed. It opens its
        own section below, which keeps the stopped title above the reply as it was and folds the
        activity where the user can still open it.
        """
        self._host.record_transcript_occurrences((member,))
        row = self._active_row
        reply = self._retained_reply_after(row)
        if reply is None:
            return None
        member_occurrence = self._host.transcript_occurrence(member)
        reply_occurrence = self._host.transcript_occurrence(reply)
        anchor = self._segment_start
        anchor_occurrence = None if anchor is None else self._host.transcript_occurrence(anchor)
        if (
            member_occurrence is None
            or reply_occurrence is None
            or not ((anchor_occurrence if anchor_occurrence is not None else -1) < reply_occurrence < member_occurrence)
        ):
            return None
        if row is None:
            self._segment_start = reply
            return None
        if not row.is_attached:
            return None
        self._active_row = None
        self._segment_start = reply
        self._settle_live_row(row)
        return row.collapsed

    def _retained_reply_after(self, row: LiveProcessRow | None) -> AgentMessage | None:
        reply = None if self._retained_reply is None else self._retained_reply()
        if reply is None or not self._is_shown_reply(reply):
            return None
        occurrence = self._host.transcript_occurrence(reply)
        if occurrence is not None and (row is None or occurrence > self._row_frontier(row)):
            return reply
        return None

    def _is_shown_reply(self, reply: AgentMessage) -> bool:
        """Whether *reply* still shows on its own, outside every fold."""
        return (
            reply.is_attached
            and reply.display
            and not reply.is_provisional
            and not reply.is_status
            and self.owner_of(reply) is None
        )

    def _row_frontier(self, row: LiveProcessRow) -> int:
        """Where the activity a row's title can name ends."""
        latest = [row.latest, row.answering]
        occurrences = [
            occurrence
            for entry in latest
            if entry is not None and (occurrence := self._host.transcript_occurrence(entry))
        ]
        return max(occurrences, default=-1)

    def continue_stopped_turn(self) -> None:
        """The next work belongs to the turn that just stopped.

        An end it deferred until its prompt loads is no longer its end: it ends again later and is planned then.
        """
        self._continued = True
        if (pending := self._pending_turn_end) is not None and pending.anchor() in self._host.current_turn_children():
            self._pending_turn_end = None

    async def resume_stopped_title(self) -> None:
        """Take over the stopped title when Continue starts or the title finishes replaying."""
        if not self._continued or self._segment_start is not None:
            return
        row = self._active_row
        if row is None:
            row = LiveProcessRow(self._host.transcript_occurrence, self._resume_status_for)
        elif row.stopped_members or not row.is_attached or row._pruning:
            return
        self._resume_stopped_segment(row)
        if self._resume_anchor is None:
            return
        if self._active_row is None:
            self._active_row = row
            self._live_rows.append(row)
        if not await self._mount_live_header(row):
            self._release_live_rows(reveal_members=True)
            await self.remove_released_rows()
            return
        self._update_live_row(row)
        self._host.process_members_changed()

    def is_completed_title(self, widget: Widget) -> bool:
        return isinstance(widget, ProcessBlock) or widget in self._standalone_steps

    async def resume_replayed_title(self) -> None:
        """Project a late title while admission waits, or merge it into the accepted continuation."""
        if (status := self.retry_admission_status) is not None:
            section = self._retry_admission_section
            if section is None or section.retained_reply is not None or not section.title.is_attached:
                self.set_retry_admission_status(status)
            return
        if not self._live_rows or not (row := self._live_rows[0]).settled:
            await self.resume_stopped_title()
            return
        if row.stopped_members or not row.is_attached or row._pruning:
            return
        self._resume_stopped_segment(row)
        if self._resume_anchor is not None and await self._mount_live_header(row):
            self._settle_live_row(row)
            self._host.process_members_changed()

    def _resume_stopped_segment(self, row: LiveProcessRow) -> None:
        """A continued run carries on in the segment it stopped in: that segment's title becomes *row* again."""
        if not self._continued:
            return
        widgets = self._turn_occurrences()
        if row.settled:
            if row.latest not in widgets:
                return
            # Keep the search above the boundary that sealed this row.
            widgets = widgets[: widgets.index(row.latest) + 1]
        retained = self._stopped_reply(widgets)
        if not row.settled:
            self._retained_reply = None if retained is None else ref(retained)
            if retained is not None:
                self._kept_replies.add(retained)
        section = self._find_stopped_section(widgets, retained)
        if section is None:
            return
        if section.retained_reply is not None:
            occurrence = self._host.transcript_occurrence(section.retained_reply)
            if occurrence is not None and self._row_frontier(row) > occurrence:
                return
        self._resume_anchor = section.title
        if isinstance(section.title, ProcessBlock):
            self._blocks.discard(section.title)
            self._resumed_title_members.clear()
        answering = section.answering
        if not row.is_attached:
            row.collapsed = row.collapsed and section.collapsed and (answering is None or answering.collapsed)
        if not row.settled and row.answering is None and answering is not None:
            self._attach_answer(row, answering)
        for member in section.members:
            self._owners.pop(member, None)
            if not member.is_attached:
                continue
            if isinstance(member, (AgentMessage, ThinkingMessage, ToolGroup)):
                opened = not member.collapsed
                self._join_row(row, member)
                row.stopped_members.add(member)
                # A step the user opened under the folded title stays open inside it.
                member.collapsed = not opened
            elif isinstance(member, SystemMessage) and member.fold_with_process:
                self._join_notice(row, member)
            else:
                # Status controls stay visible during a continuation.
                member.set_process_hidden(False)
        if not row.settled and row.answering is not None:
            self._sync_answer_visibility(row)
        self._resumed_title_members.update(row.stopped_members)

    def _stopped_reply(self, widgets: list[Widget]) -> AgentMessage | None:
        """Find the displayed reply even if its earlier process title is still replaying."""
        for entry in reversed(widgets):
            if isinstance(entry, (UserMessage, CompactionCard, ContextFoldWidget)):
                break
            if isinstance(entry, AgentMessage) and entry.is_process_final and self._is_shown_reply(entry):
                return entry
        return None

    def _find_stopped_section(self, widgets: list[Widget], retained: AgentMessage | None) -> _StoppedSection | None:
        tail: list[ProcessMember] = []
        standalone: LiveProcessMember | None = None
        block: ProcessBlock | None = None
        answering: AgentMessage | None = None
        above_reply = False
        for entry in reversed(widgets):
            if isinstance(entry, (UserMessage, CompactionCard, ContextFoldWidget)):
                break
            if entry is retained:
                if standalone is not None:
                    break
                tail.clear()
                above_reply = True
                continue
            owner = self.owner_of(entry)
            if isinstance(entry, SystemMessage):
                # A late notice must not hide an earlier retained answer from this search.
                if owner is None and entry.fold_with_process:
                    tail.append(entry)
                continue
            if isinstance(owner, ProcessBlock) and owner in self._blocks and owner.is_attached:
                block = owner
                break
            if isinstance(entry, AgentMessage) and entry.is_provisional:
                if answering is None:
                    answering = entry
                continue
            # A standalone step has no block. Steps from an earlier Continue may also be
            # waiting for their prompt to mount before they can be folded into a title.
            if owner is not None:
                continue
            if isinstance(entry, (ThinkingMessage, ToolGroup)) or (
                isinstance(entry, AgentMessage) and process_entry(entry).kind == "intermediate"
            ):
                tail.append(entry)
                standalone = entry

        following_reply = retained if above_reply else None
        if block is not None:
            return _StoppedSection(
                block, (*block.members, *reversed(tail)), block.collapsed, answering, following_reply
            )
        if standalone is None or (
            (retained is None or above_reply)
            and standalone not in self._standalone_steps
            and not any(member in self._resumed_title_members for member in tail)
        ):
            return None
        collapsed = standalone not in self._standalone_steps or standalone.collapsed
        return _StoppedSection(standalone, tuple(reversed(tail)), collapsed, answering, following_reply)

    def _join_row(self, row: LiveProcessRow, member: LiveProcessMember) -> None:
        # A streamed answer can settle after a later member has already mounted.
        # New detached members append, while mounted ones use their occurrence stamp.
        seq = self._host.transcript_occurrence(member)
        index = len(row.members)
        if seq is not None:
            while index:
                previous = self._host.transcript_occurrence(row.members[index - 1])
                if previous is not None and previous <= seq:
                    break
                index -= 1
        row.members.insert(index, member)
        self._owners[member] = ref(row)
        if isinstance(member, ToolGroup):
            member.live_process_state_changed = self.group_state_changed
            row.set_group_tally(member, member.tool_tally)
        member.set_live_status_reporting(not row.settled)
        self._sync_member_visibility(row, member)

    def _seal_segment(self, *, before_injection: bool) -> None:
        """Keep the earlier section interactive and summarize it when an injection closes it."""
        row, self._active_row = self._active_row, None
        self._segment_start = None
        if row is not None:
            row.sealed_before_injection = before_injection
            if before_injection and row.answering is not None:
                self._owners[row.answering] = ref(row)
                row.answering.set_live_status_reporting(False)
            else:
                self._detach_answer(row)
            self.set_live_row_collapsed(row, True)
            self._settle_live_row(row)

    def _settle_live_row(self, row: LiveProcessRow) -> None:
        self._stop_live_preview(row)
        row.settled = True
        self._update_live_row(row, resample=True)

    @staticmethod
    def _stop_live_preview(row: LiveProcessRow) -> None:
        row.set_running(False)
        for member in row.members:
            member.set_live_status_reporting(False)

    def _release_live_rows(self, *, reveal_members: bool) -> None:
        self._active_row = None
        self._segment_start = None
        rows, self._live_rows = self._live_rows, []
        if reveal_members and rows:
            note_fold(rows[-1])
        for row in rows:
            self._stop_live_preview(row)
            self._detach_answer(row, reveal=reveal_members)
            self._release_notices(row, reveal=reveal_members)
            self._host.forget_transcript_widget(row)
            row.display = False
            for member in row.members:
                self._owners.pop(member, None)
                if isinstance(member, ToolGroup):
                    member.live_process_state_changed = None
                if reveal_members:
                    member.set_process_hidden(False)
        if reveal_members:
            if rows:
                self._host.apply_transcript_order(_display_order(self._turn_occurrences()))
            self._released_rows.extend(rows)
        # A new turn or a re-planned stop finds its own reply; this one is no longer a running section's.
        self._retained_reply = None

    def release_live_rows(self) -> None:
        """Release visible members synchronously when the run stops."""
        self._release_live_rows(reveal_members=True)

    async def end_live(self) -> None:
        """Release and remove every segment before planning completed rows."""
        self.release_live_rows()
        await self.remove_released_rows()

    async def remove_released_rows(self) -> None:
        """Remove rows already released from the transcript."""
        rows, self._released_rows = self._released_rows, []
        if rows:
            await remove_all_shielded(rows)

    async def remove_live_members(self, members: Iterable[LiveProcessMember]) -> None:
        """Forget abandoned thinking or a group whose mount was invalidated."""
        changed: dict[LiveProcessRow, LiveProcessMember | None] = {}
        for member in members:
            row = self.owner_of(member)
            if isinstance(row, LiveProcessRow):
                changed.setdefault(row, row.latest)
                self._owners.pop(member, None)
                row.members.remove(member)
                row.stopped_members.discard(member)
                if isinstance(member, ToolGroup):
                    member.live_process_state_changed = None
                    row.set_group_tally(member, None)
                member.set_live_status_reporting(False)
                member.set_process_hidden(False)
        emptied: list[LiveProcessRow] = []
        for row, old_latest in changed.items():
            if row.members:
                if row.settled:
                    self._update_live_row(row, resample=row.latest is not old_latest)
                else:
                    self._sync_answer_visibility(row)
                    self._update_live_row(row)
                continue
            if row is self._active_row:
                self._active_row = None
            self._detach_answer(row)
            self._release_notices(row, reveal=True)
            self._live_rows.remove(row)
            row.set_running(False)
            self._host.forget_transcript_widget(row)
            note_fold(row)
            emptied.append(row)
        if emptied:
            await remove_all_shielded(emptied)
        if changed:
            self._host.process_members_changed()

    async def withdraw_live_answers(self, segment_ids: frozenset[str]) -> None:
        """Drop ownership and detach any pending reply preview before removing a withdrawn answer."""
        for row in self._live_rows:
            if row.answering is not None and row.answering.segment_ids & segment_ids:
                self.clear_answer_preview(row.answering, reveal=False)
        await self.remove_live_members(
            [
                member
                for row in self._live_rows
                for member in row.members
                if isinstance(member, AgentMessage) and member.segment_ids & segment_ids
            ]
        )

    async def forget_removed_members(self, removed: Iterable[Widget]) -> None:
        """Drop members a withdrawal or a turn cleanup removed; a title left with none goes too."""
        members = set(removed)
        reply = None if self._retained_reply is None else self._retained_reply()
        if reply is not None and reply in members:
            self._retained_reply = None
            if self.resume_status is not None and self._active_row is not None:
                self._update_live_row(self._active_row)
        blocks = {owner for member in members if isinstance(owner := self.owner_of(member), ProcessBlock)}
        emptied: list[ProcessBlock] = []
        for block in blocks:
            for member in block.members:
                if member in members and self.owner_of(member) is block:
                    self._owners.pop(member, None)
            block.members = [member for member in block.members if member not in members]
            if block.members:
                block.tally = process_tally(block.members)
                block.refresh(layout=False)
            else:
                self._blocks.discard(block)
                self._host.forget_transcript_widget(block)
                emptied.append(block)
        if emptied:
            await remove_all_shielded(emptied)
        if blocks:
            self._host.process_members_changed()

    def owner_of(self, member: Widget) -> ProcessBlock | LiveProcessRow | None:
        reference = self._owners.get(member) if isinstance(member, ProcessMember) else None
        return reference() if reference is not None else None

    def guide_owner_of(self, member: Widget) -> ProcessBlock | LiveProcessRow | None:
        row = self._active_row
        if isinstance(member, AgentMessage) and member.is_provisional and row is not None and row.answering is member:
            return row
        return self.owner_of(member)

    def live_status_changed(self, member: ProcessMember) -> None:
        row = self._active_row
        if row is None:
            return
        if member is not row.answering and self.owner_of(member) is not row:
            return
        if row.collapsed and row.status_member() is member:
            self._update_live_row(row)

    async def mount_answer_preview(self, answer: AgentMessage) -> bool:
        """Attach *answer* before mounting so a folded row never flashes a standalone line."""
        self._open_section_after_reply(answer)
        row = self._active_row
        if row is not None:
            self._attach_answer(row, answer)
            self._sync_answer_visibility(row)
            self._update_live_row(row)
        try:
            mounted = await self._host.mount_transcript_widget(answer)
        except BaseException:
            if not answer.is_attached:
                self.clear_answer_preview(answer)
            raise
        if not mounted and not answer.is_attached:
            self.clear_answer_preview(answer)
        elif row is not None and self._active_row is row:
            self._host.process_members_changed()
        return mounted

    async def resume_answer_after_injection(self, answer: AgentMessage) -> bool:
        """Move continuing text below the instruction that arrived while it was streaming."""
        start = self._segment_start
        owner = self.owner_of(answer)
        if (
            not isinstance(start, UserMessage)
            or not start.is_injection
            or start.parent is not self._host
            or not isinstance(owner, LiveProcessRow)
            or not owner.sealed_before_injection
            or owner.answering is not answer
        ):
            return False
        self.clear_answer_preview(answer)
        return await self._host.move_transcript_entry_to_turn_end(answer)

    def clear_answer_preview(self, answer: AgentMessage, *, reveal: bool = True) -> None:
        """Detach *answer* from the row that still shows it as a preview."""
        owner = self.owner_of(answer)
        row = owner if isinstance(owner, LiveProcessRow) else self._active_row
        if row is not None and row.answering is answer:
            self._detach_answer(row, reveal=reveal)
            self._update_live_row(row, resample=row.settled)
            self._host.process_members_changed()

    def _attach_answer(self, row: LiveProcessRow, answer: AgentMessage | None) -> None:
        if row.answering is answer:
            return
        self._detach_answer(row)
        row.answering = answer
        if answer is not None:
            answer.set_live_status_reporting(True)

    def _detach_answer(self, row: LiveProcessRow, *, reveal: bool = True) -> None:
        answer, row.answering = row.answering, None
        if answer is None:
            return
        if self.owner_of(answer) is row:
            self._owners.pop(answer, None)
        answer.set_live_status_reporting(False)
        if reveal:
            answer.set_process_hidden(False)

    def _set_hidden(
        self, widget: LiveProcessMember, hidden: bool, *, collapse: bool, clear_selection: bool = True
    ) -> bool:
        newly_hidden = hidden and widget.is_attached and not widget.process_hidden
        if hidden:
            if newly_hidden:
                focused = widget.app.focused
                if focused is not None and (focused is widget or widget in focused.ancestors):
                    widget.screen.set_focus(None, scroll_visible=False)
                if clear_selection:
                    self._host.clear_selection_for((widget,))
            if collapse:
                widget.collapsed = True
        if hidden and widget.is_attached and widget.display:
            note_fold(widget)
        widget.set_process_hidden(hidden)
        return newly_hidden

    def _sync_answer_visibility(self, row: LiveProcessRow, *, clear_selection: bool = True) -> bool:
        answer = row.answering
        if answer is None or not answer.is_provisional:
            return False
        return self._set_hidden(answer, row.collapsed, collapse=True, clear_selection=clear_selection)

    def refresh_localization(self) -> None:
        for row in self._live_rows:
            row.refresh(layout=False)

    def group_state_changed(self, group: ToolGroup, tally: ToolTally) -> None:
        """Keep the process tally current as its tool groups change."""
        row = self.owner_of(group)
        if isinstance(row, LiveProcessRow):
            row.set_group_tally(group, tally)

    def group_lock_changed(self, group: ToolGroup) -> None:
        row = self.owner_of(group)
        if isinstance(row, LiveProcessRow):
            self._sync_member_visibility(row, group)

    def _sync_member_visibility(
        self, row: LiveProcessRow, member: LiveProcessMember, *, clear_selection: bool = True
    ) -> bool:
        protected = isinstance(member, ToolGroup) and member.collapse_locked
        return self._set_hidden(
            member,
            row.collapsed and not protected,
            collapse=isinstance(member, ToolGroup) or member.foldable,
            clear_selection=clear_selection,
        )

    def _update_live_row(self, row: LiveProcessRow, *, resample: bool = False) -> None:
        if row.sealed_before_injection:
            row.summarized = _standalone_text(row.members) is None
        else:
            # On Continue, a stopped block keeps its summary and a standalone step keeps its own title.
            row.summarized = (
                (row.collapsed or row.settled)
                and row.resumed
                and row.answering is None
                and row.latest not in self._standalone_steps
            )
        row.update_status(resample=resample)

    def thinking_finished(self, member: ThinkingMessage) -> None:
        if self.owner_of(member) is not None:
            self._host.process_members_changed()

    def set_live_row_collapsed(self, row: LiveProcessRow, collapsed: bool) -> None:
        if row not in self._live_rows or row.collapsed == collapsed:
            return
        row.collapsed = collapsed
        newly_hidden: set[Widget] = set()
        for member in row.members:
            if self._sync_member_visibility(row, member, clear_selection=False):
                newly_hidden.add(member)
        for notice in row.notices:
            if collapsed and notice.display:
                note_fold(notice)
                newly_hidden.add(notice)
            notice.set_process_hidden(collapsed)
        if self._sync_answer_visibility(row, clear_selection=False) and row.answering is not None:
            newly_hidden.add(row.answering)
        if newly_hidden:
            self._host.clear_selection_for(newly_hidden)
        self._update_live_row(row)
        self._host.process_members_changed()

    def remember_replay_failures(self, preceding_widgets: tuple[Widget, ...]) -> None:
        """Keep omitted statuses in document order without mounting status controls."""
        self._replay_failures_after.update(preceding_widgets)

    def _plan(
        self,
        widgets: list[Widget],
        *,
        protect_last_turn: bool = False,
        stopped_after: Widget | None = None,
        preserved_folds: Mapping[Widget, bool] | None = None,
    ) -> tuple[dict[Widget, ProcessBlock], dict[Widget, tuple[Widget, Widget]]]:
        headers: dict[Widget, ProcessBlock] = {}
        answers: dict[Widget, tuple[Widget, Widget]] = {}
        segments = plan_process_segments(
            [
                replace(process_entry(widget, kept_on_continue=widget in self._kept_replies), failure_after=True)
                if widget is stopped_after or widget in self._replay_failures_after
                else process_entry(widget, kept_on_continue=widget in self._kept_replies)
                for widget in widgets
            ],
            protect_last_turn=protect_last_turn,
        )
        for segment in segments:
            if not segment.fold:
                continue
            anchor = widgets[segment.anchor]
            if segment.answer is not None and segment.answer_after is not None:
                answers[anchor] = (widgets[segment.answer], widgets[segment.answer_after])
            if anchor in self._completed:
                continue
            if not segment.members:
                self._completed.add(anchor)
                continue
            members = [widgets[index] for index in segment.members]
            if any(not isinstance(member, ProcessMember) for member in members):
                raise TypeError("A planned process member must support process visibility")
            typed_members = [member for member in members if isinstance(member, ProcessMember)]
            collapsed = True
            if preserved_folds:
                # If sections join, keep the intent of the latest section with a surviving step.
                collapsed = next(
                    (preserved_folds[member] for member in reversed(typed_members) if member in preserved_folds), True
                )
            if (text := _standalone_text(typed_members)) is not None:
                text.collapsed = collapsed
                self._standalone_steps.add(text)
                self._completed.add(anchor)
                continue
            block = ProcessBlock(typed_members, segment_index=segment.index, tally=process_tally(typed_members))
            block.requested_collapsed = collapsed
            headers[anchor] = block
        return headers, answers

    def _activate(self, anchor: Widget, block: ProcessBlock) -> None:
        """Hide members only once their reachable header owns the segment."""
        self._completed.add(anchor)
        self._blocks.add(block)
        for member in block.members:
            self._owners[member] = ref(block)
        block.try_finalize_fold()

    async def complete_live(
        self,
        fold_choice: Callable[[], bool | None] | None = None,
        *,
        late_injection: bool = False,
        preserved_folds: Mapping[Widget, bool] | None = None,
    ) -> None:
        widgets = self._turn_occurrences()
        # A consumed note can arrive after the final reply but before the original prompt.
        # Include it in the deferred plan so the reply moves below it when the prompt mounts.
        if (
            late_injection
            and (pending := self._pending_turn_end) is not None
            and not pending.stopped
            and pending.anchor() in widgets
            and isinstance(note := widgets[-1], UserMessage)
            and note.is_injection
        ):
            self._pending_turn_end = replace(pending, anchor=ref(note))
            return
        if self._continued:
            self._continued = False
            if not widgets or not isinstance(widgets[0], UserMessage) or widgets[0].is_injection:
                self._defer_turn_end(widgets, fold_choice, preserved_folds)
                return
            await self._replan_turn(widgets, fold_choice, preserved_folds=preserved_folds)
            return
        if not widgets or not isinstance(widgets[0], UserMessage) or widgets[0].is_injection:
            return
        await self._mount_plan(widgets, preserved_folds=preserved_folds)

    def _defer_turn_end(
        self,
        widgets: list[Widget],
        fold_choice: Callable[[], bool | None] | None,
        preserved_folds: Mapping[Widget, bool] | None,
    ) -> None:
        """Plan the turn once its prompt has mounted, ending at its last step.

        Its ending notice can go before then (a new prompt removes it), so the step it followed
        remembers that the turn stopped, as a replay remembers an omitted notice.
        """
        steps = [widget for widget in widgets if process_entry(widget).kind != "failure"]
        if not steps:
            self._pending_turn_end = None
            return
        end = steps[-1]
        self._pending_turn_end = _PendingTurnEnd(ref(end), widgets[-1] is not end, fold_choice, preserved_folds)

    async def complete_replayed_turn(self) -> bool:
        """Replan a continuation that finished before its original prompt mounted."""
        pending = self._pending_turn_end
        if pending is None:
            return False
        end = pending.anchor()
        if end is None or not end.is_attached or (end_occurrence := self._host.transcript_occurrence(end)) is None:
            self._pending_turn_end = None
            return False
        # Display order can move an answer within a turn but keeps its prompt first.
        occurrences: list[tuple[int, Widget]] = []
        for entry in reversed(self._host.transcript_content_children()):
            if not entry.is_attached or isinstance(entry, (LiveProcessRow, ProcessBlock)):
                continue
            occurrence = self._host.transcript_occurrence(entry)
            if occurrence is None or occurrence > end_occurrence:
                continue
            occurrences.append((occurrence, entry))
            if isinstance(entry, UserMessage) and not entry.is_injection:
                self._pending_turn_end = None
                occurrences.sort(key=lambda item: item[0])
                widgets = [widget for _, widget in occurrences]
                await self._replan_turn(
                    widgets,
                    pending.fold_choice,
                    stopped_after=end if pending.stopped else None,
                    preserved_folds=pending.preserved_folds,
                )
                return True
        return False

    async def _replan_turn(
        self,
        widgets: list[Widget],
        fold_choice: Callable[[], bool | None] | None,
        *,
        stopped_after: Widget | None = None,
        preserved_folds: Mapping[Widget, bool] | None = None,
    ) -> None:
        blocks: set[ProcessBlock] = set()
        for widget in widgets:
            self._completed.discard(widget)
            self._standalone_steps.discard(widget)
            if isinstance(owner := self.owner_of(widget), ProcessBlock) and owner in self._blocks:
                blocks.add(owner)
        for block in blocks:
            self._blocks.discard(block)
            self._host.forget_transcript_widget(block)
            for member in block.members:
                if self.owner_of(member) is block:
                    self._owners.pop(member, None)
                    member.set_process_hidden(False)
        if blocks:
            await remove_all_shielded(blocks)
        await self._mount_plan(widgets, stopped_after=stopped_after, preserved_folds=preserved_folds)
        # Mounting the new titles can yield to another /fold; both continuation paths use its latest choice.
        collapsed = fold_choice() if fold_choice is not None else None
        if collapsed is not None:
            blocks = {owner for widget in widgets if isinstance(owner := self.owner_of(widget), ProcessBlock)}
            for block in blocks:
                block.requested_collapsed = collapsed
                block.try_finalize_fold()
            for widget in widgets:
                if (isinstance(widget, ToolGroup) and not widget.collapse_locked) or (
                    folds_with_turn(widget) and widget.foldable
                ):
                    widget.collapsed = collapsed

    async def _mount_plan(
        self,
        widgets: list[Widget],
        *,
        stopped_after: Widget | None = None,
        preserved_folds: Mapping[Widget, bool] | None = None,
    ) -> None:
        headers, answers = self._plan(widgets, stopped_after=stopped_after, preserved_folds=preserved_folds)
        mounted: dict[Widget, Widget] = {}
        for anchor, block in headers.items():
            if await self._host.place_transcript_entry(block, anchor):
                mounted[anchor] = block
                self._activate(anchor, block)
            else:
                answers.pop(anchor, None)
        self._host.apply_transcript_order(_display_order(widgets, headers=mounted, answers=dict(answers.values())))

    def prepare_replay(self, widgets: list[Widget], *, protect_last_turn: bool) -> list[Widget]:
        headers, answers = self._plan(widgets, protect_last_turn=protect_last_turn)
        for anchor, block in headers.items():
            # Detached replay settles visibility before row budgeting.
            self._activate(anchor, block)
        return _display_order(widgets, headers=dict(headers), answers=dict(answers.values()))

    def member_changed(self, group: ToolGroup) -> None:
        block = self.owner_of(group)
        if not isinstance(block, ProcessBlock):
            return
        tally = process_tally(block.members)
        if block.tally != tally:
            block.tally = tally
            block.refresh(layout=False)
        block.try_finalize_fold()

    def folds_collapsed(self) -> bool | None:
        blocks = [*(block for block in self._blocks if not block.blocked), *self._live_rows]
        return all(block.collapsed for block in blocks) if blocks else None

    def set_fold_state(self, collapsed: bool) -> None:
        """Honor a global keyboard choice for mounted and pending process sections."""
        for block in self._blocks:
            block.requested_collapsed = collapsed
            block.try_finalize_fold()
        for row in self._live_rows:
            self.set_live_row_collapsed(row, collapsed)
