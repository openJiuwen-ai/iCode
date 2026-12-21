# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Discard dialog with a first-removed-turn picker and current → restored file preview.

Select values remain engine targets: a displayed turn N has target N-1.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from dataclasses import dataclass, field, replace
from functools import partial
from typing import TYPE_CHECKING, ClassVar, Protocol, Self

from rich.text import Text
from textual import events, on
from textual.actions import SkipAction
from textual.binding import Binding
from textual.containers import HorizontalGroup, VerticalGroup, VerticalScroll
from textual.content import Content
from textual.css.query import NoMatches
from textual.strip import Strip
from textual.visual import Visual
from textual.widgets import Button, Static, Tree
from textual.widgets._select import SelectCurrent, SelectOverlay

from chrys.app.tui.binding_display import CLOSE_BINDING, TOGGLE_VIEW_BINDING, localized_binding
from chrys.app.tui.i18n import render_str
from chrys.app.tui.screens.dialogs.base import BaseDialog, RollbackDecisionDialog, dismiss_rollback_layer
from chrys.app.tui.screens.diff.screen import CheckableTree, DiffPeriodPane
from chrys.app.tui.util.diff_entries import CONTENT_OMITTED_BACKUP_REMOVED, DiffFileEntry
from chrys.app.tui.util.diff_labels import filter_and_dedupe_entries
from chrys.app.tui.util.mutation_sources import merge_mutation_source as _merge_source
from chrys.app.tui.util.removal import remove_children_shielded, remove_shielded
from chrys.app.tui.widgets import Checkbox, ChrysLoadingIndicator, Select
from chrys.foundation.i18n import DisplayBlock, DisplayPath, DisplaySequence, MessageRef, msg
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.platform.paths import display_relpath
from chrys.service.mutations.types import (
    ROLLBACK_DETECTION_INCOMPLETE,
    ROLLBACK_WARNING_NOTE,
    EntryTypeChange,
    FileHashDiff,
    MutationOp,
    MutationProvenance,
    RollbackExclusionReason,
    RollbackFileWarning,
    exclusion_reason_label,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from rich.style import Style as RichStyle
    from textual.app import ComposeResult
    from textual.await_complete import AwaitComplete
    from textual.css.styles import RulesMap
    from textual.geometry import Offset
    from textual.style import Style
    from textual.visual import RenderOptions
    from textual.widget import Widget
    from textual.widgets.tree import TreeNode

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
_FILES_EXCLUDED_NOTE = msg("tui.rollback.files_excluded_note", fallback="Leaving {paths} unchanged ({reason})")
_KEEP_BACKUPS = msg("tui.rollback.keep_backups", fallback="Save file copies")
_FILES_STAY = msg("tui.rollback.files_stay", fallback="{paths} will stay unchanged.")
_MOVE_NOTE = msg("tui.rollback.move_note", fallback="Some related files aren't checked.")
_CHECK_SOURCE = msg("tui.rollback.check_source", fallback="To undo this change, also check {source}.")
_REVERT_FILE_CHANGES = msg(
    "tui.rollback.revert_file_changes",
    fallback="Also restore {count} file",
    plural_fallback="Also restore {count} files",
)
_RESTORE_ALL = msg("tui.rollback.restore_all", fallback="Also restore all files")
_ROLLBACK_TO = msg("tui.rollback.picker.prompt", fallback="Discard starting from")
_ROLLBACK_CLOSE = msg("tui.rollback.button.close", fallback="Cancel")
_NO_FILE_CHANGES = msg("tui.rollback.no_file_changes", fallback="No files to restore.")
_DISCARD_CONVERSATION_ONLY = msg("tui.rollback.button.conversation_only", fallback="Discard chat only")
_BACKUP_REMOVED_NOTE = msg(
    "tui.rollback.backup_removed_note",
    fallback=("Backups unavailable. Discarding keeps files unchanged; these turns can no longer restore files."),
)
_DISCARD_RESTORE = msg("tui.rollback.button.restore", fallback="Discard & restore")
_DISCARD_SAVE = msg("tui.rollback.button.save", fallback="Discard & save copies")
_DISCARD_AFTER_TURN = msg("tui.rollback.button.discard_after_turn", fallback="Discard turns {first}–{last}")  # noqa: RUF001
_DISCARD_TURN = msg("tui.rollback.button.discard_turn", fallback="Discard turn {turn}")
_TURN = msg("tui.rollback.picker.turn", fallback="Turn {turn}")
_TURN_PREVIEW = msg("tui.rollback.picker.turn_preview", fallback="Turn {turn} — ")
_RANGE_RESTORE = msg(
    "tui.rollback.range.restore",
    fallback="{range}, restore {count} file",
    plural_fallback="{range}, restore {count} files",
)
_RANGE_KEEP_FILES = msg("tui.rollback.range.keep_files", fallback="{range}, files stay as they are")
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
_PARTIAL_SCAN = msg("tui.rollback.partial_scan", fallback="Backup limit reached. Some files may be skipped in {paths}.")
_MORE_EXCLUSIONS = msg("tui.rollback.exclusions.more", fallback="+{extra_count} more")


# Dismissal payload: ``(target_turn, revert_changes, selected_paths | None)``
# — or ``None`` on close/cancel.  ``selected_paths`` is ``None`` when the
# user pressed the plain rollback button (no file revert) and a concrete
# list of absolute paths when they pressed "& Revert Changes".  An empty
# list means the user un-checked everything before confirming — still a
# valid outcome (turns are still popped) and treated as "revert nothing".
# A fourth item pins backups offered for excluded files. They
# remain recovery-only even if the file becomes eligible before confirm.
RollbackChoice = tuple[int, bool, list[str] | None] | tuple[int, bool, list[str], tuple[str, ...]]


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

    def dismiss(self, result: object | None = None) -> AwaitComplete:
        return dismiss_rollback_layer(self, super().dismiss, result)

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
            if m.provenance is MutationProvenance.FOREIGN or m.proves_no_change:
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
                # A later interrupted file tool may have observed another
                # version. Use the same shell endpoint the plan will verify.
                endpoint = plan.endpoints.get(entry)
                if endpoint is not None:
                    after, skip, link = endpoint.digest, endpoint.skip, endpoint.is_symlink
                elif entry in result and m.endpoints_match:
                    # An interrupted edit may have only observed a temporary
                    # version. Keep the prior change for the live comparison.
                    continue
                elif entry == path:
                    after, skip, link = m.after_hash, m.after_skip, m.after_symlink
                else:
                    after, skip, link = None, None, False
                diff_type = EntryTypeChange if link is not None and snap.is_symlink != link else FileHashDiff
                result[entry] = diff_type(
                    before=snap.content_hash if snap.existed else None,
                    before_skip=snap.skip_reason,
                    after=after,
                    after_skip=skip,
                )

    filtered = {path: diff for path, diff in result.items() if not diff.is_net_zero}
    if not filtered:
        return []

    detector = EncodingDetector()
    store = tracker.store
    entries: list[DiffFileEntry] = []
    for file_path, diff in filtered.items():
        if file_path in plan.endpoints or plan.blocked_by_missing_backup:
            after_bytes = store.read_blob(diff.after) if diff.after else None
        else:
            # File tools restore the selected snapshot even if the user
            # edited the file afterwards. Show what would be overwritten.
            snap = plan_snaps[file_path]
            live, after_bytes = store.preview_file(snap)
            kind = EntryTypeChange if live.is_symlink != snap.is_symlink else FileHashDiff
            diff = kind(
                before=diff.before, before_skip=diff.before_skip, after=live.content_hash, after_skip=live.skip_reason
            )
            if diff.is_net_zero:
                continue
        before_bytes = store.read_blob(diff.before) if diff.before else None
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
    """Group skipped names by reason. A partial scan is not a promise to leave every child untouched."""

    def render(reference: MessageRef) -> str:
        return (
            format_message(reference)
            if locale_controller is None
            else render_str(locale_controller.localizer, reference)
        )

    groups: dict[RollbackExclusionReason, list[DisplayPath]] = {}
    for path, reason in exclusions[:_EXCLUSION_NOTE_MAX_PATHS]:
        groups.setdefault(reason, []).append(DisplayPath(display_relpath(path, cwd)))
    lines = []
    for reason, paths in groups.items():
        label = exclusion_reason_label(reason)
        names = DisplaySequence(paths)
        if reason is RollbackExclusionReason.BACKUP_LIMIT:
            lines.append(render(_PARTIAL_SCAN.bind(paths=names)))
        else:
            lines.append(render(_FILES_EXCLUDED_NOTE.bind(paths=names, reason=label)))
    if len(exclusions) > _EXCLUSION_NOTE_MAX_PATHS:
        lines.append(render(_MORE_EXCLUSIONS.bind(extra_count=len(exclusions) - _EXCLUSION_NOTE_MAX_PATHS)))
    return "\n".join(lines)


def _warning_note_text(
    warnings: list[RollbackWarning],
    locale_controller: LocaleController | None = None,
) -> str:
    """Advisory peer warnings for the modal note section.

    Deduped by message: the coordinator dedupes per peer session, so two
    active peers yield two identical strings — one line suffices.
    """
    unique = dict.fromkeys(w.message for w in warnings)
    references = (
        ROLLBACK_DETECTION_INCOMPLETE.bind()
        if message is RollbackFileWarning.DETECTION_INCOMPLETE
        else ROLLBACK_WARNING_NOTE.bind(message=str(message))
        for message in unique
    )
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
    plan_augment: Callable[[RollbackPlan, str], RollbackPlan] | None = None,
) -> tuple[list[DiffFileEntry], RollbackPlan | None]:
    """Build the expensive rollback entry and plan projection off-loop."""
    plan = plan_for_target(tracker, target_turn)
    if plan is None:
        return [], None
    # As in the engine, resolve peer claims before deciding which
    # remaining files need a recovery copy instead of a workspace write.
    if plan_augment is not None:
        try:
            plan = plan_augment(plan, cwd)
        except Exception:
            logger.debug("Rollback preview peer augmentation failed", exc_info=True)
    plan = tracker.preview_rollback(plan, hide_matched=True)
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


class _TurnOptions(SelectOverlay):
    """Keep native search and native navigation on the same message pump."""

    _previous_width: int | None = None

    def reset_for_open(self, opened: object) -> None:
        """Drop uncommitted input queued before this opening, after it drains."""
        picker = self.parent
        if not isinstance(picker, _TurnPicker) or not self.is_attached or not picker.is_attached:
            return
        if not picker.expanded or picker._menu_open is not opened:
            return
        self._search_query = ""
        if picker.value is picker.NULL:
            self.select(None)
            return
        for index, (_prompt, value) in enumerate(picker._options):
            if value == picker.value:
                self.select(index)
                break

    def focus(self, scroll_visible: bool = True) -> Self:
        self._previous_width = self.scrollable_content_region.width
        self.screen.set_focus(self, scroll_visible=scroll_visible)
        return self

    async def handle_key(self, event: events.Key) -> bool:
        # As in EnhancedTextArea, run the focused widget's own bindings
        # before a later character or Enter overtakes them on bubble.
        if event.key in ("pageup", "pagedown") and self._previous_width is not None:
            # A hidden overlay retains its last size. Its Resize message
            # can be behind this key, even after the new layout has run.
            self.screen.refresh(layout=True)
            await self.screen.wait_for_refresh()
            if not self.scrollable_content_region or self.screen.focused is not self:
                event.stop()
                return True
            if self._previous_width != self.scrollable_content_region.width:
                self._clear_caches()
            self._previous_width = None
        for binding in self._bindings.key_to_bindings.get(event.key, ()):
            if not binding.priority and await self.app.run_action(binding.action, self):
                event.stop()
                return True
        return await super().handle_key(event)

    def action_select(self) -> None:
        picker = self.parent
        if isinstance(picker, _TurnPicker) and picker.expanded and self.highlighted is not None:
            picker._update_selection(self.UpdateSelection(self.highlighted))


class _TurnPicker(Select[int]):
    BINDINGS: ClassVar[list] = [Binding("enter,up,down", "open_turns", show=False, priority=True)]
    _menu_open: object | None = None

    def compose(self) -> ComposeResult:
        yield SelectCurrent(self.prompt)
        yield _TurnOptions(type_to_search=self._type_to_search).data_bind(compact=Select.compact)

    def watch_expanded(self, expanded: bool) -> None:
        # The native watcher focuses and highlights the committed value first.
        # Queue a reset behind older overlay input, before later keys arrive.
        if not expanded:
            self._menu_open = None
            return
        opened = self._menu_open = object()
        if not self.is_attached:
            return
        try:
            overlay = self.query_one(_TurnOptions)
        except NoMatches:
            return
        overlay.call_later(overlay.reset_for_open, opened)

    def focus(self, scroll_visible: bool = True) -> Self:
        self.screen.set_focus(self, scroll_visible=scroll_visible)
        return self

    def action_open_turns(self) -> None:
        if self.screen.focused is not self:
            raise SkipAction
        self.action_show_overlay()

    def check_action(self, action: str, parameters: tuple[object, ...]) -> bool | None:
        # Space belongs to the preview, including while it is disabled.
        # Only open_turns should open this picker from the keyboard.
        if action == "show_overlay":
            return False
        return super().check_action(action, parameters)

    @on(SelectOverlay.Dismiss)
    def _ignore_stale_blur(self, event: SelectOverlay.Dismiss) -> None:
        if event.lost_focus and self.screen.focused is self.query_one(_TurnOptions):
            event.prevent_default()
            event.stop()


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

        with VerticalGroup(id="rollback-diff-wrapper"):
            yield ChrysLoadingIndicator(id="rollback-loading")

        with HorizontalGroup(id="rollback-buttons"):
            checkbox = Checkbox(
                self._render_message(_REVERT_FILE_CHANGES.bind(count=0)),
                value=True,
                id="revert-checkbox",
            )
            # Hidden until a preview with actual file changes mounts.
            checkbox.display = False
            yield checkbox
            yield Static("", id="rollback-buttons-spacer")
            yield Button(
                self._render_message(ROLLBACK_TITLE.bind()),
                id="btn-rollback",
                variant="primary",
                flat=True,
                disabled=True,
            )
            yield Button(self._render_message(_ROLLBACK_CLOSE.bind()), id="btn-close", variant="warning", flat=True)


@dataclass
class _PreviewUpdate:
    """A file may need I/O. A split change only replaces already prepared columns."""

    preparing: bool
    toggle: bool = False
    started: bool = False
    hit: Offset | None = None
    ready: asyncio.Event = field(default_factory=asyncio.Event)


@dataclass
class _FileTraversal:
    """The first move depends on a file that has not mounted yet."""

    anchor: Widget | None
    pane: DiffPeriodPane | None = None
    activated: bool = False
    last: object | None = None
    handoff: bool = False


class _RollbackPane(DiffPeriodPane):
    """Receive navigation on the file's own pump while its focus target is unknown."""

    def check_consume_key(self, key: str, character: str | None) -> bool:
        # After an activation a printable key may belong to Select's search.
        modal = self.screen
        return (
            isinstance(modal, RollbackModal)
            and modal.focused is self
            and modal._activation_pending
            and character is not None
            and character.isprintable()
        )

    async def handle_key(self, event: events.Key) -> bool:
        modal = self.screen
        if not isinstance(modal, RollbackModal):
            return await super().handle_key(event)
        traversing = modal._traversing(self)
        handoff = not traversing and modal._handoff_traversing(self)
        if not traversing and not handoff:
            return await super().handle_key(event)
        event.stop()
        focused = modal.focused
        if handoff and not isinstance(focused, _TurnOptions):
            if not modal._stable_decision_focus(focused) or event.key in ("x", "space"):
                return True
            if focused is not None and focused is not self:
                for binding in focused._bindings.key_to_bindings.get(event.key, ()):
                    if await self.app.run_action(binding.action, focused):
                        break
            return True
        if isinstance(focused, _TurnOptions):
            # This is the first delivery of the character. Keep Select's
            # native search timer, highlight and page movement together.
            if not focused.has_focus:
                await focused.wait_for_refresh()
                if modal.focused is not focused or not modal._traversal_owns(self):
                    return True
            await focused._on_key(event)
            if not event.is_printable:
                await focused.handle_key(event)
        elif event.key == "x":
            modal._toggle_focused_node()
        elif event.key == "space":
            modal._change_preview(on_pane=True)
        elif focused is not None and focused is not self:
            for binding in focused._bindings.key_to_bindings.get(event.key, ()):
                if await self.app.run_action(binding.action, focused):
                    break
        return True


class RollbackModal(RollbackDecisionDialog[RollbackChoice | None]):
    """Compact modal for choosing a rollback target and action."""

    BINDINGS: ClassVar[list] = [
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
        self._has_recovery = False
        self._move_plan: RollbackPlan | None = None
        self._backup_only = False
        self._recovery_only: tuple[str, ...] = ()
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
        self._content_loading = True
        self._content_ready = False
        self._preview_refreshing = False
        self._preview_failed = False
        self._preview_generation = 0
        self._last_option_click: events.MouseEvent | None = None
        self._last_pointer_release: events.MouseUp | None = None
        self._chain_press_blocked = False
        self._title_press_expanded: bool | None = None
        self._pressed_node: object | None = None
        self._preview_update: _PreviewUpdate | None = None
        self._traversal: _FileTraversal | None = None
        self._pending_turn: int | None = None
        self._syncing_checkbox = False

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
            self._refresh_button_label()
        self.call_after_refresh(self._start_initial_load)

    def on_resize(self, _event: events.Resize) -> None:
        self._fit_small_window()

    def _fit_small_window(self) -> None:
        self.set_class(self.size.width < 90 or self.size.height < 20, "compact")

    def _start_initial_load(self) -> None:
        if self._decided or self.dismiss_requested:
            return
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
                self._refresh_button_label()

            picker = self.query_one("#rollback-turn-select", _TurnPicker)
            self.watch(picker, "value", self._request_preview, init=False)
            self.watch(picker, "expanded", self._sync_confirm, init=False)
            self.watch(self.query_one("#revert-checkbox", Checkbox), "value", self._set_all_checked, init=False)
            self._request_preview(picker.selection)
            await self._refresh_diff_pane()
            if self.dismiss_requested or self._decided:
                return
            if deferred_content is not None:
                await self._reveal_deferred_content(deferred_content)
            if self.dismiss_requested or self._decided:
                return
            self._content_loading = False
            self._content_ready = True
            self._sync_confirm()
            self.refresh_bindings()
            if self._pending_turn is not None:
                self._set_preview_refreshing(True)
                self.run_worker(self._refresh_diff_pane, group="rollback-modal-content")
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
        loading_states = list(self.query("#rollback-initial-loading-state"))
        if loading_states:
            await remove_shielded(loading_states[0])
        content.display = True

    async def _show_load_error(self, exc: Exception) -> None:
        """Replace the preview slot with a recoverable, fail-closed error state."""
        if not self.is_attached:
            return
        with suppress(Exception):
            self.query_one("#btn-rollback", Button).disabled = True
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
                Button(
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
        return self._selected_turn + 1, latest

    def _refresh_range_note(self, effective: int) -> None:
        first, last = self._undo_range()
        label = self._render_message(
            _DISCARD_TURN.bind(turn=first) if first == last else _DISCARD_AFTER_TURN.bind(first=first, last=last)
        )
        full = label
        if self._pane is not None or self._has_recovery:
            reference = (
                _RANGE_RESTORE.bind(range=label, count=effective) if effective else _RANGE_KEEP_FILES.bind(range=label)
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
        return await asyncio.to_thread(
            _build_preview_state, tracker, self._selected_turn, self._cwd, self._plan_augment
        )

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

    def _reset_preview_projection(self) -> None:
        """Clear upstream recovery/move projections before another turn is loaded."""
        self._has_recovery = False
        self._move_plan = None
        self._backup_only = False
        self._recovery_only = ()
        self._blocked_by_missing_backup = False

    def _request_preview(self, turn: object) -> None:
        """Invalidate confirmation synchronously, before Select.Changed is delivered."""
        if self._decided or self.dismiss_requested or not isinstance(turn, int):
            return
        if self._pressed_target is not None and self._pressed_target.id in ("btn-rollback", "revert-checkbox"):
            self._pressed_target = None
        self._pressed_node = None
        self._handoff_preview_input()
        self._reset_preview_projection()
        self._preview_generation += 1
        self._pending_turn = turn
        if not self._preview_refreshing:
            self._set_preview_refreshing(True)
            if self._content_ready:
                self.run_worker(self._refresh_diff_pane, group="rollback-modal-content")

    @property
    def _preview_current(self) -> bool:
        return self._pending_turn is None and not self._decided and not self.dismiss_requested and self._composed_live

    def _preview_render_current(self, generation: int) -> bool:
        return self._preview_current and generation == self._preview_generation

    async def _refresh_diff_pane(self, *, failure: Exception | None = None) -> None:
        """Only this worker consumes requests. Even A → B → A leaves a pending turn."""
        failure_generation = self._preview_generation
        if failure is not None and self._preview_current:
            self._preview_failed = True
            await self._show_preview_error(failure, generation=failure_generation)
        while self._pending_turn is not None and not self.dismiss_requested and not self._decided:
            self._selected_turn = self._pending_turn
            self._pending_turn = None
            generation = self._preview_generation
            self._preview_failed = False
            loading_preview = True
            try:
                entries, plan = await self._load_preview_state_guarded()
                loading_preview = False
                if self._preview_render_current(generation):
                    await self._render_diff_pane(entries, plan, generation=generation)
            except RollbackLoadCancelled:
                # Admission failed for the owning session, not just one turn.
                if self._preview_render_current(generation):
                    self.dismiss_when_topmost(None)
                    return
            except asyncio.CancelledError:
                if self._preview_render_current(generation):
                    self._preview_failed = True
                raise
            except Exception as exc:
                if self._preview_render_current(generation):
                    # A failed first projection uses the recoverable preview
                    # error state; render/structure failures keep load-error.
                    if self._content_loading and not loading_preview:
                        raise
                    self._preview_failed = True
                    logger.warning("Rollback preview refresh failed", exc_info=True)
                    await self._show_preview_error(exc, generation=generation)
        if self._preview_current:
            self._set_preview_refreshing(False)

    async def _show_preview_error(self, exc: Exception, *, generation: int | None = None) -> None:
        """Replace any prior projection with a non-destructive error state."""
        if generation is None:
            generation = self._preview_generation
        if not self._preview_render_current(generation):
            return
        self._pane = None
        self._reset_preview_projection()
        self._set_revert_checkbox_visible(False)
        self._set_empty_layout(True)
        try:
            self._sync_revert_checkbox(selected=0, total=0)
            self._refresh_button_label()
            wrapper = self.query_one("#rollback-diff-wrapper", VerticalGroup)
            await remove_children_shielded(wrapper)
            if not self._preview_render_current(generation):
                return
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

    async def _render_diff_pane(
        self,
        entries: list[DiffFileEntry],
        plan: RollbackPlan | None,
        *,
        generation: int | None = None,
    ) -> None:
        """Replace preview widgets from an already-computed entry/plan projection."""
        if generation is None:
            generation = self._preview_generation
        wrapper = self.query_one("#rollback-diff-wrapper", VerticalGroup)
        # Drop the old pane reference before yielding so a queued confirm
        # can never act on a preview that is being replaced.
        self._pane = None
        await remove_children_shielded(wrapper)
        if not self._preview_render_current(generation):
            return
        blocked = plan is not None and plan.blocked_by_missing_backup
        has_changes = bool(entries) and not blocked
        exclusions = plan.exclusions if plan is not None else []
        warnings = plan.warnings if plan is not None else []
        recovery = bool(plan and plan.recovery_snapshots and not blocked)
        move_plan = plan if plan and plan.move_sources and has_changes else None
        recovery_only = plan.recovery_only_paths() if recovery and plan is not None else ()
        if not has_changes:
            widgets: list[Static] = []
            if blocked:
                widgets.append(
                    Static(Text(self._render_message(_BACKUP_REMOVED_NOTE.bind())), id="rollback-backup-removed-note")
                )
            elif not recovery and not exclusions:
                widgets.append(
                    Static(Text(self._render_message(_NO_FILE_CHANGES.bind())), id="rollback-diff-placeholder")
                )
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
            for widget in widgets:
                widget.display = False
            if widgets:
                await wrapper.mount(*widgets)
            if not self._preview_render_current(generation):
                return
            self._blocked_by_missing_backup = blocked
            self._has_recovery = recovery
            self._move_plan = move_plan
            self._backup_only = False
            self._recovery_only = recovery_only
            self._set_revert_checkbox_visible(has_changes or recovery)
            self._set_empty_layout(not has_changes)
            # Reset checkbox state so the next turn (which may have
            # changes) starts in a known state.
            self._sync_revert_checkbox(selected=0, total=0)
            for widget in widgets:
                widget.display = True
            return
        # ``checkable=True`` renders [x]/[ ] prefixes on every tree
        # entry.  Defaults to all-checked; rebuilding the pane on turn
        # change resets the selection — satisfies "change turn → re-check everything".
        pane = _RollbackPane(
            entries,
            checkable=True,
            lazy=True,
            column_titles=(self._render_message(_NOW.bind()), self._render_message(_AFTER_UNDO.bind())),
        )
        widgets_with_pane: list[Static | DiffPeriodPane] = [pane]
        if move_plan:
            summary = Static(id="rollback-move-summary", markup=False)
            summary.display = False
            widgets_with_pane.append(summary)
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
        to_reveal: list[Widget] = [pane]
        to_reveal.extend(widgets_with_pane[2:] if move_plan else widgets_with_pane[1:])
        for widget in to_reveal:
            widget.display = False
        if len(widgets_with_pane) > 1:
            await wrapper.mount(pane, VerticalScroll(*widgets_with_pane[1:], id="rollback-notices"))
        else:
            await wrapper.mount(pane)
        if not self._preview_render_current(generation):
            return
        if move_plan:
            note = Static(id="rollback-move-note", markup=False)
            note.display = False
            await pane.query_one(".diff-body").mount(note)
        await pane.ensure_initialized()
        if not self._preview_render_current(generation):
            return
        self._blocked_by_missing_backup = blocked
        self._has_recovery = recovery
        self._move_plan = move_plan
        self._backup_only = False
        self._recovery_only = recovery_only
        self._pane = pane
        self._set_revert_checkbox_visible(has_changes or recovery)
        self._set_empty_layout(not has_changes)
        # Navigation and sibling expansion must run before the next priority X.
        # Tree.action_toggle_expand_all restores its cursor after refresh, which
        # would overwrite a later batched move; this modal's action keeps that
        # restoration synchronous. Change only these trees' bindings.
        for tree in wrapper.query(CheckableTree):
            bindings = tree._bindings.key_to_bindings
            for key, actions in bindings.items():
                promoted = []
                for action in actions:
                    if action.action.startswith(("cursor_", "page_", "scroll_home", "scroll_end")):
                        promoted.append(replace(action, priority=True))
                    elif action.action == "toggle_expand_all":
                        promoted.append(replace(action, action="screen.rollback_toggle_expand_all", priority=True))
                    else:
                        promoted.append(action)
                bindings[key] = promoted
        # Fresh pane → every entry starts checked.
        self._sync_revert_checkbox(selected=len(entries), total=len(entries))
        for widget in to_reveal:
            widget.display = True

    def _set_preview_refreshing(self, refreshing: bool) -> None:
        """Disable destructive/preview actions while a turn projection is rebuilt."""
        self._preview_refreshing = refreshing
        for widget in self.query("#rollback-diff-wrapper, #revert-checkbox"):
            widget.disabled = refreshing
        self._sync_confirm()
        if self._content_ready:
            self.refresh_bindings()

    def _sync_confirm(self, _expanded: object = None) -> None:
        try:
            picker = self.query_one("#rollback-turn-select", _TurnPicker)
            button = self.query_one("#btn-rollback", Button)
        except Exception:
            return
        button.disabled = (
            not self._content_ready
            or self._preview_refreshing
            or self._preview_failed
            or picker.expanded
            or picker.value != self._selected_turn
        )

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

    def _sync_revert_checkbox(self, *, selected: int = 0, total: int = 0) -> None:
        """Update the revert checkbox's label to reflect the current count.

        Also auto-flips ``value`` at the edges so the visible state
        matches what the confirmation button will actually do:

        With no files selected, the footer controls backup export if
        recovery copies are available. Its value follows the selection on
        entry and the user's toggle while that mode continues. Otherwise it
        is unchecked.

        Programmatic value changes suppress ``Checkbox.Changed`` at the
        source so they cannot cascade back onto the tree after this method
        returns (the tree is the source of truth here).
        """
        try:
            cb = self.query_one("#revert-checkbox", Checkbox)
        except Exception:
            return
        pane = self._pane
        if pane is not None:
            selected, total = pane.selection_counts()
        blocked: set[str] = set()
        if self._move_plan and pane:
            checked = set(pane.selected_paths())
            blocked = self._move_plan.blocked_selection(checked)
            # Replace a misleading diff when the entire selection is blocked.
            # With other changes still active, keep their preview and use a short note below.
            panel = pane.query_one("#rollback-move-note", Static)
            summary = self.query_one("#rollback-move-summary", Static)
            panel.display = bool(blocked) and len(blocked) == selected
            summary.display = bool(blocked) and not panel.display
            if blocked:
                text = self._blocked_message(self._move_plan, checked, blocked, multiline=panel.display)
                (panel if panel.display else summary).update(text)
        effective = selected - len(blocked)
        if pane:
            pane.set_blocked_previews(blocked, hide_all=not effective)
        has_backup = self._has_recovery or bool(
            self._move_plan and any(s.content_hash for p, s in self._move_plan.entries if p in blocked)
        )
        was_backup_only = self._backup_only
        self._backup_only = not effective and has_backup
        label = (
            _KEEP_BACKUPS.bind()
            if self._backup_only
            else _REVERT_FILE_CHANGES.bind(count=effective)
            if effective
            else _RESTORE_ALL.bind()
        )
        cb.label = self._render_message(label)
        if self._backup_only and was_backup_only:
            # While backup-only mode continues, the footer is the user's
            # independent choice; late tree notifications cannot flip it.
            new_value = bool(cb.value)
        else:
            new_value = bool(effective or (has_backup and (selected or not total or cb.value)))
        self._syncing_checkbox = True
        try:
            with cb.prevent(Checkbox.Changed):
                cb.value = new_value
        finally:
            self._syncing_checkbox = False
        self._refresh_range_note(effective)
        self._refresh_button_label(effective, save=self._backup_only and cb.value)

    def _blocked_message(self, plan: RollbackPlan, checked: set[str], blocked: set[str], *, multiline: bool) -> Text:
        """Suggest a single visible prerequisite only when checking it is sufficient."""
        hint = _MOVE_NOTE.bind()
        if len(blocked) == 1 and self._pane:
            path = next(iter(blocked))
            sources = plan.move_sources.get(path, ())
            if len(sources) == 1:
                source = sources[0]
                if (
                    source not in checked
                    and self._pane.has_entry(source)
                    and not plan.blocked_selection(checked | {source})
                ):
                    hint = _CHECK_SOURCE.bind(source=DisplayPath(display_relpath(source, self._cwd)))
        paths = sorted(blocked)
        preview = [DisplayPath(display_relpath(p, self._cwd)) for p in paths[:_EXCLUSION_NOTE_MAX_PATHS]]
        more = len(paths) - len(preview)
        names = DisplaySequence(
            [*preview, self._render_message(_MORE_EXCLUSIONS.bind(extra_count=more))] if more else preview
        )
        result = self._render_message(_FILES_STAY.bind(paths=names))
        return Text.assemble((result, "bold"), "\n" if multiline else " ", self._render_message(hint))

    def _refresh_button_label(self, effective: int = 0, *, save: bool = False) -> None:
        action = _DISCARD_RESTORE if effective else _DISCARD_SAVE if save else _DISCARD_CONVERSATION_ONLY
        self.query_one("#btn-rollback", Button).label = self._render_message(action.bind())

    @on(DiffPeriodPane.SelectionChanged)
    def _on_selection_changed(self, event: DiffPeriodPane.SelectionChanged) -> None:
        """Keep the revert-checkbox label in sync with the tree."""
        event.stop()
        if self._pane is not None and not self._preview_refreshing:
            self._sync_revert_checkbox()

    def _set_all_checked(self, checked: bool) -> None:
        """Apply a footer toggle before a subsequent confirm can read the tree."""
        if self._syncing_checkbox or self._preview_refreshing or self._decided or self.dismiss_requested:
            return
        if self._backup_only:
            self._refresh_button_label(save=bool(checked))
            return
        pane = self._pane
        if pane is None:
            return
        pane.set_all_checked(bool(checked))
        self._sync_revert_checkbox()

    async def action_decide(self) -> None:
        if self._decided or self._pressed_target is self:
            return
        focused = self.focused
        if isinstance(focused, _TurnOptions):
            # Search and cursor keys run on the overlay pump. Commit their
            # result before the App can target another Enter or Tab.
            if await focused.wait_for_refresh() and self.focused is focused and self.is_current and not self._decided:
                focused.action_select()
            return
        if await self._defer_focus_action(
            partial(self._activate_focused, on_pane=True), activate=True, kind="activate"
        ):
            return
        if isinstance(self.focused, (Checkbox, CheckableTree)):
            self._activate_focused()
            return
        await super().action_decide()

    def _activate_focused(self, *, on_pane: bool = False) -> None:
        focused = self.focused
        if isinstance(focused, Checkbox):
            if focused.display and not focused.is_disabled:
                focused.toggle()
        elif isinstance(focused, CheckableTree) and not focused.is_disabled and focused.cursor_node is not None:
            self._activate_node(focused, focused.cursor_node, on_pane=on_pane)
        elif isinstance(focused, Button):
            self._press_decision(focused)
        elif isinstance(focused, _TurnPicker):
            focused.action_open_turns()
        elif isinstance(focused, _TurnOptions):
            focused.action_select()

    def _activate_node(
        self, tree: CheckableTree, node: TreeNode[object], *, guide: bool = False, on_pane: bool = False
    ) -> None:
        if not guide:
            tree.cursor_line = node.line
        if isinstance(node.data, DiffFileEntry):
            self._change_preview(node.data, on_pane=on_pane)
        elif node.allow_expand and (guide or tree.auto_expand):
            # NodeSelected would defer the toggle until after priority navigation.
            # A guide leaves the cursor alone unless the collapse hides it.
            cursor = tree.cursor_node
            node.toggle()
            _ = tree.last_line
            if cursor is not None and tree.get_node_at_line(cursor.line) is not cursor:
                tree.move_cursor(node)

    def _cancel_preview_update(self) -> None:
        if self._preview_update is not None:
            self._preview_update.ready.set()
            self._preview_update = None

    def _handoff_preview_input(self) -> None:
        self._cancel_preview_update()
        if self._traversal is not None:
            self._traversal.handoff = True

    def _end_preview_input(self) -> None:
        self._cancel_preview_update()
        self._end_traversal()

    def _end_traversal(self) -> None:
        traversal = self._traversal
        self._traversal = None
        if traversal is not None:
            if traversal.pane is not None:
                traversal.pane.can_focus = False
            if self._pane is not None:
                self._pane.can_focus = False
                if self.focused is self._pane:
                    self.set_focus(traversal.anchor, scroll_visible=False)

    def _stable_decision_focus(self, focused: Widget | None) -> bool:
        if focused is None or isinstance(focused, DiffPeriodPane):
            return False
        return not any(isinstance(ancestor, DiffPeriodPane) for ancestor in focused.ancestors_with_self)

    def _handoff_focus_allows(self, kind: str) -> bool:
        focused = self.focused
        if not self._stable_decision_focus(focused):
            return False
        if kind == "activate":
            if isinstance(focused, Checkbox):
                return False
            if isinstance(focused, Button) and focused.id == "btn-rollback":
                return False
        return True

    @property
    def _activation_pending(self) -> bool:
        return self._traversal is not None and self._traversal.activated

    def _change_preview(self, entry: DiffFileEntry | None = None, *, on_pane: bool = False) -> None:
        pane = self._pane
        if pane is None or self._preview_refreshing or self._preview_failed or self._decided:
            return
        previous = self._preview_update
        if (
            entry is None
            and previous is not None
            and not previous.started
            and previous.hit is None
            and self._traversal is None
        ):
            # No intervening focus action has consumed this view yet.
            previous.toggle = not previous.toggle
            return
        update = self._preview_update = _PreviewUpdate(
            preparing=entry is not None or (previous is not None and previous.preparing),
            toggle=entry is None,
        )

        def reflowed() -> None:
            if self._preview_update is update:
                self._preview_update = None
                if update.hit is not None and self._preview_current:
                    self._focus_preview_at(pane, update.hit)
            update.ready.set()

        async def apply() -> None:
            try:
                if self._pane is not pane or not self._preview_current or self._preview_refreshing:
                    return
                if entry is not None:
                    await pane.update_preview(entry)
                update.started = True
                update.preparing = False
                if update.toggle and self._pane is pane and self._preview_current and not self._preview_refreshing:
                    await pane.update_preview(None)
                if self._preview_update is update and self._preview_current:
                    # Mouse hit testing requires the new geometry, not just the DOM.
                    self.refresh(layout=True)
                    if self.call_after_refresh(reflowed):
                        await update.ready.wait()
            except Exception as exc:
                if self._pane is pane and self._preview_current and not self._preview_refreshing:
                    self._end_preview_input()
                    self._preview_failed = True
                    self._set_preview_refreshing(True)
                    # Removing the failed pane must run outside its own pump.
                    self.run_worker(partial(self._refresh_diff_pane, failure=exc), group="rollback-modal-content")
            finally:
                update.ready.set()
                if self._preview_update is update:
                    self._preview_update = None

        if on_pane:
            # A deferred activation is already running on this pump.
            # Finish it before the next traversal step.
            pane.call_next(apply)
        elif not pane.call_later(apply):
            self._end_preview_input()

    def _traversing(self, pane: DiffPeriodPane) -> bool:
        traversal = self._traversal
        return (
            traversal is not None
            and traversal.pane is pane
            and self._pane is pane
            and self._preview_current
            and self.is_current
        )

    def _handoff_traversing(self, pane: DiffPeriodPane) -> bool:
        traversal = self._traversal
        return (
            traversal is not None
            and traversal.handoff
            and traversal.pane is pane
            and self.is_current
            and not self._decided
            and not self.dismiss_requested
        )

    def _traversal_owns(self, pane: DiffPeriodPane) -> bool:
        return self._traversing(pane) or self._handoff_traversing(pane)

    async def _defer_focus_action(
        self, action: Callable[[], None], *, activate: bool = False, kind: str = "file"
    ) -> bool:
        update = self._preview_update
        pane = self._pane
        if self._traversal is None:
            # Enter and X on a stable control already have their target.
            if update is None or pane is None or (activate and update.hit is None):
                return False
            if not update.preparing:
                # Only an already mounted view can hold the binding. A move
                # in either direction from outside may enter the new columns.
                await update.ready.wait()
                return not self._preview_current or self._preview_failed or self._pane is not pane
            # Park navigation on the busy pane, never on its old columns.
            self._traversal = _FileTraversal(self.focused, pane=pane)
            pane.can_focus = True
            self.set_focus(pane, scroll_visible=False)
        if activate:
            self._traversal.activated = True
        self._after_file(action, kind=kind)
        return True

    def _after_file(self, action: Callable[[], object], *, kind: str = "file") -> None:
        pane = self._pane
        traversal = self._traversal
        if pane is None or traversal is None:
            return
        ticket = traversal.last = object()

        def finish() -> None:
            if traversal is self._traversal and traversal.last is ticket:
                self._end_traversal()

        def run() -> None:
            if traversal is not self._traversal:
                return
            if self._traversing(pane):
                if pane.can_focus:
                    pane.can_focus = False
                    if self.focused is pane or isinstance(self.focused, (_TurnPicker, _TurnOptions)):
                        self.set_focus(traversal.anchor, scroll_visible=False)
                action()
            elif traversal.handoff and traversal.pane is pane:
                if pane.can_focus:
                    pane.can_focus = False
                    if self.focused is pane:
                        self.set_focus(traversal.anchor, scroll_visible=False)
                if kind != "file" and self._handoff_focus_allows(kind):
                    action()
            # Navigation already delivered to this pump must also finish.
            if traversal.last is ticket and not pane.call_later(finish):
                finish()

        if not pane.call_later(run):
            finish()

    async def action_move_focus(self, direction: int) -> None:
        if not await self._defer_focus_action(partial(self._move_decision_focus, direction), kind="focus"):
            self._move_decision_focus(direction)

    def _move_decision_focus(self, direction: int) -> None:
        if self._content_ready:
            picker = self.query_one("#rollback-turn-select", _TurnPicker)
            if picker.expanded and isinstance(self.focused, _TurnOptions):
                # Leave the menu before moving on the collapsed focus chain.
                picker.expanded = False
                self._sync_confirm()
                self.set_focus(picker, scroll_visible=False)
        super()._move_decision_focus(direction)

    def _focus_preview_at(self, pane: DiffPeriodPane, offset: Offset) -> None:
        target = self.get_focusable_widget_at(*offset)
        if target is not None and pane in target.ancestors and target.focus_on_click():
            self.set_focus(target, scroll_visible=False)

    def watch_focused(self, previous: Widget | None, _current: Widget | None) -> None:
        # A Tab away and back may precede delivery of the overlay's Blur.
        if isinstance(previous, _TurnOptions) and isinstance(previous.parent, _TurnPicker):
            previous.parent.expanded = False

    def _release_for_click(self, event: events.Click) -> events.MouseEvent:
        release = self._last_pointer_release
        if release is not None and release.screen_offset == event.screen_offset:
            return release
        return event

    def _forward_event(self, event: events.Event) -> None:
        # BaseDialog drops Click on a disabled press before _handle_pointer;
        # observe the native chain here so continuation is independent of qualification.
        if (
            isinstance(event, events.Click)
            and event.button == 1
            and not event.is_forwarded
            and not self._decided
            and self._last_option_click is not None
        ):
            if event.chain > 1 and event.screen_offset == self._last_option_click.screen_offset:
                self._last_option_click = self._release_for_click(event)
            else:
                self._last_option_click = None
        super()._forward_event(event)

    def _turn_title_picker(self, target: Widget) -> _TurnPicker | None:
        for widget in target.ancestors_with_self:
            if isinstance(widget, SelectCurrent) and isinstance(widget.parent, _TurnPicker):
                return widget.parent
        return None

    def _handle_pointer(self, target: Widget, event: events.MouseDown | events.MouseUp | events.Click) -> bool:
        if isinstance(event, events.MouseUp):
            self._last_pointer_release = event
            last = self._last_option_click
            if last is not None:
                if event.time - last.time > self.app.CLICK_CHAIN_TIME_THRESHOLD:
                    # The chain window ended before release: keep the base press identity only.
                    self._last_option_click = None
                    self._chain_press_blocked = False
                    if self._pressed_target is target and not target.is_disabled:
                        focus = self.get_focusable_widget_at(*event.screen_offset)
                        if focus is not None and focus.focus_on_click():
                            self.set_focus(focus, scroll_visible=False)
                    return False
                if event.screen_offset != last.screen_offset:
                    self._last_option_click = None
                if self._pressed_target is not target:
                    self._chain_press_blocked = False
            return False
        if isinstance(event, events.MouseDown):
            self._last_pointer_release = None
            self._title_press_expanded = None
            title_picker = self._turn_title_picker(target)
            if title_picker is not None:
                self._title_press_expanded = title_picker.expanded
            self._chain_press_blocked = False
            last = self._last_option_click
            if last is not None and event.time - last.time <= self.app.CLICK_CHAIN_TIME_THRESHOLD:
                if event.screen_offset == last.screen_offset:
                    self._chain_press_blocked = True
                    return True
                if target.id == "btn-rollback" and target.region.contains(*last.screen_offset):
                    # Textual chains releases. Don't focus the exposed button
                    # on press, but let a distinct native click activate it.
                    return True
            self._last_option_click = None
            if isinstance(target, CheckableTree):
                line = self.get_style_at(*event.screen_offset).meta.get("line")
                self._pressed_node = target.get_node_at_line(line) if line is not None else None
            if self._traversal is not None and not self._activation_pending:
                # A new focus target supersedes a bare Tab, never an activation.
                self._end_traversal()
            update = self._preview_update
            pane = self._pane
            if update is not None and pane is not None:
                content = pane.query_one(".diff-content")
                if not self._activation_pending:
                    update.hit = None
                if content.region.contains(*event.screen_offset) and (
                    content in target.ancestors_with_self or not target.is_attached
                ):
                    self._pressed_target = None
                    if self._activation_pending:
                        self._after_file(partial(self._focus_preview_at, pane, event.screen_offset))
                    else:
                        update.hit = event.screen_offset
                    return True
            if self._activation_pending:
                focus = self.get_focusable_widget_at(*event.screen_offset)
                if isinstance(focus, (_TurnPicker, _TurnOptions)):
                    # A real turn change invalidates the old file. Merely
                    # pressing the title must not discard an earlier Enter.
                    return False
                if focus is not None and focus.focus_on_click():
                    self._after_file(partial(self.set_focus, focus, scroll_visible=False))
                return True
            return False
        release = self._release_for_click(event)
        self._last_pointer_release = None
        blocked_press = self._chain_press_blocked
        self._chain_press_blocked = False
        if blocked_press or self._last_option_click is not None:
            return True
        picker = self._turn_title_picker(target)
        if picker is not None:
            was_expanded = self._title_press_expanded
            self._title_press_expanded = None
            if was_expanded is None:
                was_expanded = picker.expanded
            if was_expanded:
                picker.expanded = False
                self.set_focus(picker, scroll_visible=False)
            else:
                picker.action_show_overlay()
            return True
        if isinstance(target, _TurnOptions):
            option = self.get_style_at(*event.screen_offset).meta.get("option")
            if option is not None:
                self._last_option_click = release
                target.highlighted = option
                target.action_select()
                return True
        elif isinstance(target, Button) and target.id == "btn-rollback":
            if not target.is_disabled:
                self._click_action(partial(self._press_decision, target))
            return True
        elif isinstance(target, Checkbox):
            if target.display and not target.is_disabled:
                self._click_action(target.toggle)
            return True
        elif isinstance(target, CheckableTree) and self._pane is not None and not target.is_disabled:
            style = self.get_style_at(*event.screen_offset)
            line = style.meta.get("line")
            if line is not None:
                node = target.get_node_at_line(line)
                if node is not None and node is self._pressed_node:
                    self._click_action(partial(self._click_node, target, node, style))
                return True
        return super()._handle_pointer(target, event)

    def _click_action(self, action: Callable[[], object]) -> None:
        if self._activation_pending:
            self._after_file(action)
        else:
            action()

    def _click_node(self, tree: CheckableTree, node: TreeNode[object], style: RichStyle) -> None:
        if self._pane is None or tree.get_node_at_line(style.meta["line"]) is not node:
            return
        if tree.check_node_at(style) is not None:
            self._pane.toggle_check_node(node)
            self._sync_revert_checkbox()
        else:
            self._activate_node(tree, node, guide=bool(style.meta.get("toggle")), on_pane=self._activation_pending)

    def _button_result(self, button: Button) -> RollbackChoice | None:
        if button.id != "btn-rollback":
            return None
        if self._blocked_by_missing_backup:
            return (self._selected_turn, False, None)
        try:
            cb = self.query_one("#revert-checkbox", Checkbox)
            want_revert = bool(cb.value)
        except Exception:
            want_revert = False
        raw_paths = self._pane.selected_paths() if self._pane is not None else []
        blocked: set[str] = set()
        if self._move_plan and raw_paths:
            blocked = self._move_plan.blocked_selection(set(raw_paths))
        effective = [path for path in raw_paths if path not in blocked]
        recovery_only = tuple(dict.fromkeys((*self._recovery_only, *(path for path in raw_paths if path in blocked))))
        if effective:
            # The tree selection is authoritative; a lagging footer checkbox
            # cannot veto paths that the current plan can restore.
            if recovery_only:
                return (self._selected_turn, True, effective, recovery_only)
            return (self._selected_turn, True, effective)
        if want_revert and (self._has_recovery or recovery_only):
            if recovery_only:
                return (self._selected_turn, True, [], recovery_only)
            return (self._selected_turn, True, [])
        return (self._selected_turn, False, None)

    def check_action(self, action: str, parameters: tuple[object, ...]) -> bool | None:
        """Hide and disable preview actions until interactive content is ready."""
        if action in self._CONTENT_ACTIONS and (
            self._decided or not self._content_ready or self._preview_refreshing or self._preview_failed
        ):
            return False
        return super().check_action(action, parameters)

    def _before_dismiss(self, _result: object | None = None) -> None:
        """Cancel initial preview work before any Esc, button, or backdrop dismissal."""
        self._end_preview_input()
        if (self._content_loading or self._preview_refreshing) and self.is_attached:
            self.workers.cancel_group(self, "rollback-modal-content")
        super()._before_dismiss(_result)

    def action_close(self) -> None:
        self._decide(None)

    def action_toggle_view(self) -> None:
        """Space binding — delegate split/unified toggle to the pane."""
        if self._content_ready:
            self._change_preview()

    def action_rollback_toggle_expand_all(self) -> None:
        """Shift+Space on a rollback tree toggles every sibling in input order."""
        if not self._content_ready or self._preview_refreshing or self._preview_failed or self._decided:
            return
        tree = self.focused
        if not isinstance(tree, CheckableTree):
            return
        node = tree.cursor_node
        if node is None or node.parent is None:
            return
        siblings = list(node.siblings)
        expand = all(child.is_collapsed for child in siblings)
        for child in siblings:
            if child.allow_expand:
                if expand:
                    child.expand()
                else:
                    child.collapse()
        _ = tree.last_line
        tree.move_cursor(node, animate=False)

    async def action_toggle_check(self) -> None:
        """X binding — toggle the check state of the cursor node.

        Operates on whichever ``Tree`` inside the pane currently has
        focus.  Folder cursor → cascades to every descendant leaf
        (fully-checked folders flip to unchecked, otherwise everything
        flips on) per the common tri-state convention.
        """
        if not await self._defer_focus_action(self._toggle_focused_node, activate=True):
            self._toggle_focused_node()

    def _toggle_focused_node(self) -> None:
        if not self._content_ready or self._preview_refreshing or self._preview_failed or self._pane is None:
            return
        focused = self.focused
        if not isinstance(focused, Tree):
            return
        node = focused.cursor_node
        if node is None:
            return
        self._pane.toggle_check_node(node)
        self._sync_revert_checkbox()
