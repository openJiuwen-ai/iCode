# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Discard dialog with a first-removed-turn picker and current → restored file preview.

Select values remain engine targets: a displayed turn N has target N-1.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from typing import TYPE_CHECKING, ClassVar, Protocol, Self

from rich.text import Text
from textual import events
from textual.binding import Binding
from textual.containers import HorizontalGroup, VerticalGroup
from textual.content import Content
from textual.errors import NoWidget
from textual.strip import Strip
from textual.visual import Visual
from textual.widgets import Button, Static, Tree
from textual.widgets._select import SelectCurrent, SelectOverlay

from chrys.app.tui.binding_display import CLOSE_BINDING, TOGGLE_VIEW_BINDING, localized_binding
from chrys.app.tui.i18n import render_str
from chrys.app.tui.screens.dialogs.base import BaseDialog
from chrys.app.tui.screens.diff.screen import DiffPeriodPane
from chrys.app.tui.util.diff_entries import CONTENT_OMITTED_BACKUP_REMOVED, DiffFileEntry
from chrys.app.tui.util.diff_labels import filter_and_dedupe_entries
from chrys.app.tui.util.mutation_sources import merge_mutation_source as _merge_source
from chrys.app.tui.util.removal import remove_children_shielded, remove_shielded
from chrys.app.tui.widgets import Checkbox, ChrysLoadingIndicator, Select
from chrys.foundation.i18n import DisplayBlock, DisplayPath, MessageRef, msg
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.platform.paths import display_relpath
from chrys.service.mutations.types import (
    EXCLUSION_PREVIEW_ITEM,
    ROLLBACK_WARNING_NOTE,
    FileHashDiff,
    MutationOp,
    MutationProvenance,
    RollbackExclusionReason,
    exclusion_reason_label,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from textual.app import ComposeResult
    from textual.css.styles import RulesMap
    from textual.style import Style
    from textual.visual import RenderOptions

    from chrys.app.tui.i18n import LocaleController
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.mutations.types import RollbackPlan, RollbackWarning

logger = logging.getLogger(__name__)

ROLLBACK_TITLE = msg("tui.rollback.title", fallback="Discard")
_ROLLBACK_FAILED = msg("tui.rollback.failed", fallback="Discard failed: {error}", multiline=True)
_CHECK_BINDING = msg("tui.binding.toggle_check", fallback="Check")
_NO_ROLLBACK_SNAPSHOTS = msg(
    "tui.rollback.no_snapshots",
    fallback="No saved turns are available to discard yet.",
)
_FILES_EXCLUDED_NOTE = msg(
    "tui.rollback.files_excluded_note",
    fallback="{count} file excluded from revert: {preview}",
    plural_fallback="{count} files excluded from revert: {preview}",
)
_REVERT_FILE_CHANGES = msg(
    "tui.rollback.revert_file_changes",
    fallback="Also restore {count} checked file",
    plural_fallback="Also restore {count} checked files",
)
_ROLLBACK_TO = msg("tui.rollback.picker.prompt", fallback="Discard starting from")
_ROLLBACK_CLOSE = msg("tui.rollback.button.close", fallback="Cancel")
_NO_FILE_CHANGES = msg("tui.rollback.no_file_changes", fallback="No files to restore.")
_DISCARD_CONVERSATION_ONLY = msg("tui.rollback.button.conversation_only", fallback="Discard conversation only")
_BACKUP_REMOVED_NOTE = msg(
    "tui.rollback.backup_removed_note",
    fallback=("Backups unavailable. Discarding keeps files unchanged; these turns can no longer restore files."),
)
_DISCARD_ALL = msg("tui.rollback.button.discard_all", fallback="Discard all turns")
_DISCARD_AFTER_TURN = msg("tui.rollback.button.discard_after_turn", fallback="Discard turns {first}–{last}")  # noqa: RUF001
_DISCARD_TURN = msg("tui.rollback.button.discard_turn", fallback="Discard turn {turn}")
_TURN = msg("tui.rollback.picker.turn", fallback="Turn {turn}")
_TURN_PREVIEW = msg("tui.rollback.picker.turn_preview", fallback="Turn {turn} — ")
_RANGE_RESTORE = msg("tui.rollback.range.restore", fallback="{range}; checked files go back to before turn {turn}")
_RANGE_KEEP_FILES = msg("tui.rollback.range.keep_files", fallback="{range}; files stay as they are")
_RANGE_NOTE_GLYPH = "└─"
"""Hangs the range note from the turn picker, as settings hang a hint from its control."""
_NOW = msg("tui.rollback.diff.now", fallback="Now")
_AFTER_UNDO = msg("tui.rollback.diff.after", fallback="After discard")
_LOAD_PREVIEW_ERROR = msg(
    "tui.rollback.preview.load_error",
    fallback="Error: unable to load discard preview — {detail}",
    multiline=True,
)
_REFRESH_PREVIEW_ERROR = msg(
    "tui.rollback.preview.refresh_error",
    fallback="Error: unable to load this discard preview — {detail}",
    multiline=True,
)
_MORE_EXCLUSIONS = msg("tui.rollback.exclusions.more", fallback="+{extra_count} more")


# Dismiss with the target, whether to restore files, and the checked absolute paths.
# Conversation-only discard carries False and None. Cancelling returns no choice.
RollbackChoice = tuple[int, bool, list[str] | None]


class RollbackModalState(Protocol):
    """Deferred engine projection consumed after the modal's first paint."""

    tracker: MutationTracker
    available_turns: list[int]
    current_turn: int
    workspace_cwd: str
    turn_prompts: dict[int, str]
    plan_augment: Callable[[RollbackPlan, str], RollbackPlan] | None
    attribution_refresh: Callable[[], Awaitable[bool]] | None
    projection_acquire: Callable[[], Awaitable[str]] | None
    projection_release: Callable[[str], None] | None


class RollbackLoadCancelled(Exception):
    """Picker projection was superseded while its loading shell was open."""


class RollbackProgressModal(BaseDialog[None]):
    """Non-dismissible loading shell shown until session restore UI takes over."""

    BINDINGS: ClassVar[list] = [Binding("escape", "noop", show=False, priority=True)]

    CSS_PATH = "rollback_modal.tcss"

    def __init__(
        self,
        operation: Callable[[], Awaitable[None]],
        *,
        start_worker: Callable[[Awaitable[None]], object] | None = None,
        locale_controller: LocaleController | None = None,
    ) -> None:
        super().__init__(dismiss_on_backdrop=False)
        self._operation = operation
        self._start_worker = start_worker
        self._locale_controller = locale_controller
        self._dismiss_requested = False

    def compose(self) -> ComposeResult:
        with VerticalGroup(id="rollback-progress-container") as container:
            container.border_title = Text(self._render_message(ROLLBACK_TITLE.bind()))
            with VerticalGroup(id="rollback-progress-state"):
                yield ChrysLoadingIndicator(id="rollback-progress-loading")

    def on_mount(self) -> None:
        # Do not start the potentially expensive state scan/event dispatch
        # until Textual has painted the blocking shell at least once.
        self.call_after_refresh(self._start_operation)

    def _start_operation(self) -> None:
        operation = self._run_operation()
        if self._start_worker is None:
            self.run_worker(operation, exclusive=True, group="rollback-progress")
        else:
            self._start_worker(operation)

    async def _run_operation(self) -> None:
        try:
            await self._operation()
        except Exception as exc:
            logger.exception("Rollback operation failed")
            self.notify(
                self._render_message(_ROLLBACK_FAILED.bind(error=DisplayBlock(str(exc)))),
                severity="error",
                markup=False,
            )
        finally:
            self._dismiss_requested = True
            self._dismiss_if_current()

    def _dismiss_if_current(self) -> None:
        """Dismiss only after any restore-time loading screen above us closes."""
        if self.is_attached and self.app.screen is self:
            self._dismiss_requested = False
            self.dismiss(None)

    def handoff_to_session_restore(self) -> None:
        """Close this shell before the engine's session-restore modal is pushed."""
        self._dismiss_requested = True
        self._dismiss_if_current()

    def on_screen_resume(self, _event: events.ScreenResume) -> None:
        """Honor completion deferred while agent restore UI covered this modal."""
        if self._dismiss_requested:
            self._dismiss_if_current()

    def action_noop(self) -> None:
        """Consume Escape while rollback owns the active session state."""

    def _render_message(self, reference: MessageRef) -> str:
        controller = self._locale_controller
        return format_message(reference) if controller is None else render_str(controller.localizer, reference)


def _build_cumulative_entries(
    tracker: MutationTracker,
    from_turn_id: int,
    cwd: str,
    *,
    plan: RollbackPlan | None = None,
) -> list[DiffFileEntry]:
    """Aggregate per-file diffs for all turns with ``turn_id >= from_turn_id``.

    Matches :func:`_build_session_entries` semantics but filtered to a
    suffix of the turn history: earliest ``before_hash`` wins, latest
    ``after_hash`` wins, net-zero churn is filtered out.

    Which entries are offered mirrors the rollback plan exactly
    (WYSIWYG): only paths present in
    :meth:`MutationTracker.get_rollback_plan_for_turns` for the same
    window are shown, so every plan-side safety filter (restorability,
    move atomicity) is inherited rather than re-implemented.  Entries
    whose content backup was withheld by SnapshotPolicy are still
    offered when the plan can act on them (delete a skipped create,
    restore a grown/binary file from its stored before-blob), carrying
    ``content_omitted`` so the pane renders a message instead of an
    untruthful empty diff.
    """
    from chrys.foundation.text.encoding import EncodingDetector, decode_bytes

    turns = [t for t in tracker.get_all_turns() if t.turn_id >= from_turn_id]
    if not turns:
        return []

    if plan is None:
        plan = tracker.get_rollback_plan_for_turns({t.turn_id for t in turns})
    plan_snaps = dict(plan.entries)
    result: dict[str, FileHashDiff] = {}
    old_paths: dict[str, str] = {}
    sources: dict[str, str] = {}
    inferred_paths: set[str] = set()

    for turn in sorted(turns, key=lambda t: t.turn_id):
        for m in turn.mutations:
            if m.provenance is MutationProvenance.FOREIGN:
                continue
            path = plan.path_for(m.path)
            old = plan.path_for(m.old_path) if m.old_path else None
            if old and old != path:
                old_paths[path] = old
            # The plan owns the earliest pre-image and eligibility. Fold only
            # the latest endpoint and attribution across its verified aliases.
            for entry in (path, old) if old and old != path else (path,):
                snap = plan_snaps.get(entry)
                if snap is None:
                    continue
                if m.provenance is MutationProvenance.ASSUMED:
                    inferred_paths.add(entry)
                sources[entry] = _merge_source(sources.get(entry, ""), m.source.value)
                result[entry] = FileHashDiff(
                    before=snap.content_hash if snap.existed else None,
                    before_skip=snap.skip_reason,
                    after=m.after_hash if entry == path else None,
                    after_skip=m.after_skip if entry == path else None,
                )

    filtered = {path: diff for path, diff in result.items() if not diff.is_net_zero}
    if not filtered:
        return []

    detector = EncodingDetector()
    store = tracker.store
    entries: list[DiffFileEntry] = []
    for file_path, diff in filtered.items():
        before_bytes = store.read_blob(diff.before) if diff.before else None
        after_bytes = store.read_blob(diff.after) if diff.after else None
        missing_blob = (diff.before is not None and before_bytes is None) or (
            diff.after is not None and after_bytes is None
        )

        binary = bool(
            (before_bytes and EncodingDetector.looks_binary(before_bytes))
            or (after_bytes and EncodingDetector.looks_binary(after_bytes))
        )
        before_text = "" if binary or before_bytes is None else decode_bytes(before_bytes)
        after_text = "" if binary or after_bytes is None else decode_bytes(after_bytes)

        # Skip-aware existence: a side with a withheld backup still
        # *exists* on disk (a skipped create must show as CREATE, not
        # as a hash-less MODIFY/DELETE).
        if not diff.before_exists and diff.after_exists:
            op = MutationOp.CREATE
        elif diff.before_exists and not diff.after_exists:
            op = MutationOp.DELETE
        else:
            op = MutationOp.MODIFY

        enc = "utf-8"
        content_for_detect = after_bytes or before_bytes
        if content_for_detect and not binary:
            det = detector.detect_from_bytes(content_for_detect)
            enc = det.encoding or "utf-8"

        rel = display_relpath(file_path, cwd)

        entries.append(
            DiffFileEntry(
                path=file_path,
                rel_path=rel,
                operation=op,
                old_path=old_paths.get(file_path),
                before_text=before_text,
                after_text=after_text,
                is_binary=binary,
                encoding=enc,
                bytes_changed=True,
                before_hash=diff.before,
                after_hash=diff.after,
                source=sources.get(file_path, ""),
                # Only the after side can be skip-marked here — a
                # before-side skip makes the earliest snapshot
                # non-restorable, which the filter above already drops.
                content_omitted=diff.after_skip.value
                if diff.after_skip
                else (CONTENT_OMITTED_BACKUP_REMOVED if missing_blob else ""),
                inferred=file_path in inferred_paths,
            ),
        )

    entries.sort(key=lambda e: e.rel_path)
    return entries


_EXCLUSION_NOTE_MAX_PATHS = 3


def plan_for_target(tracker: MutationTracker, target_turn: int) -> RollbackPlan | None:
    """Build the rollback plan for the same turn window ``_entries_for_target`` shows."""
    all_turns = tracker.get_all_turns()
    if target_turn < 0 or not all_turns:
        return None
    turn_ids = {t.turn_id for t in all_turns if target_turn == 0 or t.turn_id > target_turn}
    if not turn_ids:
        return None
    return tracker.get_rollback_plan_for_turns(turn_ids)


def _exclusion_note_text(
    exclusions: list[tuple[str, RollbackExclusionReason]],
    cwd: str,
    locale_controller: LocaleController | None = None,
) -> str:
    """One-line summary of plan exclusions for the modal note section."""
    parts: list[str] = []
    for path, reason in exclusions[:_EXCLUSION_NOTE_MAX_PATHS]:
        rel = display_relpath(path, cwd)
        label = exclusion_reason_label(reason)
        rendered_label = (
            label
            if isinstance(label, str)
            else format_message(label)
            if locale_controller is None
            else render_str(locale_controller.localizer, label)
        )
        item_reference = EXCLUSION_PREVIEW_ITEM.bind(path=DisplayPath(rel), reason=rendered_label)
        parts.append(
            format_message(item_reference)
            if locale_controller is None
            else render_str(locale_controller.localizer, item_reference)
        )
    more = len(exclusions) - _EXCLUSION_NOTE_MAX_PATHS
    if more > 0:
        more_reference = _MORE_EXCLUSIONS.bind(extra_count=more)
        parts.append(
            format_message(more_reference)
            if locale_controller is None
            else render_str(locale_controller.localizer, more_reference)
        )
    count = len(exclusions)
    reference = _FILES_EXCLUDED_NOTE.bind(count=count, preview=", ".join(parts))
    return (
        format_message(reference) if locale_controller is None else render_str(locale_controller.localizer, reference)
    )


def _warning_note_text(
    warnings: list[RollbackWarning],
    locale_controller: LocaleController | None = None,
) -> str:
    """Advisory peer warnings for the modal note section.

    Deduped by message: the coordinator dedupes per peer session, so two
    active peers yield two identical strings — one line suffices.
    """
    unique = dict.fromkeys(w.message for w in warnings)
    references = (ROLLBACK_WARNING_NOTE.bind(message=message) for message in unique)
    if locale_controller is None:
        return "\n".join(format_message(reference) for reference in references)
    return "\n".join(render_str(locale_controller.localizer, reference) for reference in references)


def _invert_entry(entry: DiffFileEntry) -> DiffFileEntry:
    """Return the reverse of ``entry`` — what the revert will apply.

    Swaps ``before_text`` ↔ ``after_text`` and flips the operation:

    - ``CREATE`` (file was created) → ``DELETE`` (revert will remove it)
    - ``DELETE`` (file was deleted) → ``CREATE`` (revert will restore it)
    - ``MODIFY`` stays ``MODIFY``, but texts are swapped (revert writes
      the pre-range content)

    ``old_path`` is cleared: the reverse of a MOVE A→B is naturally
    represented by the already-emitted pair (``DELETE`` at B plus
    ``CREATE`` at A) that :func:`_build_cumulative_entries` produces.
    Carrying the forward-direction ``old_path`` annotation through
    would mis-label those entries.
    """
    if entry.operation is MutationOp.CREATE:
        new_op = MutationOp.DELETE
    elif entry.operation is MutationOp.DELETE:
        new_op = MutationOp.CREATE
    else:
        new_op = entry.operation

    return DiffFileEntry(
        path=entry.path,
        rel_path=entry.rel_path,
        operation=new_op,
        old_path=None,
        before_text=entry.after_text,
        after_text=entry.before_text,
        is_binary=entry.is_binary,
        encoding=entry.encoding,
        bytes_changed=entry.bytes_changed,
        before_hash=entry.after_hash,
        after_hash=entry.before_hash,
        source=entry.source,
        content_omitted=entry.content_omitted,
        contested=entry.contested,
        inferred=entry.inferred,
    )


def _entries_for_target(
    tracker: MutationTracker,
    target_turn: int,
    cwd: str,
    *,
    plan: RollbackPlan | None = None,
) -> list[DiffFileEntry]:
    """Build the diff entries shown when the user previews keeping ``target_turn`` turns.

    The diff represents **what the workspace will look like AFTER the
    revert** compared to the current state — i.e. the inverse of the
    cumulative changes made across turns with ``tracker_turn_id >
    target_turn``.  We reuse the same "All"-tab aggregation (filtered
    to turns that would be discarded) and then invert each entry:
    created files become deletions, deleted files become creations,
    and modifies swap their before/after texts.  The effect is that
    "left" in the viewer shows the current on-disk content and "right"
    shows what the file will contain after the revert is applied.

    Under the "keep N turns" convention, ``target_turn = 0`` aggregates
    every tracker turn (discard everything); ``target_turn = N >= 1``
    aggregates tracker turns with ``turn_id >= target_turn + 1``.
    ``turn_id`` matches against tracker entries directly (NOT treated
    as an index into ``get_all_turns()``) — the two are kept in sync
    by the engine (``start_turn(self._turn_number)`` uses the same
    counter that names snapshot files and history turn markers), so a
    ``turn_id`` lookup is both correct and gap-safe.
    """
    all_turns = tracker.get_all_turns()
    if target_turn < 0 or not all_turns:
        return []

    first_turn_id = min(t.turn_id for t in all_turns) if target_turn == 0 else target_turn + 1
    forward = _build_cumulative_entries(tracker, first_turn_id, cwd, plan=plan)
    return [_invert_entry(e) for e in forward]


def _build_preview_state(
    tracker: MutationTracker,
    target_turn: int,
    cwd: str,
) -> tuple[list[DiffFileEntry], RollbackPlan | None]:
    """Build the expensive rollback entry and plan projection off-loop."""
    plan = plan_for_target(tracker, target_turn)
    if plan is None:
        return [], None
    entries = _entries_for_target(tracker, target_turn, cwd, plan=plan)
    return filter_and_dedupe_entries(entries), plan


class _HangingIndentVisual(Visual):
    """Render a fixed turn prefix beside a width-aware wrapped message."""

    def __init__(self, prefix: Content, message: Content) -> None:
        self._prefix = prefix
        self._message = message
        self._combined = prefix + message
        self._prefix_width = prefix.cell_length

    def get_optimal_width(self, rules: RulesMap, container_width: int) -> int:
        return self._combined.get_optimal_width(rules, container_width)

    def get_height(self, rules: RulesMap, width: int) -> int:
        if width <= self._prefix_width or not self._message:
            return self._combined.get_height(rules, width)
        return max(1, self._message.get_height(rules, width - self._prefix_width))

    def render_strips(
        self,
        width: int,
        height: int | None,
        style: Style,
        options: RenderOptions,
    ) -> list[Strip]:
        if width <= 0 or height == 0:
            return []
        if width <= self._prefix_width or not self._message:
            return self._combined.render_strips(width, height, style, options)

        message_width = width - self._prefix_width
        prefix_strips = self._prefix.render_strips(self._prefix_width, 1, style, options)
        message_strips = self._message.render_strips(message_width, height, style, options)
        if not prefix_strips or not message_strips:
            return self._combined.render_strips(width, height, style, options)

        indent = Strip.blank(self._prefix_width, style.rich_style)
        strips = [
            Strip.join([prefix_strips[0], message_strips[0]]),
            *(Strip.join([indent, message_strip]) for message_strip in message_strips[1:]),
        ]
        return strips if height is None else strips[:height]


class _TurnOptionText(Text):
    """Searchable Rich text whose Textual visual uses a hanging indent."""

    __slots__ = ("_message_text", "_prefix_text")

    def __init__(
        self,
        prefix: str,
        message: str,
        *,
        prefix_style: str = "",
        message_style: str = "dim",
    ) -> None:
        super().__init__()
        self._prefix_text = Text(prefix, style=prefix_style)
        self._message_text = Text(message, style=message_style)
        self.append(self._prefix_text)
        self.append(self._message_text)

    def visualize(self) -> Visual:
        """Build the width-aware visual while retaining ``Text.plain`` for search."""
        return _HangingIndentVisual(
            Content.from_rich_text(self._prefix_text),
            Content.from_rich_text(self._message_text),
        )


class _RangeNote(Static):
    """The range note: the whole sentence when it fits, else only the turns it discards."""

    def __init__(self) -> None:
        super().__init__("", id="rollback-range-note", markup=False)
        self._full = Text()
        self._short = Text()

    def show_note(self, full: str, short: str) -> None:
        self._full = Text(full)
        self._short = Text(short)
        self.refresh()

    def render(self) -> Text:
        width = self.content_size.width
        return self._full if width <= 0 or self._full.cell_len <= width else self._short


class _RollbackButton(Button):
    """Finish the choice before later input can change which files it covers."""

    BINDINGS: ClassVar[list] = [Binding("enter", "press", show=False, priority=True)]

    def press(self) -> Self:
        if self.is_disabled or not self.display or not self.is_attached:
            return self
        screen = self.screen
        if isinstance(screen, RollbackModal) and self.app.screen is screen:
            screen.accept_button(self)
        return self

    def show_press(self) -> None:
        # Keep Textual's pressed style without posting a second activation.
        self.disable_messages(Button.Pressed)
        super().press()


class _RevertCheckbox(Checkbox):
    """Apply bulk toggles in the same input order as individual tree clicks."""

    BINDINGS: ClassVar[list] = [Binding("enter", "toggle_button", show=False, priority=True)]

    def action_toggle_button(self) -> None:
        screen = self.screen
        if self.display and not self.is_disabled and isinstance(screen, RollbackModal) and not screen._finishing:
            self.toggle()


class _TurnOverlay(SelectOverlay):
    """Choose the highlighted turn before a later input can move focus or change files."""

    BINDINGS: ClassVar[list] = [
        Binding("up", "cursor_up", show=False, priority=True),
        Binding("down", "cursor_down", show=False, priority=True),
        Binding("home", "first", show=False, priority=True),
        Binding("end", "last", show=False, priority=True),
        Binding("pageup", "page_up", show=False, priority=True),
        Binding("pagedown", "page_down", show=False, priority=True),
        Binding("enter", "select", show=False, priority=True),
    ]

    def suppress_click(self) -> None:
        # Blur closes the menu. Suppress a second toggle on its header, but
        # preserve the press when another control took focus.
        down = self.app._mouse_down_widget
        if down is not None and self.parent in down.ancestors_with_self:
            super().suppress_click()

    def focus(self, scroll_visible: bool = True) -> Self:
        # A deferred focus change would route the next key to the closed picker.
        self.screen.set_focus(self, scroll_visible=scroll_visible)
        return self

    def action_select(self) -> None:
        picker = self.parent
        if isinstance(picker, _TurnPicker) and picker.expanded and self.highlighted is not None:
            picker._update_selection(self.UpdateSelection(self.highlighted))

    def _forward_event(self, event: events.Event) -> None:
        # Keep type-to-search ahead of priority Enter, including pasted key bursts.
        if isinstance(event, events.Key) and self._type_to_search and event.character and event.is_printable:
            self._search_reset_timer.reset()
            self._search_query += event.character
            if (match := self._find_search_match(self._search_query)) is not None:
                self.select(match)
            return
        if isinstance(event, events.Click):
            index = event.style.meta.get("option")
            if index is not None and 0 <= index < self.option_count and not self.is_disabled:
                self.highlighted = index
                self.action_select()
            return
        super()._forward_event(event)


class _TurnPicker(Select[int]):
    BINDINGS: ClassVar[list] = [Binding("enter,down,up", "show_overlay", show=False, priority=True)]

    def focus(self, scroll_visible: bool = True) -> Self:
        # Select._update_selection returns focus to the picker. Finish that
        # handoff before another Tab or click can move focus elsewhere.
        self.screen.set_focus(self, scroll_visible=scroll_visible)
        return self

    def compose(self) -> ComposeResult:
        yield SelectCurrent(self.prompt)
        yield _TurnOverlay(type_to_search=self._type_to_search).data_bind(compact=Select.compact)

    def check_action(self, action: str, parameters: tuple[object, ...]) -> bool | None:
        if action == "show_overlay":
            return not self.expanded
        return super().check_action(action, parameters)


class _RollbackContent(VerticalGroup):
    """Modal content composed with the shell.

    The turn picker and footer are cheap to build (constructor data
    only), so they render immediately; the diff area starts as a
    loading indicator occupying the same slot the "No file changes"
    placeholder uses, and :meth:`RollbackModal._render_diff_pane`
    replaces it once the preview projection is built off-loop.
    """

    def __init__(
        self,
        options: list[tuple[Text, int]],
        selected_turn: int,
        render_message: Callable[[MessageRef], str],
    ) -> None:
        super().__init__(classes="rollback-content")
        self._options = options
        self._selected_turn = selected_turn
        self._render_message = render_message

    def compose(self) -> ComposeResult:
        select = _TurnPicker(
            self._options,
            id="rollback-turn-select",
            value=self._selected_turn,
            allow_blank=False,
            prompt=self._render_message(_ROLLBACK_TO.bind()),
        )
        yield select
        with HorizontalGroup(id="rollback-range-line"):
            yield Static(_RANGE_NOTE_GLYPH, id="rollback-range-glyph", markup=False)
            yield _RangeNote()

        with VerticalGroup(id="rollback-diff-wrapper", disabled=True):
            yield ChrysLoadingIndicator(id="rollback-loading")

        with HorizontalGroup(id="rollback-buttons"):
            checkbox = _RevertCheckbox(
                self._render_message(_REVERT_FILE_CHANGES.bind(count=0)),
                value=True,
                id="revert-checkbox",
                disabled=True,
            )
            # Hidden until a preview with actual file changes mounts.
            checkbox.display = False
            yield checkbox
            yield Static("", id="rollback-buttons-spacer")
            yield _RollbackButton(
                self._render_message(ROLLBACK_TITLE.bind()),
                id="btn-rollback",
                variant="primary",
                flat=True,
                disabled=True,
            )
            yield _RollbackButton(
                self._render_message(_ROLLBACK_CLOSE.bind()), id="btn-close", variant="warning", flat=True
            )


class RollbackModal(BaseDialog[RollbackChoice | None]):
    """Compact modal for choosing a rollback target and action."""

    BINDINGS: ClassVar[list] = [
        # Deferred content can have no focus, so navigation belongs to the
        # screen. Tab must precede activation even when leaving an open menu.
        Binding("tab", "cycle_focus(1)", show=False, priority=True),
        Binding("shift+tab", "cycle_focus(-1)", show=False, priority=True),
        localized_binding("escape", "close", CLOSE_BINDING, priority=True),
        # ``space`` mirrors the full /diff screen: toggles split/unified
        # view for the file currently shown in the DiffView.
        localized_binding("space", "toggle_view", TOGGLE_VIEW_BINDING, priority=True),
        # ``x`` checks/unchecks the file (or folder) under the cursor in
        # the change-list tree, scoping which files are reverted when the
        # user confirms "& Revert Changes".
        localized_binding("x", "toggle_check", _CHECK_BINDING, priority=True),
    ]
    _CONTENT_ACTIONS: ClassVar[frozenset[str]] = frozenset({"toggle_view", "toggle_check"})

    CSS_PATH = "rollback_modal.tcss"

    def __init__(
        self,
        tracker: MutationTracker | None,
        available_turns: list[int],
        cwd: str,
        turn_prompts: dict[int, str] | None = None,
        current_turn: int | None = None,
        plan_augment: Callable[[RollbackPlan, str], RollbackPlan] | None = None,
        attribution_refresh: Callable[[], Awaitable[bool]] | None = None,
        load_state: Callable[[], Awaitable[RollbackModalState | None]] | None = None,
        locale_controller: LocaleController | None = None,
        initial_selection: int | None = None,
    ) -> None:
        """
        Args:
            tracker: Live mutation tracker to read turn diffs from.
            available_turns: ``target_turn`` values eligible for
                rollback under the "keep N turns" convention.
                Typically ``[0, 1, ..., N-1]`` where ``N`` is the
                current turn count.  ``0`` means "session start".
            cwd: Working directory for computing relative paths.
            turn_prompts: Optional ``{turn_number: user_prompt}`` keyed
                by history turn index (``1``-based).  Used to show a
                dimmed preview of each turn's user message in the
                picker.  Missing turns render without a preview.
            current_turn: Authoritative last turn, used for range labels.
                When omitted, falls back to max(available_turns) + 1.
            plan_augment: Optional cross-session peer check applied to
                the preview plan (``(plan, cwd) -> plan``), mirroring
                the engine's rollback-time augmentation so the modal
                stays plan-WYSIWYG.
            attribution_refresh: Optional peer reclassification hook
                (``() -> awaitable[changed]``, the engine's refresh
                path) run before each preview build.  A peer claim
                published after the modal opened can demote local rows
                (contested/foreign), reshaping the plan itself —
                ``plan_augment`` alone cannot surface that.
            load_state: Optional deferred engine projection.  When set,
                the modal paints only its loading shell, then awaits this
                callback and keeps the shell visible through preview
                preparation.  This is the production path for long
                sessions; direct tracker arguments remain useful for
                already-loaded callers and focused widget tests.
        """
        super().__init__()
        self._tracker = tracker
        self._blocked_by_missing_backup = False
        self._available_turns = sorted(available_turns)
        self._cwd = cwd
        self._plan_augment = plan_augment
        self._attribution_refresh = attribution_refresh
        self._projection_acquire: Callable[[], Awaitable[str]] | None = None
        self._projection_release: Callable[[str], None] | None = None
        self._turn_prompts = turn_prompts or {}
        self._current_turn = current_turn
        self._load_state = load_state
        self._locale_controller = locale_controller
        # An explicit entry keeps its target; otherwise discard only the latest turn.
        self._initial_selection = initial_selection
        self._selected_turn: int = initial_selection if initial_selection is not None else self._default_selection()
        self._pane: DiffPeriodPane | None = None
        self._pending_turn: int | None = None
        self._preview_press: _RollbackButton | _RevertCheckbox | None = None
        self._button_accepted = False
        self._content_loading = True
        self._content_ready = False
        self._preview_refreshing = False
        self._preview_failed = False

    def _render_message(self, reference: MessageRef) -> str:
        controller = self._locale_controller
        return format_message(reference) if controller is None else render_str(controller.localizer, reference)

    def compose(self) -> ComposeResult:
        # Production starts with a state-loading shell. Already-loaded
        # callers start one stage later with the Select/footer and a preview
        # spinner in the "No file changes" slot. Both remain compact until
        # a real diff expands the modal (``_set_empty_layout``).
        with VerticalGroup(id="rollback-container", classes="empty") as container:
            container.border_title = Text(self._render_message(ROLLBACK_TITLE.bind()))
            if self._load_state is None:
                yield _RollbackContent(self._build_turn_options(), self._selected_turn, self._render_message)
            else:
                with VerticalGroup(id="rollback-initial-loading-state"):
                    yield ChrysLoadingIndicator(id="rollback-loading")

    def on_mount(self) -> None:
        if not self._composed_live:
            return
        self._fit_small_window()
        if self._load_state is None:
            self._refresh_button_labels()
        self.call_after_refresh(self._start_initial_load)

    def on_resize(self, _event: events.Resize) -> None:
        self._fit_small_window()

    def _fit_small_window(self) -> None:
        self.set_class(self.size.width < 80 or self.size.height < 20, "compact")

    def _start_initial_load(self) -> None:
        self.run_worker(self._load_and_mount_content(), exclusive=True, group="rollback-modal-content")

    async def _load_and_mount_content(self) -> None:
        """Resolve state and preview while the first-painted loading shell remains."""
        deferred_content: _RollbackContent | None = None
        try:
            if self._load_state is not None:
                state = await self._load_state()
                if state is None:
                    self.notify(
                        self._render_message(_NO_ROLLBACK_SNAPSHOTS.bind()),
                        title=self._render_message(ROLLBACK_TITLE.bind()),
                        severity="warning",
                        timeout=3,
                        markup=False,
                    )
                    self._content_loading = False
                    self.dismiss_when_topmost(None)
                    return
                self._apply_loaded_state(state)
                deferred_content = _RollbackContent(
                    self._build_turn_options(),
                    self._selected_turn,
                    self._render_message,
                )
                deferred_content.display = False
                await self.query_one("#rollback-container", VerticalGroup).mount(deferred_content)
                self._refresh_button_labels()

            entries, plan = await self._load_preview_state_guarded()
            await self._render_diff_pane(entries, plan)
            if deferred_content is not None:
                await self._reveal_deferred_content(deferred_content)
            self._content_loading = False
            self.watch(
                self.query_one("#revert-checkbox", Checkbox), "value", self._on_revert_checkbox_changed, init=False
            )
            picker = self.query_one(Select)
            self.watch(picker, "expanded", self._sync_confirm_enabled, init=False)
            self._content_ready = True
            # Re-enables the rollback button and refreshes bindings.
            self._set_preview_refreshing(False)
            self.watch(picker, "value", self._on_turn_changed)
        except RollbackLoadCancelled:
            self._content_loading = False
            self.dismiss_when_topmost(None)
        except Exception as exc:
            self._content_ready = False
            try:
                await self._show_load_error(exc)
                if deferred_content is not None:
                    await self._reveal_deferred_content(deferred_content)
            finally:
                self._content_loading = False
                self._preview_refreshing = False
                with suppress(Exception):
                    self.refresh_bindings()

    def _apply_loaded_state(self, state: RollbackModalState) -> None:
        """Install one immutable-value engine projection for preview rendering."""
        self._tracker = state.tracker
        self._available_turns = sorted(state.available_turns)
        self._turn_prompts = state.turn_prompts
        self._current_turn = state.current_turn
        self._cwd = state.workspace_cwd
        self._plan_augment = state.plan_augment
        self._attribution_refresh = state.attribution_refresh
        self._projection_acquire = state.projection_acquire
        self._projection_release = state.projection_release
        if self._initial_selection is not None:
            if self._initial_selection not in self._available_turns:
                raise RollbackLoadCancelled
            self._selected_turn = self._initial_selection
        else:
            self._selected_turn = self._default_selection()

    def _default_selection(self) -> int:
        if not self._available_turns:
            return 0
        return self._available_turns[-1]

    async def _reveal_deferred_content(self, content: _RollbackContent) -> None:
        """Swap fully prepared content for the initial indicator in one event-loop turn."""
        content.display = True
        loading_states = list(self.query("#rollback-initial-loading-state"))
        if loading_states:
            await remove_shielded(loading_states[0])

    async def _show_load_error(self, exc: Exception) -> None:
        """Replace the preview slot with a recoverable, fail-closed error state."""
        if not self.is_attached:
            return
        with suppress(Exception):
            self.query_one("#btn-rollback", Button).disabled = True
        # An initial failure leaves no preview worker to follow a new turn.
        # Changing focus may itself trigger the failing binding refresh.
        with suppress(Exception):
            picker = self.query_one(Select)
            picker.value = self._selected_turn
            picker.disabled = True
        with suppress(Exception):
            self._set_preview_refreshing(False)
        self._set_revert_checkbox_visible(False)
        self._set_empty_layout(True)
        message = Static(
            Text(self._render_message(_LOAD_PREVIEW_ERROR.bind(detail=DisplayBlock(str(exc))))),
            id="rollback-load-error",
        )
        wrappers = list(self.query("#rollback-diff-wrapper"))
        if wrappers:
            with suppress(Exception):
                wrapper = wrappers[0]
                await remove_children_shielded(wrapper)
                await wrapper.mount(message)
            return
        # State projection itself failed, before the Select/footer could
        # be built. Keep the modal recoverable by replacing the initial
        # spinner with an error and a normal close affordance.
        with suppress(Exception):
            loading_state = self.query_one("#rollback-initial-loading-state", VerticalGroup)
            await remove_children_shielded(loading_state)
            await loading_state.mount(
                message,
                _RollbackButton(
                    self._render_message(_ROLLBACK_CLOSE.bind()),
                    id="btn-close",
                    variant="warning",
                    flat=True,
                ),
            )

    _PROMPT_PREVIEW_MAX = 160

    def _build_turn_options(self) -> list[tuple[Text, int]]:
        """Label the first removed turn; keep the engine's last-kept-turn values."""
        return [(self._format_keep_entry(target), target) for target in sorted(self._available_turns, reverse=True)]

    def _format_keep_entry(self, kept: int) -> Text:
        turn = kept + 1
        preview = self._clip_preview(self._turn_prompts.get(turn, ""))
        if preview:
            return _TurnOptionText(self._render_message(_TURN_PREVIEW.bind(turn=turn)), preview)
        return Text(self._render_message(_TURN.bind(turn=turn)))

    def _undo_range(self) -> tuple[int, int]:
        latest = self._current_turn if self._current_turn is not None else max(self._available_turns, default=0) + 1
        target = self._pending_turn if self._pending_turn is not None else self._selected_turn
        return target + 1, latest

    def _refresh_range_note(self, *, restore_files: bool) -> None:
        first, last = self._undo_range()
        label = self._render_message(
            _DISCARD_TURN.bind(turn=first) if first == last else _DISCARD_AFTER_TURN.bind(first=first, last=last)
        )
        full = label
        if self._pane is not None and self._pending_turn is None:
            reference = (
                _RANGE_RESTORE.bind(range=label, turn=first) if restore_files else _RANGE_KEEP_FILES.bind(range=label)
            )
            full = self._render_message(reference)
        self.query_one("#rollback-range-note", _RangeNote).show_note(full, short=label)

    def _clip_preview(self, raw: str) -> str:
        """Collapse whitespace + truncate to :attr:`_PROMPT_PREVIEW_MAX`."""
        preview = " ".join(raw.split()).strip()
        if len(preview) > self._PROMPT_PREVIEW_MAX:
            preview = preview[: self._PROMPT_PREVIEW_MAX - 1] + "…"
        return preview

    async def _load_preview_state(self) -> tuple[list[DiffFileEntry], RollbackPlan | None]:
        """Refresh attribution and build the selected preview without touching the DOM."""
        if self._attribution_refresh is not None:
            # Peer claims published after the modal opened can demote
            # local rows (contested/foreign), reshaping the plan the
            # entries below are built from — reclassify BEFORE reading
            # the tracker, matching the engine's execution-time order
            # (reclassify → build plan → augment).  This is the ENGINE
            # refresh (persists on change); cheap when nothing changed;
            # failures fall back to the stale view, which the engine
            # re-checks destructively anyway.
            try:
                await self._attribution_refresh()
            except Exception:
                logger.debug("Rollback preview attribution refresh failed", exc_info=True)
        tracker = self._tracker
        if tracker is None:
            raise RuntimeError("rollback state was not loaded")
        entries, plan = await asyncio.to_thread(_build_preview_state, tracker, self._selected_turn, self._cwd)
        # Paths the plan dropped (non-restorable, move-poisoned, foreign,
        # …) are surfaced as a non-checkable note, never silently.
        if plan is not None and self._plan_augment is not None:
            # Same peer check the engine runs at execution time
            # (PEER_MODIFIED_SINCE) — the preview must not offer files
            # the backend will then exclude.  Registry I/O failures
            # leave the un-augmented plan; the engine re-checks anyway.
            # Executor hop: augmentation scans and reads peer registry
            # files — like every engine-side call of the same method,
            # that I/O must not run on the UI event loop.
            try:
                plan = await asyncio.to_thread(self._plan_augment, plan, self._cwd)
            except Exception:
                logger.debug("Rollback preview peer augmentation failed", exc_info=True)
            else:
                # ``entries`` intersected the UN-augmented plan (inside
                # ``_entries_for_target``); drop what the peer check just
                # excluded so the tree matches the plan.
                excluded_paths = {path for path, _reason in plan.exclusions}
                entries = [e for e in entries if e.path not in excluded_paths]
        return entries, plan

    async def _load_preview_state_guarded(self) -> tuple[list[DiffFileEntry], RollbackPlan | None]:
        """Build one preview while backend prompt admission remains fenced."""
        acquire = self._projection_acquire
        release = self._projection_release
        if acquire is None or release is None:
            return await self._load_preview_state()

        owner = await acquire()
        projection_task = asyncio.create_task(self._load_preview_state())
        release_deferred = False
        try:
            return await asyncio.shield(projection_task)
        except asyncio.CancelledError:
            release_deferred = True

            def _finish_background_projection(
                task: asyncio.Task[tuple[list[DiffFileEntry], RollbackPlan | None]],
            ) -> None:
                try:
                    task.result()
                except asyncio.CancelledError:
                    pass
                except Exception:
                    logger.debug("Cancelled rollback preview projection failed", exc_info=True)
                finally:
                    release(owner)

            projection_task.add_done_callback(_finish_background_projection)
            raise
        finally:
            if not release_deferred:
                release(owner)

    async def _refresh_diff_pane(self) -> None:
        """One worker owns the active target, including across projection awaits.

        New requests overwrite just the pending slot. Even a round trip back
        to the active turn invalidates the in-flight result.
        """
        try:
            while self._pending_turn is not None and not self._finishing:
                self._selected_turn = self._pending_turn
                self._pending_turn = None
                self._preview_failed = False
                try:
                    entries, plan = await self._load_preview_state_guarded()
                    if self._pending_turn is not None or self._finishing:
                        continue
                    await self._render_diff_pane(entries, plan)
                    if self._pending_turn is None and not self._finishing:
                        await self.wait_for_refresh()
                except RollbackLoadCancelled:
                    self.dismiss_when_topmost(None)
                    return
                except Exception as exc:
                    if self._pending_turn is not None or self._finishing:
                        continue
                    self._preview_failed = True
                    logger.warning("Rollback preview refresh failed", exc_info=True)
                    await self._show_preview_error(exc)
        except asyncio.CancelledError:
            self._preview_failed = True
            raise
        finally:
            self._set_preview_refreshing(False)

    async def _show_preview_error(self, exc: Exception) -> None:
        """Replace any prior projection with a non-destructive error state."""
        self._pane = None
        self._blocked_by_missing_backup = False
        self._set_revert_checkbox_visible(False)
        self._set_empty_layout(True)
        try:
            self._refresh_button_labels()
            wrapper = self.query_one("#rollback-diff-wrapper", VerticalGroup)
            await remove_children_shielded(wrapper)
            await wrapper.mount(
                Static(
                    Text(self._render_message(_REFRESH_PREVIEW_ERROR.bind(detail=DisplayBlock(str(exc))))),
                    id="rollback-preview-error",
                )
            )
        except Exception:
            # The safety state is the cleared pane + failed flag.  Keep those
            # authoritative even if teardown races removal of the wrapper.
            logger.debug("Unable to render rollback preview error", exc_info=True)

    async def _render_diff_pane(self, entries: list[DiffFileEntry], plan: RollbackPlan | None) -> None:
        """Replace preview widgets from an already-computed entry/plan projection."""
        wrapper = self.query_one("#rollback-diff-wrapper", VerticalGroup)
        # Drop the old pane reference before yielding so a queued confirm
        # can never act on a preview that is being replaced.
        self._pane = None
        await remove_children_shielded(wrapper)
        self._blocked_by_missing_backup = plan is not None and plan.blocked_by_missing_backup
        self._refresh_button_labels()
        has_changes = bool(entries) and not self._blocked_by_missing_backup
        exclusions = plan.exclusions if plan is not None else []
        warnings = plan.warnings if plan is not None else []
        # The revert checkbox has nothing to gate when there are no
        # file changes at all.  Hide it (rather than disable it) so
        # the footer collapses to a "Discard / Cancel" pair.
        self._set_revert_checkbox_visible(has_changes)
        # Collapse the modal to content height when there is no diff
        # to show — the big 90% overlay feels empty otherwise.  A CSS
        # class on the container drives the layout swap (see
        # ``#rollback-container.empty`` in the .tcss); the class stays
        # absent while a diff is mounted so the container returns to
        # its full 90%.
        self._set_empty_layout(not has_changes)
        if not has_changes:
            widgets: list[Static] = [
                Static(Text(self._render_message(_BACKUP_REMOVED_NOTE.bind())), id="rollback-backup-removed-note")
                if self._blocked_by_missing_backup
                else Static(Text(self._render_message(_NO_FILE_CHANGES.bind())), id="rollback-diff-placeholder")
            ]
            if warnings:
                widgets.append(
                    Static(Text(_warning_note_text(warnings, self._locale_controller)), id="rollback-warnings-note")
                )
            if exclusions:
                # Text() so paths like ``a[bad].py`` render literally
                # instead of being parsed as Textual markup.
                widgets.append(
                    Static(
                        Text(_exclusion_note_text(exclusions, self._cwd, self._locale_controller)),
                        id="rollback-exclusions-note",
                    )
                )
            await wrapper.mount(*widgets)
            self._sync_revert_checkbox()
            return
        # ``checkable=True`` renders [x]/[ ] prefixes on every tree
        # entry.  Defaults to all-checked; rebuilding the pane on turn
        # change (this method re-runs for every Select change) resets
        # the selection — satisfies "change turn → re-check everything".
        pane = DiffPeriodPane(
            entries,
            checkable=True,
            on_selection_changed=self._on_preview_selection_changed,
            lazy=True,
            column_titles=(self._render_message(_NOW.bind()), self._render_message(_AFTER_UNDO.bind())),
        )
        widgets_with_pane: list[Static | DiffPeriodPane] = [pane]
        if warnings:
            # The destructive confirm must not be the first place the
            # user learns a peer is mid-command — surface the advisory
            # BEFORE the buttons, next to the exclusion note.
            widgets_with_pane.append(
                Static(Text(_warning_note_text(warnings, self._locale_controller)), id="rollback-warnings-note")
            )
        if exclusions:
            widgets_with_pane.append(
                Static(
                    Text(_exclusion_note_text(exclusions, self._cwd, self._locale_controller)),
                    id="rollback-exclusions-note",
                )
            )
        await wrapper.mount(*widgets_with_pane)
        await pane.ensure_initialized()
        self._pane = pane
        self._sync_revert_checkbox()

    def _set_preview_refreshing(self, refreshing: bool) -> None:
        """Disable destructive/preview actions while a turn projection is rebuilt."""
        if self._finishing or not self._composed_live:
            return
        if refreshing:
            self._preview_press = None
        self._preview_refreshing = refreshing
        for widget in self.query("#rollback-diff-wrapper, #revert-checkbox"):
            widget.disabled = refreshing
        self._sync_confirm_enabled()
        if self._content_ready:
            self.refresh_bindings()

    @property
    def _can_confirm(self) -> bool:
        if self._finishing or not self._preview_ready:
            return False
        picker = self.query_one(Select)
        return not picker.expanded and picker.value == self._selected_turn

    def _sync_confirm_enabled(self) -> None:
        # Opening the picker precedes both the option click and the value change.
        if self._composed_live and not self._finishing:
            self.query_one("#btn-rollback", Button).disabled = not self._can_confirm

    def _set_revert_checkbox_visible(self, visible: bool) -> None:
        """Toggle visibility of the footer revert checkbox."""
        try:
            cb = self.query_one("#revert-checkbox", Checkbox)
        except Exception:
            return
        cb.display = visible

    def _set_empty_layout(self, empty: bool) -> None:
        """Add/remove the ``empty`` class on the container.

        Drives the height collapse/expand in the .tcss: the class
        swaps ``height: 90%`` for ``height: auto`` on the container
        and its wrapper children, so the modal shrinks to just the
        Select + placeholder + button row while loading and when
        there are no changes to revert.  The container composes with
        the class already set; the first mounted diff flips it off so
        a turn with changes gets the full overlay.
        """
        try:
            container = self.query_one("#rollback-container", VerticalGroup)
        except Exception:
            return
        container.set_class(empty, "empty")

    def _on_preview_selection_changed(self) -> None:
        if self._preview_ready and not self._finishing:
            self._sync_revert_checkbox()

    def _sync_revert_checkbox(self) -> None:
        """Reflect the tree selection without triggering a select-all action."""
        cb = self.query_one("#revert-checkbox", Checkbox)
        selected = len(self._pane.selected_paths()) if self._pane is not None else 0
        cb.label = self._render_message(_REVERT_FILE_CHANGES.bind(count=selected))
        with cb.prevent(Checkbox.Changed):
            cb.value = selected > 0
        self._refresh_range_note(restore_files=selected > 0)

    def _refresh_button_labels(self) -> None:
        first, last = self._undo_range()
        reference = (
            _DISCARD_CONVERSATION_ONLY.bind()
            if self._blocked_by_missing_backup and self._pending_turn is None
            else _DISCARD_ALL.bind()
            if first == 1
            else _DISCARD_TURN.bind(turn=first)
            if first == last
            else _DISCARD_AFTER_TURN.bind(first=first, last=last)
        )
        self.query_one("#btn-rollback", Button).label = self._render_message(reference)

    def _on_turn_changed(self, new_turn: int) -> None:
        """The non-blank picker only offers valid engine targets."""
        if self._finishing:
            return
        if not self._preview_refreshing and new_turn == self._selected_turn:
            return
        self._pending_turn = new_turn
        self._refresh_button_labels()
        self._refresh_range_note(restore_files=False)
        if self._preview_refreshing:
            return
        self._set_preview_refreshing(True)
        self.run_worker(self._refresh_diff_pane(), group="rollback-modal-content")

    @property
    def _finishing(self) -> bool:
        """A button owns the pressed frame, or Escape/backdrop already dismissed the dialog."""
        return self._button_accepted or self.dismiss_requested

    @property
    def _preview_ready(self) -> bool:
        return self._content_ready and not self._preview_refreshing and not self._preview_failed

    def accept_button(self, button: _RollbackButton) -> None:
        """Freeze the first choice now, then dismiss after the native pressed frame."""
        if self._finishing:
            return
        choice: RollbackChoice | None = None
        if button.id == "btn-rollback":
            if not self._can_confirm:
                return
            paths = self._pane.selected_paths() if self._pane is not None else []
            restore = bool(paths) and not self._blocked_by_missing_backup
            choice = (self._selected_turn, restore, paths if restore else None)

        self._button_accepted = True
        button.show_press()
        # Queue the button region before the callback, even if the button has not gone idle yet.
        self.refresh(button.region)
        if not self.call_after_refresh(self.dismiss_when_topmost, choice):
            self.dismiss_when_topmost(choice)

    def _forward_event(self, event: events.Event) -> None:
        # Keep the preview that is about to be painted consistent with the frozen choice.
        if self._finishing and isinstance(event, events.MouseEvent):
            return
        if isinstance(event, events.MouseDown) and event.button == 1:
            # Footer widgets survive preview replacement. A press may only
            # finish on the preview it started on, even for a round trip.
            self._preview_press = None
            with suppress(NoWidget):
                pressed, _ = self.get_widget_at(event.screen_x, event.screen_y)
                if isinstance(pressed, (_RollbackButton, _RevertCheckbox)) and not pressed.is_disabled:
                    self._preview_press = pressed
        if isinstance(event, events.Click) and self.app.mouse_captured is None:
            # Right-click copy runs on MouseDown. Its subsequent Click and
            # middle clicks must never change the turn or files to restore.
            if event.button != 1:
                return
            target = event.widget
            if isinstance(target, SelectCurrent) or (target is not None and isinstance(target.parent, SelectCurrent)):
                picker = self.query_one(_TurnPicker)
                if not picker.is_disabled:
                    picker.expanded = not picker.expanded
                return
            if target is self:
                self.on_click(event)
                return
            if isinstance(target, _RollbackButton):
                if target.id == "btn-close" or self._preview_press is target:
                    target.press()
                return
            if isinstance(target, _RevertCheckbox):
                if self._preview_press is target:
                    target.action_toggle_button()
                return
        super()._forward_event(event)

    def _allow_click_outside_dismiss(self) -> bool:
        return not self._finishing and super()._allow_click_outside_dismiss()

    def _on_revert_checkbox_changed(self, checked: bool) -> None:
        """Apply a user toggle to the current pane before a turn change can replace it."""
        pane = self._pane
        if self._finishing or pane is None or self._preview_refreshing or bool(pane.selected_paths()) == checked:
            return
        pane.set_all_checked(checked)

    def check_action(self, action: str, parameters: tuple[object, ...]) -> bool | None:
        """Hide and disable preview actions until interactive content is ready."""
        if action in self._CONTENT_ACTIONS and not self._preview_ready:
            return False
        return super().check_action(action, parameters)

    def _before_dismiss(self, _result: object | None = None) -> None:
        """Cancel initial and subsequent previews on every dismissal path."""
        if (self._content_loading or self._preview_refreshing) and self.is_attached:
            self.workers.cancel_group(self, "rollback-modal-content")
        super()._before_dismiss(_result)

    def action_cycle_focus(self, direction: int) -> None:
        if self._finishing:
            return
        if direction < 0:
            self.focus_previous()
        else:
            self.focus_next()

    def action_close(self) -> None:
        if not self._finishing:
            self.dismiss(None)

    def action_toggle_view(self) -> None:
        """Space binding — delegate split/unified toggle to the pane."""
        if not self._finishing and self._preview_ready and self._pane is not None:
            self._pane.toggle_view()

    def action_toggle_check(self) -> None:
        """X binding — toggle the check state of the cursor node.

        Operates on whichever ``Tree`` inside the pane currently has
        focus.  Folder cursor → cascades to every descendant leaf
        (fully-checked folders flip to unchecked, otherwise everything
        flips on) per the common tri-state convention.
        """
        if self._finishing or not self._preview_ready or self._pane is None:
            return
        focused = self.focused
        if not isinstance(focused, Tree):
            return
        node = focused.cursor_node
        if node is None:
            return
        self._pane.toggle_check_node(node)
