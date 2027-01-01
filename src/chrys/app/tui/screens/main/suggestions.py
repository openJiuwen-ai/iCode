# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Suggestion system — commands, files, agent profiles, models, and prompt history."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from functools import partial
from itertools import islice
from typing import TYPE_CHECKING, Any, Literal

from rich.text import Text
from textual.content import Content
from textual.worker import WorkerCancelled

from chrys.app.tui.i18n import render_str
from chrys.app.tui.screens.main.buddy_command import BuddyCommandController
from chrys.app.tui.screens.main.commands import MainSlashCommandRegistry, SlashCommandActionPort
from chrys.app.tui.screens.main.ports import BuddyCommandView, StartWorker, SuggestionPopupView
from chrys.app.tui.screens.main.state import MainScreenServices, MainScreenState, running_model
from chrys.app.tui.support.gc_freeze import GcFreezeBlockReason
from chrys.app.tui.support.prompt_history import DEFAULT_MAX_ENTRIES as _PROMPT_HISTORY_SEARCH_LIMIT
from chrys.app.tui.support.prompt_search import (
    LINE_BREAK,
    LINE_SEPARATOR_RE,
    PromptMatch,
    PromptSearchIndex,
    PromptSearchResult,
)
from chrys.app.tui.widgets.chrome.commands import (
    SlashCommandDef,
    completion_token_start,
    is_slash_command_candidate,
)
from chrys.app.tui.widgets.chrome.file_index import WorkdirPathIndex, WorkspacePathIndex
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft, CommandSource, ShortcutIntent, written_text
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionItem
from chrys.app.workspace_commands import COMMAND_UNAVAILABLE_RUNNING
from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_scalar, sanitize_terminal_block
from chrys.foundation.models.plugins import looks_like_qualified_plugin_route
from chrys.foundation.platform import safe_getcwd
from chrys.foundation.text.draft_references import (
    DraftReference,
    DraftReferences,
    ReferenceLabel,
    expand_references,
)
from chrys.foundation.text.mentions import format_file_mention
from chrys.foundation.text.slash import parse_slash_draft
from chrys.foundation.util.abandonable import run_abandonable
from chrys.sdk import is_model_selection_locked
from chrys.service.profiles.models.schema import is_model_profile_selectable
from chrys.service.prompt_shortcuts import (
    PromptExpansion,
    PromptShortcut,
    expand_template,
    load_prompt_shortcuts,
    prompt_shortcut_folders,
    prompt_shortcut_sources,
)

_FILE_QUERY_DEBOUNCE_SECONDS = 0.016
_SUGGESTION_QUERY_LIMIT = 30
# The list shows the best this many prompts; search covers every stored prompt.
_PROMPT_HISTORY_DISPLAY_LIMIT = 100
# A row shows one line and the highlighted row scrolls it, so a label longer than
# this only costs layout and marquee work on every keystroke; selection still
# inserts the whole prompt.
_PROMPT_HISTORY_LABEL_MAX_CHARS = 300
# Preview width used before the list has been laid out.
_PROMPT_HISTORY_FALLBACK_CELLS = 80
# The index outlives the list for an instant reopen only while the prompts hold
# at most this many characters; it keeps about three copies of their text.
_PROMPT_HISTORY_CACHE_MAX_CHARS = 2 * 1024 * 1024


@dataclass(frozen=True, slots=True)
class TypedName:
    """What a typed ``/name arguments`` names (:meth:`SuggestionHandler.resolve_typed_name`).

    ``none``: not a ``/name``, or no command, skill or shortcut by that name.
    ``pending``: the shortcuts are still being read and the name is no
    command or skill, so it may yet be a shortcut.
    """

    kind: Literal["none", "command", "skill", "shortcut", "pending", "unavailable"]
    shortcut: PromptShortcut | None = None
    arguments: str = ""
    missing_tools: tuple[str, ...] = ()
    arguments_start: int | None = None
    """The arguments' start in the materialized draft when present, otherwise in the original draft."""
    materialized: ChatDraft | None = None


@dataclass(frozen=True, slots=True)
class _ArgumentReference:
    """One live label occurrence inside a shortcut's arguments, local to the argument string."""

    start: int
    end: int
    reference: DraftReference


_SUGGESTIONS_FILES_TITLE = msg("tui.suggestions.files_title", fallback="Files under {root}")
_SUGGESTIONS_COMMANDS_TITLE = msg("tui.suggestions.commands_title", fallback="Commands")
_SUGGESTIONS_AGENTS_TITLE = msg("tui.suggestions.agents_title", fallback="Agents")
_SUGGESTIONS_MODELS_TITLE = msg("tui.suggestions.models_title", fallback="Models")
_SUGGESTIONS_PROMPT_HISTORY_TITLE = msg("tui.suggestions.prompt_history_title", fallback="Prompt History")
_SUGGESTIONS_PROMPT_HISTORY_TITLE_MATCHES = msg(
    "tui.suggestions.prompt_history_title_matches",
    fallback="Prompt History · {count} match",
    plural_fallback="Prompt History · {count} matches",
)
_SUGGESTIONS_PROMPT_HISTORY_TITLE_SHOWN_MATCHES = msg(
    "tui.suggestions.prompt_history_title_shown_matches",
    fallback="Prompt History · {shown} of {count} match",
    plural_fallback="Prompt History · {shown} of {count} matches",
)
_SUGGESTIONS_PROMPT_HISTORY_EMPTY = msg("tui.suggestions.prompt_history_empty", fallback="No prompt history yet.")
_SUGGESTIONS_PROMPT_HISTORY_DISABLED = msg(
    "tui.suggestions.prompt_history_disabled",
    fallback="Prompt history is off. Turn on Save prompt history in settings and restart to use it.",
)
_SUGGESTIONS_PROMPT_HISTORY_NO_MATCH = msg(
    "tui.suggestions.prompt_history_no_match",
    fallback="No matching prompts. Try changing or clearing the input.",
)
_SUGGESTIONS_SYSTEM_COMMANDS = msg("tui.suggestions.system_commands", fallback="System Commands")
_SUGGESTIONS_LOADED_SKILLS = msg("tui.suggestions.loaded_skills", fallback="Loaded Skills")
_SUGGESTIONS_PROMPT_SHORTCUTS = msg("tui.suggestions.prompt_shortcuts", fallback="Prompt Shortcuts")
_PROMPT_MISSING_TOOLS = msg(
    "tui.prompt_shortcuts.missing_tools",
    fallback="The current agent is missing tools required by this shortcut: {tools}",
)
_PROMPT_INVALID_REFERENCES = msg(
    "tui.prompt_shortcuts.invalid_references",
    fallback="Could not expand the shortcut safely. The draft was left unchanged.",
)
_PROMPT_HINT_ARGUMENT = msg("tui.prompt_shortcuts.hint.argument", fallback="argument {position}")
_PROMPT_HINT_ARGUMENTS = msg("tui.prompt_shortcuts.hint.arguments", fallback="arguments")
_SUGGESTIONS_SELECTION_GONE = msg(
    "tui.suggestions.selection_gone",
    fallback="The selected suggestion is no longer available after refresh, so no action was taken. "
    "Choose again from the list.",
)
_SUGGESTIONS_SHADOWED = msg("tui.suggestions.shadowed", fallback="shadowed by /{name}")
_SUGGESTIONS_BOUNDED_INDEX = msg(
    "tui.suggestions.bounded_index",
    fallback="More files exist outside this bounded index",
)
_SUGGESTIONS_INDEX_COUNTS = msg(
    "tui.suggestions.index_counts",
    fallback="{file_count} files / {suggestion_count} rows indexed",
)
_COMMAND_DISABLED_TITLE = msg("tui.commands.title.disabled", fallback="Command Disabled")

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from pathlib import Path

    from textual.worker import Worker

    from chrys.app.tui.i18n import LocaleController
    from chrys.app.tui.widgets.chrome.file_scanner import WorkdirPathSuggestion
    from chrys.foundation.events.types import RuntimeSkillDetails


def _newest_unique(history: Sequence[str]) -> list[str]:
    """Return *history* (oldest first) newest first, keeping only the newest copy of each prompt."""
    seen: set[str] = set()
    unique: list[str] = []
    for prompt in reversed(history):
        if prompt not in seen:
            seen.add(prompt)
            unique.append(prompt)
    return unique


@dataclass(frozen=True, slots=True)
class SuggestionCallbacks:
    """Screen-owned effects required by suggestions."""

    notify_warning: Callable[[MessageRef | str, MessageRef | str, float | None], None]
    start_worker: StartWorker
    submit_user_text: Callable[[str], object]
    start_agent_profile_switch: Callable[[str], object]
    start_model_profile_switch: Callable[[str], object]


def _prompt_row_value(shortcut: PromptShortcut) -> str:
    """A shortcut row's value, as typed (``/name``): unique among rows, which a file's path is not
    (a file under two listed folders loads under two names) and a bare name is not (it may be a
    command's or skill's too)."""
    return f"/{shortcut.name}"


class SuggestionHandler:
    """Manages the suggestion list popup lifecycle for /, @, #, and $ triggers.

    Owns suggestion-related state and the slash command definitions.
    Constructed once by the main-screen owner.
    """

    def __init__(
        self,
        *,
        state: MainScreenState,
        services: MainScreenServices,
        view: SuggestionPopupView,
        command_actions: SlashCommandActionPort,
        callbacks: SuggestionCallbacks,
        buddy_view: BuddyCommandView,
        locale_controller: LocaleController | None = None,
    ) -> None:
        self._state = state
        self._services = services
        self._view = view
        self._callbacks = callbacks
        self._locale_controller = locale_controller
        self._suggestion_mode: str | None = None
        self.command_query = ""
        self._file_index: WorkspacePathIndex | None = None
        self._file_query_revision = 0
        self._file_latest_query = ""
        self._file_query_pending: tuple[str, int, bool] | None = None
        # Set by a keystroke's query and cleared once file rows show: the rows after it reset the highlight.
        self._file_query_resets_highlight = False
        self._file_query_worker: Worker[None] | None = None
        self._file_rescan_requested = False
        self._file_warmup_worker: Worker[None] | None = None
        self._prompt_history_revision = 0
        self._prompt_history_index: PromptSearchIndex | None = None
        self._prompt_history_query_revision = 0
        self._prompt_history_pending: tuple[str, int] | None = None
        self._prompt_history_query_worker: Worker[None] | None = None
        self._prompt_history_enabled = True
        # Whether this opening's load finished: a cached index can lack a prompt just submitted.
        self._prompt_history_loaded = False
        # The query and index whose rows are shown; showing them again keeps the selected row.
        self._prompt_history_shown: tuple[str, PromptSearchIndex] | None = None
        # Survives closing the list so reopening it re-normalizes only new prompts;
        # None when the history is too large to keep in memory.
        self._prompt_history_index_cache: PromptSearchIndex | None = None
        # Up/Down and Enter/Tab pressed while a newer query is still ranking or
        # the history still loading, in order; replayed once both are done.
        self._prompt_history_deferred_keys: list[tuple[str, str]] = []
        self._slash_commands: list[SlashCommandDef] = []
        self._active_command: SlashCommandDef | None = None
        self._active_subcommand: str | None = None
        # Read off the event loop, refreshed whenever ``/`` opens the list; only
        # ever used for the folders it was read from (``_shortcuts``).
        self._prompt_shortcuts: list[PromptShortcut] = []
        self._prompt_shortcuts_folders: dict[str, Any] | None = None
        """The folders and switches ``_prompt_shortcuts`` was read under; None before the first read."""
        self._refreshing_call: tuple[str, asyncio.Event] | None = None
        self._prompt_shortcuts_loading: dict[str, Any] | None = None
        """The folders and switches the read in flight is reading under; None when none is out."""
        self._prompt_shortcuts_generation = 0
        self._buddy_command = BuddyCommandController(
            buddy_view,
            render_message=self._render_message,
        )
        self._command_registry = MainSlashCommandRegistry(
            actions=command_actions,
            buddy=self._buddy_command,
            render_message=self._render_message,
        )

    # -------------------------------------------------------------- #
    # Slash command definitions
    # -------------------------------------------------------------- #

    def build_slash_commands(self) -> list[SlashCommandDef]:
        """Build slash command list with bound actions."""
        self._slash_commands = self._command_registry.build()
        return self._slash_commands

    @property
    def buddy_command(self) -> BuddyCommandController:
        """Return the stateful /buddy command controller."""
        return self._buddy_command

    def gc_freeze_block_reason(self) -> GcFreezeBlockReason | None:
        """Block while any suggestion popup is visible."""
        return GcFreezeBlockReason.SUGGESTIONS_VISIBLE if self._view.suggestions_active else None

    def prepare_for_gc_freeze(self) -> None:
        """Keep the acyclic warm file cache installed across freezes."""

    def after_gc_freeze(self) -> None:
        """Suggestion state has no mutable cyclic container to renew."""

    def abort_gc_freeze(self) -> None:
        """Suggestion state has no detached container to restore."""

    def dispatch_slash_command(self, text: str, *, draft: ChatDraft | None = None) -> bool:
        """Try to match and execute a slash command. Returns True if handled."""
        slash = parse_slash_draft(text)
        if slash is None or not slash.name:
            return False
        name = slash.name
        arg = slash.arguments
        for cmd in self._slash_commands:
            if cmd.name == name or name in cmd.aliases:
                if cmd.prepare_dispatch is not None:
                    prepared = cmd.prepare_dispatch(arg, draft)
                    if prepared is None:
                        return False
                    if prepared.restored_draft is not None:
                        self._view.restore_input_draft(prepared.restored_draft)
                        return True
                    arg = prepared.arguments
                if cmd.name in self._disabled_commands():
                    self._warn_disabled_command(cmd)
                    return True
                cmd.action(arg)
                return True
        return False

    # -------------------------------------------------------------- #
    # Suggestion display and filtering
    # -------------------------------------------------------------- #

    def warn_selection_gone(self) -> None:
        self._callbacks.notify_warning(_SUGGESTIONS_SELECTION_GONE.bind(), _SUGGESTIONS_COMMANDS_TITLE.bind(), 3)

    def _warn_disabled_command(self, cmd: SlashCommandDef) -> None:
        """Show the existing command-disabled notice and leave the draft alone."""
        self._callbacks.notify_warning(
            COMMAND_UNAVAILABLE_RUNNING.bind(name=cmd.name),
            _COMMAND_DISABLED_TITLE.bind(),
            3,
        )

    def reject_disabled_command(self, token: str) -> bool:
        """Warn and stop a typed command name that a running turn disables."""
        if not self._state.run.agent_running or self._state.transition_busy:
            return False
        cmd = self._command_for_token(token)
        if cmd is None or cmd.name not in self._disabled_commands():
            return False
        self._warn_disabled_command(cmd)
        return True

    def _disabled_commands(self) -> set[str]:
        """Return command names that should be disabled in the current state."""
        if self._state.transition_busy:
            return {cmd.name for cmd in self._slash_commands}
        if not self._state.run.agent_running:
            return set()
        return {cmd.name for cmd in self._slash_commands if not cmd.allow_while_running}

    def refresh_command_availability(self) -> None:
        """Re-sync an open suggestion popup when transition busyness changes."""
        if self._suggestion_mode == "commands":
            self.on_text_changed(self._view.input_value(), keep_selection=True)
        elif self._suggestion_mode in {"agents", "models"} and self._state.transition_busy:
            self.dismiss_suggestions()

    def _visible_slash_commands(self) -> list[SlashCommandDef]:
        """Return slash commands that should appear in the suggestion list."""
        for cmd in self._slash_commands:
            if cmd.name == "resume":
                cmd.hidden = not self._services.state_store
        return [cmd for cmd in self._slash_commands if not cmd.hidden]

    def _show_suggestions(
        self,
        mode: str,
        items: Sequence[SuggestionItem | tuple[str, str | Content]],
        disabled: set[str] | None = None,
    ) -> None:
        """Show the suggestion list, optionally hiding the status bar."""
        if mode != "files":
            self._invalidate_file_query_results()
        if mode != "history":
            self._invalidate_prompt_history_results()

        self._suggestion_mode = mode
        self._view.show_suggestions(mode, list(items), disabled=disabled, title=self._suggestion_title(mode))

    def _show_suggestions_loading(self, mode: str) -> None:
        """Open *mode* immediately with no selectable rows until results are ready."""
        if mode != "files":
            self._invalidate_file_query_results()
        if mode != "history":
            self._invalidate_prompt_history_results()

        self._suggestion_mode = mode
        self._view.show_suggestions_loading(mode, title=self._suggestion_title(mode))

    def _suggestion_title(self, mode: str) -> str:
        """Border title for the suggestion popup; files mode names its scan root."""
        if mode == "files":
            return self._render_message(_SUGGESTIONS_FILES_TITLE.bind(root=self._current_file_root()))
        definition = {
            "commands": _SUGGESTIONS_COMMANDS_TITLE,
            "agents": _SUGGESTIONS_AGENTS_TITLE,
            "models": _SUGGESTIONS_MODELS_TITLE,
            "history": _SUGGESTIONS_PROMPT_HISTORY_TITLE,
        }.get(mode)
        return "" if definition is None else self._render_message(definition.bind())

    def _render_message(self, reference: MessageRef) -> str:
        controller = self._locale_controller
        if controller is None:
            return format_message(reference)
        return render_str(controller.localizer, reference)

    def dismiss_suggestions(self) -> None:
        """Hide the suggestion list and restore status bar."""
        self._invalidate_file_query_results()
        self._invalidate_prompt_history_results()
        self._view.hide_suggestions()
        self._suggestion_mode = None
        self.command_query = ""
        self._active_command = None
        self._active_subcommand = None

    def _invalidate_prompt_history_results(self) -> None:
        """Invalidate an in-flight prompt-history load or query and drop loaded entries."""
        self._prompt_history_revision += 1
        self._prompt_history_index = None
        self._prompt_history_query_revision += 1
        self._prompt_history_pending = None
        self._prompt_history_deferred_keys = []
        self._prompt_history_loaded = False
        self._prompt_history_shown = None

    @staticmethod
    def _prompt_history_label(match: PromptMatch) -> tuple[str, tuple[tuple[int, int], ...]]:
        """Render the preview windows of a ranked prompt as one row and locate its matches in it.

        Line breaks show as ``↵`` (a trailing one is dropped, as ``splitlines``
        does), control characters are replaced, and an ellipsis marks text cut
        before, between or after the windows. The last window runs on to its
        tail, past the row's edge, so a highlighted row scrolls on from the
        match. The spans are ranges of the returned label.
        """
        prompt = match.prompt
        parts: list[str] = []
        spans: list[tuple[int, int]] = []
        length = 0

        def add(text: str, *, matched: bool = False) -> None:
            nonlocal length
            if matched:
                spans.append((length, length + len(text)))
            parts.append(text)
            length += len(text)

        def add_text(low: int, high: int) -> None:
            position = low
            for span_low, span_high in match.spans:
                span_low, span_high = max(span_low, position), min(span_high, high)
                if span_low >= span_high:
                    continue
                if span_low > position:
                    add(sanitize_legacy_scalar(prompt[position:span_low]))
                add(sanitize_legacy_scalar(prompt[span_low:span_high]), matched=True)
                position = span_high
            if position < high:
                add(sanitize_legacy_scalar(prompt[position:high]))

        previous_end = 0
        windows = [*match.windows[:-1], (match.windows[-1][0], match.tail_end)]
        for start, end in windows:
            if start > previous_end or (start > 0 and not parts):
                add("…")
            position = start
            for separator in LINE_SEPARATOR_RE.finditer(prompt, start, end):
                add_text(position, separator.start())
                position = separator.end()
                # The LF of a CRLF whose CR fell before the window was already shown with it.
                if position < len(prompt) and prompt[separator.start() - 1 : separator.end()] != "\r\n":
                    add(LINE_BREAK)
            add_text(position, end)
            previous_end = end
        if previous_end < len(prompt):
            add("…")
        return "".join(parts), tuple(spans)

    def _enqueue_prompt_history_query(self, query: str) -> None:
        """Record *query* as the latest history search and make sure a query loop will run it.

        Ranking scans every loaded entry and entries have no length limit, so it
        runs off the event loop; keystrokes that arrive meanwhile coalesce into
        the newest pending query, and results for any older query are dropped.
        """
        self._prompt_history_query_revision += 1
        self._prompt_history_pending = (query, self._prompt_history_query_revision)
        if self._prompt_history_index is None or self._prompt_history_query_active():
            return
        self._prompt_history_query_worker = self._view.run_suggestion_worker(
            self._run_prompt_history_query_loop(),
            name="prompt-history-query",
            group="prompt-history",
        )

    def _prompt_history_query_active(self) -> bool:
        """Return whether a history query loop is running; at most one ever is."""
        worker = self._prompt_history_query_worker
        return worker is not None and not worker.is_finished

    async def _run_prompt_history_query_loop(self) -> None:
        """Rank the newest pending history query in a thread until none is pending.

        Closing the list or a newer query makes the search in its thread stop
        at the next prompt, and the loop goes on to whatever is pending then,
        including the query of a list reopened meanwhile.
        """
        while self._prompt_history_pending is not None:
            query, revision = self._prompt_history_pending
            self._prompt_history_pending = None
            index = self._prompt_history_index
            if index is None:
                return
            result = await asyncio.to_thread(
                index.search,
                query,
                limit=_PROMPT_HISTORY_DISPLAY_LIMIT,
                cells=self._view.suggestion_row_cells() or _PROMPT_HISTORY_FALLBACK_CELLS,
                head_chars=_PROMPT_HISTORY_LABEL_MAX_CHARS,
                # Read from the search thread; the int read needs no lock.
                should_stop=lambda revision=revision: revision != self._prompt_history_query_revision,
            )
            if self._prompt_history_result_current(revision, index):
                items = await asyncio.to_thread(self._prompt_history_items, result.matches)
                if not self._prompt_history_result_current(revision, index):
                    continue
                self._show_prompt_history_matches(index, items, result, query=query)
                if self._prompt_history_pending is None and self._prompt_history_loaded:
                    self._replay_deferred_prompt_history_keys()

    def _prompt_history_result_current(self, revision: int, index: PromptSearchIndex) -> bool:
        """Return whether a result for *revision* on *index* may still update the open history list."""
        return (
            revision == self._prompt_history_query_revision
            and index is self._prompt_history_index
            and self._view.is_attached
            and self._suggestion_mode == "history"
        )

    @classmethod
    def _prompt_history_items(cls, matches: list[PromptMatch]) -> list[SuggestionItem]:
        """Build the rows for ranked *matches*; runs in a thread, off the event loop."""
        items: list[SuggestionItem] = []
        for match in matches:
            label, spans = cls._prompt_history_label(match)
            items.append(
                SuggestionItem(value=match.prompt, label=label, kind="history", marquee_start=0, match_spans=spans)
            )
        return items

    def _prompt_history_title(self, result: PromptSearchResult, *, shown: int, filtered: bool) -> str:
        """Name the list, and while a query filters it, how many prompts matched."""
        if not filtered or result.total == 0:
            return self._suggestion_title("history")
        if result.total > shown:
            return self._render_message(
                _SUGGESTIONS_PROMPT_HISTORY_TITLE_SHOWN_MATCHES.bind(count=result.total, shown=str(shown))
            )
        return self._render_message(_SUGGESTIONS_PROMPT_HISTORY_TITLE_MATCHES.bind(count=result.total))

    def _show_prompt_history_matches(
        self, index: PromptSearchIndex, items: list[SuggestionItem], result: PromptSearchResult, *, query: str
    ) -> None:
        """Show ranked rows from *index*, saying why when there are none.

        Rows refit to a new width keep the selected prompt and scroll position,
        so a held Enter picks what the user saw; a new query or newly loaded
        prompts start again from the best match.
        """
        shown = self._prompt_history_shown
        refit = shown is not None and shown[0] == query and shown[1] is index
        self._prompt_history_shown = (query, index)
        if not self._prompt_history_enabled:
            empty = _SUGGESTIONS_PROMPT_HISTORY_DISABLED
        elif len(index):
            empty = _SUGGESTIONS_PROMPT_HISTORY_NO_MATCH
        else:
            empty = _SUGGESTIONS_PROMPT_HISTORY_EMPTY
        self._view.update_suggestions(
            items,
            title=self._prompt_history_title(result, shown=len(items), filtered=bool(query.split())),
            empty_text=self._render_message(empty.bind()),
            keep_selection=refit,
        )

    def _defer_prompt_history_key(self, action: str, argument: str) -> bool:
        """Hold a list key until the newest history results are shown; return whether it was held.

        Results arrive after the keystroke that asked for them, and the first
        ones after the history loads, so moving or selecting at once would act
        on rows of an older query or on none at all. Rows from a cached index
        wait for the load too, since it can lack a prompt submitted just now.
        """
        if self._suggestion_mode != "history":
            return False
        loading = self._prompt_history_index is None or not self._prompt_history_loaded
        if not loading and self._prompt_history_pending is None and not self._prompt_history_query_active():
            return False
        self._prompt_history_deferred_keys.append((action, argument))
        return True

    def _replay_deferred_prompt_history_keys(self) -> None:
        """Apply held Up/Down and Enter/Tab, in order, to the rows just shown."""
        keys, self._prompt_history_deferred_keys = self._prompt_history_deferred_keys, []
        for action, argument in keys:
            if action == "move":
                self._view.move_suggestion_cursor(argument)
            else:
                # Selecting closes the list, so nothing held after it applies.
                self._view.select_highlighted_suggestion(execute=argument == "execute")
                return

    def start_prompt_history(self) -> int:
        """Open prompt history synchronously and return its load revision.

        With prompts indexed by an earlier opening, those are searched at once
        while the load checks for new ones, so reopening shows no loading state.
        """
        self._invalidate_prompt_history_results()
        revision = self._prompt_history_revision
        self._show_suggestions_loading("history")
        cached = self._prompt_history_index_cache
        if cached is not None:
            self._prompt_history_index = cached
            self._enqueue_prompt_history_query(self._view.input_value())
        return revision

    async def show_prompt_history_async(self, *, revision: int | None = None) -> None:
        """Load the newest global prompt-history entries and show those matching the input text."""
        if revision is None:
            revision = self.start_prompt_history()
        elif revision != self._prompt_history_revision or self._suggestion_mode != "history":
            return
        history = await self._view.load_prompt_history(max_entries=_PROMPT_HISTORY_SEARCH_LIMIT)
        if (
            revision != self._prompt_history_revision
            or not self._view.is_attached
            or self._suggestion_mode != "history"
        ):
            return
        self._prompt_history_enabled = self._view.prompt_history_enabled()
        prompts = _newest_unique(history)
        index = await asyncio.to_thread(partial(PromptSearchIndex, prompts, previous=self._prompt_history_index_cache))
        if (
            revision != self._prompt_history_revision
            or not self._view.is_attached
            or self._suggestion_mode != "history"
        ):
            return
        self._prompt_history_loaded = True
        shown = self._prompt_history_index
        if shown is not None and index.same_prompts(shown):
            # Nothing changed: keep the index being searched, whose results must still be shown.
            if self._prompt_history_pending is None and not self._prompt_history_query_active():
                self._replay_deferred_prompt_history_keys()
            return
        self._prompt_history_index = index
        small = sum(len(prompt) for prompt in prompts) <= _PROMPT_HISTORY_CACHE_MAX_CHARS
        self._prompt_history_index_cache = index if small else None
        # Typing during the load was recorded only as input text; search what is there now.
        self._enqueue_prompt_history_query(self._view.input_value())

    # -------------------------------------------------------------- #
    # Trigger handlers (called by thin @on forwarders in MainScreen)
    # -------------------------------------------------------------- #

    def on_slash_triggered(self, *, refresh: bool = True) -> None:
        """Show slash command suggestions, then reread prompt shortcuts in the background."""
        self._show_suggestions("commands", self._all_command_items(), disabled=self._disabled_commands())
        # A burst of keys can reach the text area before this trigger is handled.
        # Filter the current draft even when its Changed messages preceded the popup.
        text = self._view.input_value()
        self.command_query = text
        if text.lstrip() not in ("/", "\uff0f"):
            self.on_text_changed(text)
        if refresh:
            self.refresh_prompt_shortcuts()

    def on_slash_query_changed(self, text: str, *, refresh: bool = True) -> None:
        """Reopen the command list for a ``/name`` draft when the list would stay open for it.

        Uses the same test that keeps an open list open, so a path or comment
        (``/Users/me``) never makes the list flash open and shut per keystroke.
        """
        if self._suggestion_mode is not None or self._view.suggestions_active:
            return
        text = text.lstrip()
        if (
            text not in ("/", "\uff0f")
            and not is_slash_command_candidate(text)
            and not self._matches_skill_or_shortcut(text)
        ):
            return
        # Opening filters by the live draft.
        self.on_slash_triggered(refresh=refresh)

    def _exact_command_value(self, query: str, typed: TypedName) -> str | None:
        """The row a fully typed name would run: the one :meth:`resolve_typed_name` names.

        The groups are listed in another order, so without this the first
        row, possibly a same-named shortcut, would be the one Enter picks.
        """
        if not query:
            return None
        if typed.kind == "command":
            command = self._command_for_token(query)
            return command.name if command is not None else None
        if typed.kind == "skill":
            return query
        return _prompt_row_value(typed.shortcut) if typed.shortcut is not None else None

    def _all_command_items(self) -> list[SuggestionItem]:
        """Every row the bare ``/`` list shows: system commands, prompt shortcuts, then skills."""
        items = self._command_suggestion_items(self._visible_slash_commands(), self._disabled_commands())
        items.extend(self._prompt_shortcut_suggestion_items(self._known_shortcuts()))
        items.extend(self._runtime_skill_suggestion_items())
        return items

    def _command_suggestion_items(
        self,
        commands: list[SlashCommandDef],
        disabled: set[str],
    ) -> list[SuggestionItem]:
        """Build grouped slash-command suggestion items."""
        items: list[SuggestionItem] = []
        for cmd in commands:
            description = self._render_message(cmd.description)
            items.append(
                SuggestionItem(
                    value=cmd.name,
                    # The second separator space carries the dim style: when the
                    # row is highlighted (reverse video), the bright-to-gray
                    # boundary then splits evenly between name and description.
                    label=Content.assemble(f"/{cmd.name} ", (" " + description, "dim")),
                    section=self._render_message(_SUGGESTIONS_SYSTEM_COMMANDS.bind()),
                    kind="command",
                    disabled=cmd.name in disabled,
                    marquee_start=len(f"/{cmd.name}  ") if description else None,
                )
            )
        return items

    def _skill_routes(self, skills: list[RuntimeSkillDetails] | None = None) -> dict[str, RuntimeSkillDetails]:
        source = self._state.runtime.details.skill_details if skills is None else skills
        return {name: skill for skill in source for name in (skill.name, skill.qualified_route) if name}

    def _runtime_skill_suggestion_items(
        self, skills: list[RuntimeSkillDetails] | None = None, *, query: str = ""
    ) -> list[SuggestionItem]:
        """Offer the qualified route even when a command shadows the short name."""
        from chrys.app.tui.widgets.chrome.file_scanner import fuzzy_filter

        items: list[SuggestionItem] = []
        routes = self._skill_routes(skills)
        names = fuzzy_filter(query, list(routes), max_results=20) if query else list(routes)
        for name in names:
            skill = routes[name]
            shadowing_command = self._command_for_token(name)
            items.append(
                SuggestionItem(
                    value=name,
                    label=self._runtime_skill_label(name, skill.description),
                    section=self._render_message(_SUGGESTIONS_LOADED_SKILLS.bind()),
                    kind="skill",
                    disabled=shadowing_command is not None,
                    disabled_reason=(
                        self._render_message(_SUGGESTIONS_SHADOWED.bind(name=shadowing_command.name))
                        if shadowing_command is not None
                        else ""
                    ),
                    marquee_start=len(f"/{name}  ") if skill.description.strip() else None,
                )
            )
        return items

    @staticmethod
    def _runtime_skill_label(name: str, description: str) -> Content:
        """Build a literal-text label from user-authored skill metadata."""
        description = description.strip()
        label = Text.assemble(f"/{name}")
        if description:
            # Second separator space styled dim — see _command_suggestion_items.
            label.append(" ")
            label.append(Text(" " + description, style="dim"))
        return Content.from_rich_text(label)

    def _command_for_token(self, token: str) -> SlashCommandDef | None:
        """Return the slash command that would handle *token*, including aliases."""
        for cmd in self._slash_commands:
            if cmd.name == token or token in cmd.aliases:
                return cmd
        return None

    # -------------------------------------------------------------- #
    # Prompt shortcuts
    # -------------------------------------------------------------- #

    def refresh_shortcut_call(self, name: str) -> asyncio.Event | None:
        """Refresh before a call can send an outdated template or switch to the wrong target."""
        if self._command_for_token(name) or name in self._skill_routes():
            return None
        self.refresh_prompt_shortcuts()
        ready = asyncio.Event()
        self._refreshing_call = name.casefold(), ready
        return ready

    def refresh_prompt_shortcuts(self) -> None:
        """Reread prompt shortcut files off the event loop for the current workspace; the newest read wins."""
        if not self._view.is_attached:
            return
        folders = self._prompt_shortcut_folders()
        if folders == self._prompt_shortcuts_loading:
            # A read under these folders is already out; it is fresh enough.
            return
        self._prompt_shortcuts_generation += 1
        self._prompt_shortcuts_loading = folders
        self._view.run_suggestion_worker(
            self._load_prompt_shortcuts(
                self._prompt_shortcuts_generation, folders, partial(load_prompt_shortcuts, **folders)
            ),
            name="prompt-shortcuts",
            group="prompt-shortcuts",
        )

    def refresh_open_choices(self) -> None:
        """Refilter an open subcommand argument list after what it lists was reread."""
        if (
            self._suggestion_mode == "subcommands"
            and self._active_subcommand is not None
            and self._view.suggestions_active
        ):
            self.on_text_changed(self._view.input_value(), keep_selection=True)

    def follow_prompt_shortcut_folders(self) -> None:
        """Start a read when the folders in force differ from those last read, so a pasted ``/name`` expands at once."""
        if self._view.is_attached and self._prompt_shortcut_folders() != self._prompt_shortcuts_folders:
            self.refresh_prompt_shortcuts()

    def _shortcuts(self) -> list[PromptShortcut] | None:
        """The shortcuts read for the current workspace; None while they are still being read.

        A list read for another workspace is never shown or expanded: its
        files may not apply here. A workspace change starts a new read; a
        refresh for the same workspace keeps the list meanwhile. None ("not known yet") is not "none there":
        a typed ``/name`` that may be a shortcut waits for it
        (:meth:`resolve_typed_name`).
        """
        folders = self._prompt_shortcut_folders()
        if folders == self._prompt_shortcuts_folders:
            return self._prompt_shortcuts
        if folders != self._prompt_shortcuts_loading:
            self.refresh_prompt_shortcuts()
        return None

    def _known_shortcuts(self) -> list[PromptShortcut]:
        """The shortcuts to show or match now: none while they are still being read."""
        return [command for command in self._shortcuts() or [] if not self._missing_tools(command)]

    def _missing_tools(self, command: PromptShortcut) -> tuple[str, ...]:
        if not command.uses:
            return ()
        from chrys.service.plugins.resolver import missing_shortcut_tools

        return missing_shortcut_tools(command.uses, self._state.runtime.details.extensions)

    def resolve_draft_name(self, draft: ChatDraft, source: CommandSource) -> TypedName:
        """Look up a composer's source using the owning draft's refresh policy."""
        return self.resolve_typed_name(source, expanded=draft.owner is not None)

    def resolve_typed_name(self, text: str | CommandSource, *, expanded: bool = False) -> TypedName:
        """What a typed ``/name arguments`` names: the one answer every way of sending or expanding acts on.

        A typed name resolves to the first of: system command (or alias),
        loaded skill, prompt shortcut (names compared case-insensitively, as
        the loader dedupes them). Skills come before shortcuts because a skill
        row only fills in ``/name`` and is resolved by name when sent; a
        shortcut row expands its own file when chosen and never needs this.
        While the shortcuts for the folders in force are still being read, a
        name that is no command or skill is ``pending``: acted on now, a
        shortcut would go to the model as plain text, unexpanded.

        Only composer sources carry argument offsets and reference identities.
        An already expanded body checks for actions in the current table, even
        during a same-folder refresh. New invocations wait on a miss, and a
        whole pasted invocation also waits for its own refresh on a hit.
        """
        source = text if isinstance(text, CommandSource) else CommandSource(text, None, parse_slash_draft(text.strip()))
        slash = source.slash
        if slash is None or not slash.name:
            return TypedName("none")
        name, arguments = slash.name, slash.arguments
        if self._command_for_token(name) is not None:
            return TypedName("command")
        if name in self._skill_routes():
            return TypedName("skill")
        shortcuts = self._shortcuts()
        if shortcuts is None:
            return TypedName("pending")
        key = name.casefold()
        shortcut = next((c for c in shortcuts if c.name.casefold() == key), None)
        if (
            self._prompt_shortcuts_loading is not None
            and (shortcut is None or (self._refreshing_call is not None and key == self._refreshing_call[0]))
            and not expanded
            and isinstance(text, CommandSource)
            and self.prompt_shortcut_direct_send_enabled()
        ):
            return TypedName("pending")
        if shortcut is None:
            return TypedName("none")
        if missing := self._missing_tools(shortcut):
            return TypedName("unavailable", missing_tools=missing)
        offset = 0 if source.materialized is not None else source.source_start
        return TypedName(
            "shortcut",
            shortcut,
            arguments,
            arguments_start=offset + slash.arguments_start if offset is not None else None,
            materialized=source.materialized,
        )

    def prompt_shortcut_sources_loader(self) -> Callable[[], list[tuple[Path, list[PromptShortcut]]]]:
        """A blocking read of the shortcuts by source folder for the current workspace, as the / list reads them."""
        return partial(prompt_shortcut_sources, **self._prompt_shortcut_folders())

    def _prompt_shortcut_folders(self) -> dict[str, Any]:
        """Where the loader reads shortcuts from for the current workspace."""
        workspace = self._state.workspace.membership
        folders = prompt_shortcut_folders(
            self._current_file_root(),
            [directory.path for directory in workspace.working_dirs] if workspace is not None else (),
            include_managed=True,
        )
        folders["extensions"] = self._state.runtime.details.extensions
        return folders

    async def _load_prompt_shortcuts(
        self, generation: int, folders: dict[str, Any], load: Callable[[], list[PromptShortcut]]
    ) -> None:
        try:
            commands = await run_abandonable("icode-prompt-shortcuts", load)
        except asyncio.CancelledError:
            # A read that never lands is not one out: the next ask for these folders starts another.
            if generation == self._prompt_shortcuts_generation:
                self._prompt_shortcuts_loading = None
            raise
        except Exception:
            # A worker error would exit the App; a broken shortcut directory must not.
            logger.exception("Prompt shortcuts: loading failed")
            # Read, and none found: a /name waiting on this read must not wait forever.
            commands = []
        finally:
            if generation == self._prompt_shortcuts_generation and self._refreshing_call is not None:
                self._refreshing_call[1].set()
                self._refreshing_call = None
        if generation != self._prompt_shortcuts_generation:
            return
        self._prompt_shortcuts_loading = None
        if folders != self._prompt_shortcut_folders():
            return
        unchanged = folders == self._prompt_shortcuts_folders and commands == self._prompt_shortcuts
        self._prompt_shortcuts = commands
        self._prompt_shortcuts_folders = folders
        if unchanged or not self._view.is_attached:
            # Nothing to show, or no screen to show it on: a read can land
            # while the screen is being torn down, its widgets already gone.
            return
        if self._suggestion_mode == "commands" and self._view.suggestions_active:
            self.on_text_changed(self._view.input_value(), keep_selection=True)

    def _prompt_shortcut_suggestion_items(self, commands: Sequence[PromptShortcut]) -> list[SuggestionItem]:
        """Build prompt-shortcut rows.

        A row expands its own file when chosen, whatever a system command or
        skill of the same name does, so no row is ever disabled.
        """
        return [
            SuggestionItem(
                value=_prompt_row_value(command),
                label=self._prompt_shortcut_label(command),
                section=self._render_message(_SUGGESTIONS_PROMPT_SHORTCUTS.bind()),
                kind="prompt",
                marquee_start=len(f"/{command.name}  ") if command.description else None,
            )
            for command in commands
        ]

    @staticmethod
    def _prompt_shortcut_label(command: PromptShortcut) -> Content:
        """Build a literal-text label from user-authored shortcut metadata."""
        label = Text.assemble(f"/{sanitize_legacy_scalar(command.name)}")
        description = sanitize_legacy_scalar(command.description).strip()
        if description:
            # Second separator space styled dim — see _command_suggestion_items.
            label.append(" ")
            label.append(Text(" " + description, style="dim"))
        return Content.from_rich_text(label)

    def _prompt_shortcuts_matching(self, query: str) -> list[PromptShortcut]:
        """Return shortcuts whose name matches *query*, best first; the loader keeps one per name."""
        from chrys.app.tui.widgets.chrome.file_scanner import fuzzy_filter

        by_name = {command.name: command for command in self._known_shortcuts()}
        names = fuzzy_filter(query, list(by_name), max_results=20) if query else list(by_name)
        return [by_name[name] for name in names]

    def _matches_skill_or_shortcut(self, text: str) -> bool:
        """Keep a bare query for a loaded skill or shortcut even when it is not a built-in command name."""
        slash = parse_slash_draft(text)
        if slash is None or not slash.bare or not slash.name:
            return False
        from chrys.app.tui.widgets.chrome.file_scanner import fuzzy_filter

        names = list(self._skill_routes())
        return bool(fuzzy_filter(slash.name, names) or self._prompt_shortcuts_matching(slash.name))

    def _prompt_shortcut_for_value(self, value: str) -> PromptShortcut | None:
        """Return the shortcut a row stands for (:func:`_prompt_row_value`)."""
        return next((c for c in self._known_shortcuts() if _prompt_row_value(c) == value), None)

    @property
    def prompt_shortcuts_loading(self) -> bool:
        """Cached rows are available for preview, but not for direct submission."""
        return self._prompt_shortcuts_loading is not None

    def prompt_shortcut_direct_send_enabled(self) -> bool:
        """Whether the user's Safety setting lets ready shortcut submits skip the composer preview."""
        handle = self._services.settings_handle
        return handle is not None and bool(handle.settings.prompt_shortcuts_direct_send)

    def direct_submit_name(self, draft: ChatDraft, sent: str) -> TypedName | None:
        """Return the source route if this expansion can skip preview, otherwise None.

        The expanded draft is judged as it would be sent: no unfilled field, non-empty text, and no
        body that would route as another slash command, skill or shortcut, both in its command source
        and in the stripped sent text the dispatcher reads (a folded label or leading whitespace can
        hide one from the source). Text that only resembles a slash command stays message text, as a
        second Enter sends it. Managed shortcuts keep their message meaning, so their body never
        counts as a command. Commands and target switches are routed by the prompt card after this
        check.
        """
        owner = draft.owner
        if owner is None or draft.fields or not sent:
            return None
        if owner.plugin_pin is not None:
            return TypedName("none")

        def routes_as_slash(source: CommandSource, typed: TypedName) -> bool:
            slash = source.slash
            if slash is None or not slash.name:
                return False
            kind = typed.kind
            if kind == "command":
                return is_slash_command_candidate(sent)
            return slash.name == "btw" or kind != "none"

        source = draft.command_source()
        typed = self.resolve_draft_name(draft, source)
        if routes_as_slash(source, typed):
            return None
        # The final text can reveal an action, but only the source determines the submit channel.
        if source.text != sent:
            final = ChatDraft(sent).command_source()
            if routes_as_slash(final, self.resolve_draft_name(draft, final)):
                return None
        return typed

    def build_shortcut_draft(
        self,
        command: PromptShortcut,
        arguments: str,
        *,
        draft: ChatDraft | None = None,
        arguments_start: int | None = None,
    ) -> ChatDraft | None:
        """Build the expanded draft for *command* without writing it into the composer."""
        # The file's text reaches the terminal through the input bar: no escape or control codes, tabs kept.
        # A label in the arguments is one argument, as it is one unit in the draft;
        # the expansion keeps every offset, so its fields still line up.
        template = sanitize_terminal_block(command.template)
        snapshot = draft if draft is not None else self._view.input_draft()
        try:
            expansion, carried, typed_arguments = self._expand_sourced_prompt_shortcut(
                command, template, arguments, snapshot, arguments_start
            )
        except ValueError:
            self._callbacks.notify_warning(
                _PROMPT_INVALID_REFERENCES.bind(),
                _SUGGESTIONS_PROMPT_SHORTCUTS.bind(),
                5,
            )
            return None
        typed_text = ""
        if command.plugin_pin is not None:
            typed_text = f"/{command.name} {typed_arguments}".rstrip()
        owner = ShortcutIntent(
            command.name,
            command.agent,
            command.model,
            path=command.path,
            plugin_pin=command.plugin_pin,
            typed_text=typed_text,
        )
        # Match the composer before classification and queue ownership. Bound payloads
        # are not editor text and must retain their original line breaks.
        return ChatDraft(written_text(expansion.text), tuple(expansion.fields), owner, carried)

    def build_typed_shortcut_draft(self, typed: TypedName, draft: ChatDraft | None) -> ChatDraft | None:
        """Bind argument offsets to the same text for preview and direct send."""
        if typed.shortcut is None:
            return None
        return self.build_shortcut_draft(
            typed.shortcut, typed.arguments, draft=typed.materialized or draft, arguments_start=typed.arguments_start
        )

    def _expand_sourced_prompt_shortcut(
        self,
        command: PromptShortcut,
        template: str,
        arguments: str,
        snapshot: ChatDraft,
        arguments_start: int | None,
    ) -> tuple[PromptExpansion, DraftReferences, str]:
        active = self._argument_references(snapshot, arguments, arguments_start)
        expansion = expand_template(
            template,
            arguments,
            default_hint=self._default_prompt_hint,
            references=tuple((item.start, item.end, index) for index, item in enumerate(active)),
        )
        output_labels: list[ReferenceLabel] = []
        previous_end = 0
        for start, end, occurrence in expansion.references:
            if occurrence < 0 or occurrence >= len(active):
                raise ValueError("output reference occurrence index is unknown")
            entry = active[occurrence].reference
            if start < previous_end or start < 0 or end <= start or end > len(expansion.text):
                raise ValueError("output reference spans are out of order or bounds")
            if expansion.text[start:end] != entry.label:
                raise ValueError("output reference span does not match its entry label")
            output_labels.append(ReferenceLabel(entry, start, end))
            previous_end = end
        carried = snapshot.references.at(tuple(output_labels))
        typed_arguments = arguments
        if command.plugin_pin is not None and active:
            local_references = snapshot.references.at(
                tuple(ReferenceLabel(item.reference, item.start, item.end) for item in active)
            )
            typed_arguments = expand_references(arguments, local_references)
        return expansion, carried, typed_arguments

    @staticmethod
    def _argument_references(
        snapshot: ChatDraft, arguments: str, arguments_start: int | None
    ) -> tuple[_ArgumentReference, ...]:
        if arguments_start is not None and (
            arguments_start < 0
            or arguments_start + len(arguments) > len(snapshot.text)
            or snapshot.text[arguments_start : arguments_start + len(arguments)] != arguments
        ):
            raise ValueError("shortcut arguments do not match the draft source")
        if arguments_start is None or not snapshot.references:
            return ()
        bound = snapshot.references.bound
        if bound is None:
            return ()
        previous_end = 0
        for item in bound:
            if item.start < 0 or item.end <= item.start or item.end > len(snapshot.text):
                raise ValueError("reference span out of draft bounds")
            if item.start < previous_end:
                raise ValueError("reference spans are unsorted or overlapping")
            previous_end = item.end
        current_by_identity = {id(entry.identity): entry for entry in snapshot.references.entries}
        arguments_end = arguments_start + len(arguments)
        active: list[_ArgumentReference] = []
        for item in bound:
            if item.end <= arguments_start or item.start >= arguments_end:
                continue
            if item.start < arguments_start or item.end > arguments_end:
                raise ValueError("reference span crosses the argument slice")
            text = snapshot.text[item.start : item.end]
            if text != item.reference.label:
                continue
            current = current_by_identity.get(id(item.reference.identity))
            if current is None or current.label != text:
                continue
            active.append(_ArgumentReference(item.start - arguments_start, item.end - arguments_start, current))
        return tuple(active)

    def _default_prompt_hint(self, position: int | None) -> str:
        if position is None:
            return self._render_message(_PROMPT_HINT_ARGUMENTS.bind())
        return self._render_message(_PROMPT_HINT_ARGUMENT.bind(position=position))

    def expand_typed_name(self, typed: TypedName, draft: ChatDraft | None = None) -> bool:
        """Handle a typed shortcut, keeping the draft intact if its tools are missing."""
        if typed.kind == "unavailable":
            self.dismiss_suggestions()
            self._callbacks.notify_warning(
                _PROMPT_MISSING_TOOLS.bind(tools=", ".join(typed.missing_tools)),
                _SUGGESTIONS_PROMPT_SHORTCUTS.bind(),
                5,
            )
            return True
        if typed.shortcut is None:
            return False
        self.dismiss_suggestions()
        expanded = self.build_typed_shortcut_draft(typed, draft)
        if expanded is not None:
            self._view.expand_prompt_in_input(expanded)
        return True

    def on_file_triggered(self) -> None:
        """Show file search suggestions."""
        self._file_latest_query = ""
        self._invalidate_file_query_results()
        index = self._file_index_for(self._current_file_root())
        snapshot = index.snapshot
        if snapshot is None:
            self._show_suggestions_loading("files")
        else:
            # The resident snapshot answers at once, even a stale one; the worker
            # below rescans in the background and swaps the result in.
            self._show_suggestions(
                "files", self._file_suggestion_items(snapshot.head(limit=_SUGGESTION_QUERY_LIMIT), index=snapshot)
            )
        # A burst of keys can reach the text area before this trigger is handled, and their
        # Changed messages found no list to filter: filter by what follows the ``@`` now.
        text = self._view.input_value()
        start = completion_token_start(text, "@")
        if start is not None and start + 1 < len(text):
            self.on_text_changed(text)
        if snapshot is not None and index.current:
            return
        self._callbacks.start_worker(self.show_file_suggestions_async)

    def on_agent_triggered(self) -> None:
        """Show agent profile suggestions."""
        if self._state.run.agent_running or self._state.transition_busy or self._services.execution_busy():
            return
        items, disabled = self._get_agent_items()
        self._show_suggestions("agents", items, disabled=disabled)
        # As for ``/``: keys typed in a burst changed the draft before the list opened.
        text = self._view.input_value()
        if text not in ("#", "\uff03"):
            self.on_text_changed(text)

    def _get_agent_items(self, text: str = "") -> tuple[list[SuggestionItem], set[str]]:
        """Build suggestion items and disabled set from available agent profiles.

        A bare ``#`` lists every agent; a query keeps the best matches, one row per agent.
        """
        registry = self._services.agent_registry
        if registry is None:
            return [], set()
        profiles = registry.list_profiles()
        query = text.lstrip("#\uff03")
        if query:
            from chrys.app.tui.widgets.chrome.file_scanner import fuzzy_filter

            by_name = {p.name: p for p in profiles}
            aliases: dict[str, list[str]] = {}
            for p in profiles:
                for name in {p.name, p.display_name or p.name}:
                    aliases.setdefault(name, []).append(p.name)
            matches = fuzzy_filter(query, list(aliases), max_results=len(aliases))
            # Each profile ranks at its best matching name and occupies one row.
            names = dict.fromkeys(name for alias in matches for name in aliases[alias])
            profiles = [by_name[name] for name in islice(names, _SUGGESTION_QUERY_LIMIT)]
        items: list[SuggestionItem] = []
        disabled: set[str] = set()
        for p in profiles:
            label = p.display_name or p.name
            is_current = p.name == self._state.runtime.active_registry_name
            prefix = "◦ " if is_current else "  "
            items.append(
                SuggestionItem(
                    value=p.name,
                    label=Content.assemble(f"{prefix}{label} ", (" " + p.description, "dim")),
                    marquee_start=len(f"{prefix}{label}  ") if p.description else None,
                )
            )
            if is_current:
                disabled.add(p.name)
        return items, disabled

    def _agent_fallback_should_submit(self, text: str) -> bool:
        """Return whether an unselected # entry should fall through to chat submit."""
        items, disabled = self._get_agent_items(text)
        return not items or any(item.value not in disabled for item in items)

    def on_model_triggered(self) -> None:
        """Show selectable model-profile suggestions when model selection is unlocked."""
        if (
            self._state.run.agent_running
            or self._state.transition_busy
            or self._services.execution_busy()
            or self._model_selection_is_locked()
        ):
            return
        items, disabled = self._get_model_items()
        self._show_suggestions("models", items, disabled=disabled)
        # As for ``/``: keys typed in a burst changed the draft before the list opened.
        text = self._view.input_value()
        if text not in ("$", "\uff04"):
            self.on_text_changed(text)

    def _model_selection_is_locked(self) -> bool:
        """Return whether runtime policy prevents changing the active model."""
        return is_model_selection_locked(
            self._state.runtime.details.model,
            runtime_confirmed=self._state.runtime.details_confirmed,
        )

    def _current_model_profile_id(self) -> str:
        """Return the model the session runs, for suggestion styling."""
        return running_model(self._state, self._services)

    def _get_model_items(self) -> tuple[list[SuggestionItem], set[str]]:
        """Build suggestion items and disabled set from selectable model profiles."""
        registry = self._services.model_registry
        if registry is None:
            return [], set()
        current_profile_id = self._current_model_profile_id()
        items: list[SuggestionItem] = []
        disabled: set[str] = set()
        for profile in registry.list_profiles():
            if not is_model_profile_selectable(profile):
                continue
            is_current = profile.id == current_profile_id
            prefix = "◦ " if is_current else "  "
            items.append(
                SuggestionItem(
                    value=profile.id,
                    label=Content.assemble(f"{prefix}{profile.name} ", (" " + profile.model_id, "dim")),
                    kind="model",
                    marquee_start=len(f"{prefix}{profile.name}  ") if profile.model_id else None,
                )
            )
            if is_current:
                disabled.add(profile.id)
        return items, disabled

    def _model_query_matches(self, text: str) -> tuple[list[str], dict[str, SuggestionItem], set[str]]:
        """Return model profile ids matching the current $ query."""
        query = text.lstrip("$\uff04")
        all_items, disabled = self._get_model_items()
        item_by_id = {item.value: item for item in all_items}
        if not query:
            return [item.value for item in all_items], item_by_id, disabled

        registry = self._services.model_registry
        if registry is None:
            return [], item_by_id, disabled
        selectable_profiles = [profile for profile in registry.list_profiles() if profile.id in item_by_id]

        from chrys.app.tui.widgets.chrome.file_scanner import fuzzy_filter

        names = [profile.name for profile in selectable_profiles]
        matching_names = fuzzy_filter(query, names)
        ids_by_name: dict[str, list[str]] = {}
        for profile in selectable_profiles:
            ids_by_name.setdefault(profile.name, []).append(profile.id)
        matches = [ids_by_name[name].pop(0) for name in matching_names]
        return matches, item_by_id, disabled

    def _model_fallback_should_submit(self, text: str) -> bool:
        """Return whether an unselected $ entry should fall through to chat submit."""
        matches, _item_by_id, disabled = self._model_query_matches(text)
        if not matches:
            return True
        return any(match not in disabled for match in matches)

    async def show_file_suggestions_async(self) -> None:
        """Show file suggestions; ``on_file_triggered`` runs this in a screen worker.

        A current snapshot answers immediately; a missing or stale one waits here
        for the rescan, which runs in this worker rather than on input.
        """
        if self._suggestion_mode != "files" or not self._view.is_attached:
            return
        if self._file_index_for(self._current_file_root()).current:
            # An earlier rescan finished after the trigger showed the stale rows the user may be choosing from.
            self._show_latest_file_query_or_head(keep_selection=True)
            return
        with contextlib.suppress(WorkerCancelled):
            # Unmounting the screen cancels the rescan worker; that is not a failure of this one.
            await self._request_file_rescan().wait()

    def _current_file_root(self) -> str:
        """Return the cwd that file suggestions should be scoped to."""
        return self._state.workspace_marker.current_cwd or self._state.workspace.current_cwd or safe_getcwd()

    def _file_index_for(self, root: str) -> WorkspacePathIndex:
        """Return the resident index for *root*, replacing one kept for another root."""
        index = self._file_index
        if index is not None and index.root == root:
            return index
        index = WorkspacePathIndex(root)
        self._file_index = index
        self._invalidate_file_query_results()
        return index

    def _file_snapshot(self) -> WorkdirPathIndex | None:
        """Return the snapshot installed for the current root, without building one."""
        index = self._file_index
        if index is None or index.root != self._current_file_root():
            return None
        return index.snapshot

    def mark_file_index_stale(self) -> None:
        """Mark the resident snapshot stale: the turn or rollback that just ended may have changed files.

        The next ``@`` still answers from it at once and rescans in the
        background.  A turn's after-turn hooks run after its UI stops and may
        change files too, so a scan that ran before they finished is marked
        stale again once they have.
        """
        # An index made here is still marked: a first ``@`` typed while the hooks run scans before they finish.
        index = self._file_index_for(self._current_file_root())
        index.mark_stale()
        lifecycle = self._services.turn_lifecycle_task()
        if lifecycle is not None and not lifecycle.done():
            lifecycle.add_done_callback(lambda _task: index.mark_stale())

    def discard_file_index(self) -> None:
        """Drop the snapshot before another workspace or session takes over."""
        self._file_index = None
        self._invalidate_file_query_results()

    def _request_file_rescan(self) -> Worker[None]:
        """Ask the warmup worker to make the shown root's snapshot current, starting it if idle."""
        self._file_rescan_requested = True
        worker = self._file_warmup_worker
        if worker is None or worker.is_finished:
            worker = self._view.run_suggestion_worker(
                self._run_file_warmup_loop(),
                name="file-suggestion-warmup",
                group="file-suggestions",
            )
            self._file_warmup_worker = worker
        return worker

    async def _run_file_warmup_loop(self) -> None:
        """Coalesced rescans, one at a time, of the root the files popup shows.

        A rescan swaps its result into the open popup keeping the highlighted
        row, since the user may already be choosing from the stale list.
        """
        while self._file_rescan_requested:
            self._file_rescan_requested = False
            if self._suggestion_mode != "files" or not self._view.is_attached:
                return
            index = self._file_index_for(self._current_file_root())
            if not index.current:
                installed = await index.rescan()
                if self._file_index is not index or index.root != self._current_file_root():
                    # The workspace changed while scanning: the popup now wants the new root.
                    self._file_rescan_requested = True
                    continue
                if not installed:
                    # Keep whatever snapshot there is; without one, end the loading state.
                    if index.snapshot is None:
                        self._show_or_update_file_suggestions([])
                    return
                if index.stale:
                    # A turn ended while this scan ran, so it may predate that turn's changes.
                    self._file_rescan_requested = True
            self._show_latest_file_query_or_head(keep_selection=True)

    def _file_suggestion_items(
        self,
        paths: list[WorkdirPathSuggestion],
        *,
        index: WorkdirPathIndex | None = None,
    ) -> list[SuggestionItem]:
        """Build suggestion rows for workspace file and directory paths."""
        items = [SuggestionItem(value=path.path, label=path.path, kind=path.kind) for path in paths]
        if index is not None and index.truncated:
            items.append(
                SuggestionItem(
                    value="__chrys_file_results_truncated__",
                    label=self._render_message(_SUGGESTIONS_BOUNDED_INDEX.bind()),
                    kind="status",
                    disabled=True,
                    disabled_reason=self._render_message(
                        _SUGGESTIONS_INDEX_COUNTS.bind(
                            file_count=f"{index.file_count:,}",
                            suggestion_count=f"{index.suggestion_count:,}",
                        )
                    ),
                )
            )
        return items

    def _show_latest_file_query_or_head(self, *, keep_selection: bool = False) -> None:
        """Display the current file query, preserving immediate empty-query head behavior."""
        if self._suggestion_mode != "files" or not self._view.is_attached:
            return
        snapshot = self._file_snapshot()
        if snapshot is None:
            return
        query = self._file_latest_query
        if query:
            self._enqueue_file_query(query, keep_selection=keep_selection)
        else:
            self._invalidate_file_query_results()
            self._show_or_update_file_suggestions(
                snapshot.head(limit=_SUGGESTION_QUERY_LIMIT), keep_selection=keep_selection
            )

    def _show_or_update_file_suggestions(
        self,
        paths: list[WorkdirPathSuggestion],
        *,
        keep_selection: bool = False,
    ) -> None:
        """Show or update the file suggestion list with *paths*."""
        if self._suggestion_mode != "files" or not self._view.is_attached:
            return

        self._file_query_resets_highlight = False
        items = self._file_suggestion_items(paths, index=self._file_snapshot())
        if self._view.suggestions_active:
            chosen = self._view.chosen_suggestion() if keep_selection else None
            if chosen is not None and all(item.value != chosen for item in items):
                # The rescan pushed the row the user moved to out of the shown
                # rows: replacing them would move the highlight onto a file nobody
                # chose. The new snapshot is installed, so the next keystroke shows it.
                return
            self._view.update_suggestions(items, title=self._suggestion_title("files"), keep_selection=keep_selection)
        else:
            self._show_suggestions("files", items)

    def _invalidate_file_query_results(self) -> None:
        """Invalidate pending/returned file query results."""
        self._file_query_revision += 1
        self._file_query_pending = None

    def _enqueue_file_query(self, query: str, *, keep_selection: bool = False) -> None:
        """Record and schedule the latest file query.

        A keystroke's query resets the highlight. A rescan's re-query keeps it,
        unless it replaces a keystroke's query whose rows were not shown yet.
        """
        if not keep_selection:
            self._file_query_resets_highlight = True
        self._file_latest_query = query
        self._file_query_revision += 1
        revision = self._file_query_revision
        if self._file_snapshot() is None:
            # Fast path only: without a snapshot the query waits for the cold build.
            return
        self._file_query_pending = (query, revision, not self._file_query_resets_highlight)
        if self._file_query_worker is None or self._file_query_worker.is_finished:
            self._file_query_worker = self._view.run_suggestion_worker(
                self._run_file_query_loop(),
                name="file-suggestion-query",
                group="file-suggestions",
            )

    async def _run_file_query_loop(self) -> None:
        """Debounced, coalesced file-query worker loop reading the installed snapshot."""
        while self._file_query_pending is not None:
            query, revision, keep_selection = self._file_query_pending
            self._file_query_pending = None
            await asyncio.sleep(_FILE_QUERY_DEBOUNCE_SECONDS)
            if self._file_query_pending is not None:
                continue

            snapshot = self._file_snapshot()
            if snapshot is None:
                continue
            matches = await asyncio.to_thread(snapshot.query, query, limit=_SUGGESTION_QUERY_LIMIT)
            if self._file_query_context_current(revision, snapshot):
                self._apply_file_query_result(matches, keep_selection=keep_selection)

    def _file_query_context_current(self, revision: int, snapshot: WorkdirPathIndex) -> bool:
        """Return whether a query result is still allowed to update the UI."""
        return (
            revision == self._file_query_revision
            and self._view.is_attached
            and self._suggestion_mode == "files"
            and self._file_snapshot() is snapshot
        )

    def _apply_file_query_result(self, matches: list[WorkdirPathSuggestion], *, keep_selection: bool = False) -> None:
        """Apply current file-query results to the suggestion list."""
        if not self._view.is_attached:
            return
        self._show_or_update_file_suggestions(matches, keep_selection=keep_selection)

    # -------------------------------------------------------------- #
    # Filtering as user types
    # -------------------------------------------------------------- #

    def _show_subcommands(
        self, cmd: SlashCommandDef, arguments: str, *, opening: bool = False, keep_selection: bool = False
    ) -> None:
        from chrys.app.tui.widgets.chrome.file_scanner import fuzzy_filter

        action, *argument = re.split(r"\s+", arguments, maxsplit=1)
        spec = cmd.subcommand_arguments.get(action) if argument else None
        choices = spec.choices if spec is not None else None
        if choices is None:
            items = cmd.subcommands() if cmd.subcommands else ()
            query = arguments
        else:
            items = choices()
            query = arguments[len(action) + 1 :] if spec is not None and spec.literal else argument[0].strip()
        rereads = spec is not None and choices is not None and spec.on_open is not None
        if not items and not rereads:
            self.dismiss_suggestions()
            return
        opened = choices is not None and (self._active_command is not cmd or self._active_subcommand != action)
        self._suggestion_mode = "subcommands"
        self._active_command = cmd
        self._active_subcommand = action if choices is not None else None
        if opened and spec is not None and spec.on_open is not None:
            spec.on_open()
        shown = self._view.suggestions_active
        if not items:
            # Keep the list open on its no-results row, so the reread it asked for can fill it in place.
            title = self._suggestion_title("subcommands")
            if not shown:
                self._view.show_suggestions("subcommands", [], title=title)
            elif not (keep_selection and self._view.chosen_suggestion() is not None):
                self._view.update_suggestions([], title=title)
            return
        if query:
            by_value = dict(items)
            items = [(value, by_value[value]) for value in fuzzy_filter(query.lstrip(), list(by_value))]
        if shown and keep_selection:
            chosen = self._view.chosen_suggestion()
            if chosen is not None and all(value != chosen for value, _ in items):
                # A reread dropped the row the user moved to: replacing the rows would hand Enter to another one.
                return
            self._view.update_suggestions(items, title=self._suggestion_title("subcommands"), keep_selection=True)
            return
        if query and shown and not opening:
            self._view.update_suggestions(items, title=self._suggestion_title("subcommands"))
            return
        initial = cmd.initial() if cmd.initial and not query else None
        self._view.show_subcommand_suggestions(items, initial=initial)

    def on_text_changed(self, text: str, *, keep_selection: bool = False) -> None:
        """Re-filter suggestion list as user types."""
        if self._suggestion_mode is None:
            return
        if self._suggestion_mode == "commands":
            self.command_query = text
            text = text.lstrip()
            slash = parse_slash_draft(text)
            if slash is None:
                self.dismiss_suggestions()
                return
            if text in ("/", "\uff0f"):
                if keep_selection:
                    self._view.update_suggestions(
                        self._all_command_items(), disabled=self._disabled_commands(), keep_selection=True
                    )
                    return
            elif not is_slash_command_candidate(text) and not self._matches_skill_or_shortcut(text):
                self.dismiss_suggestions()
                return
            query = slash.name
            if not slash.bare:
                cmd = self._command_for_token(query)
                if not cmd or not cmd.subcommands:
                    self.dismiss_suggestions()
                    return
                self._show_subcommands(cmd, slash.arguments, opening=True)
                return
            from chrys.app.tui.widgets.chrome.file_scanner import fuzzy_filter

            typed = self.resolve_typed_name(f"/{query}")
            if typed.kind == "unavailable":
                # Enter must not accept a fuzzy match for an exact but unavailable name.
                self.dismiss_suggestions()
                return
            visible = self._visible_slash_commands()
            all_names: list[str] = []
            name_to_cmd: dict[str, SlashCommandDef] = {}
            for cmd in visible:
                for n in [cmd.name, *cmd.aliases]:
                    all_names.append(n)
                    name_to_cmd[n] = cmd
            matches = fuzzy_filter(query, all_names, max_results=20)
            # Preserve fuzzy_filter order (prefix matches before contains matches)
            seen: set[str] = set()
            ordered_cmds: list[SlashCommandDef] = []
            for m in matches:
                cmd = name_to_cmd.get(m)
                if cmd and cmd.name not in seen:
                    seen.add(cmd.name)
                    ordered_cmds.append(cmd)
            disabled = self._disabled_commands()
            items = self._command_suggestion_items(ordered_cmds, disabled)
            items.extend(self._prompt_shortcut_suggestion_items(self._prompt_shortcuts_matching(query)))
            items.extend(self._runtime_skill_suggestion_items(query=query))
            if typed.kind == "pending":
                # Show fuzzy matches without accepting /clear while an exact /cle may still load.
                disabled = {item.value for item in items}
            self._view.update_suggestions(
                items,
                disabled=disabled,
                title=self._suggestion_title("commands"),
                keep_selection=keep_selection,
                initial=self._exact_command_value(query, typed),
            )

        elif self._suggestion_mode == "subcommands":
            cmd = self._active_command
            query = text.lstrip()
            slash = parse_slash_draft(query)
            if not cmd or not cmd.subcommands or slash is None or not is_slash_command_candidate(query):
                self.dismiss_suggestions()
                return
            if (slash.name != cmd.name and slash.name not in cmd.aliases) or slash.bare:
                # The draft no longer names this command: filter commands again, as after typing
                # ``/``, so Enter never applies a candidate of a command that is not in the draft.
                self._active_command = None
                self._active_subcommand = None
                self._show_suggestions("commands", self._all_command_items(), disabled=self._disabled_commands())
                self.on_text_changed(text)
                return
            self._show_subcommands(cmd, slash.arguments, keep_selection=keep_selection)

        elif self._suggestion_mode == "files":
            # The token a pick replaces (``replace_trigger_text``): the same span, so nothing typed is left behind.
            start = completion_token_start(text, "@")
            if start is None:
                self.dismiss_suggestions()
                return
            query = text[start + 1 :]
            if query:
                self._enqueue_file_query(query)
            else:
                self._file_latest_query = ""
                self._invalidate_file_query_results()
                snapshot = self._file_snapshot()
                if snapshot is not None:
                    self._view.update_suggestions(
                        self._file_suggestion_items(snapshot.head(limit=_SUGGESTION_QUERY_LIMIT), index=snapshot),
                        title=self._suggestion_title("files"),
                    )

        elif self._suggestion_mode == "agents":
            if "#" not in text and "\uff03" not in text:
                self.dismiss_suggestions()
                return
            items, disabled = self._get_agent_items(text)
            self._view.update_suggestions(items, disabled=disabled, title=self._suggestion_title("agents"))

        elif self._suggestion_mode == "models":
            if "$" not in text and "\uff04" not in text:
                self.dismiss_suggestions()
                return
            matches, item_by_id, disabled = self._model_query_matches(text)
            items = [item_by_id[profile_id] for profile_id in matches]
            self._view.update_suggestions(items, disabled=disabled, title=self._suggestion_title("models"))

        elif self._suggestion_mode == "history":
            # The whole input is the search query; entries arriving later read it on load.
            self._enqueue_prompt_history_query(text)

    # -------------------------------------------------------------- #
    # Navigation and selection
    # -------------------------------------------------------------- #

    def on_prompt_history_shortcut_while_open(self) -> None:
        """Ctrl+R again while history is open moves to the next older match, as in shells."""
        self.on_suggestion_navigate("down")

    def on_suggestion_row_width_changed(self) -> None:
        """Re-fit history previews to the new row width."""
        if self._suggestion_mode == "history" and self._prompt_history_index is not None:
            self._enqueue_prompt_history_query(self._view.input_value())

    def on_suggestion_navigate(self, direction: str) -> None:
        if self._defer_prompt_history_key("move", direction):
            return
        self._view.move_suggestion_cursor(direction)

    def waiting_for_exact_shortcut(self, value: str) -> bool:
        """Keep a fuzzy choice in the list until the refresh confirms which rows still exist."""
        if self._prompt_shortcuts_loading is None:
            return False
        text = self._view.input_value().lstrip()
        slash = parse_slash_draft(text)
        if not slash or not slash.name or not slash.bare:
            return False
        return value != self._exact_command_value(slash.name, self.resolve_typed_name(text))

    def _prefer_command_draft(self) -> bool:
        """Keep the draft when accepting an automatic row would change its destination."""
        if self._view.chosen_suggestion() is not None:
            return False
        draft = self._view.input_draft()
        slash = parse_slash_draft(draft.text.lstrip())
        if not slash or not slash.bare:
            return False
        if draft.owner is not None:
            # The list shows the current agent's skills. The shortcut can name another agent.
            return self.resolve_typed_name(draft.text).kind in ("none", "skill")
        # Let admission check the typed plugin route instead of executing a similar command.
        return (
            self._prompt_shortcuts_loading is None
            and looks_like_qualified_plugin_route(slash.name)
            and self.resolve_typed_name(draft.text).kind == "none"
        )

    def on_suggestion_select(self, execute: bool) -> bool:
        """Handle Tab/Enter on suggestion list. Returns True if handled."""
        if self._defer_prompt_history_key("select", "execute" if execute else "insert"):
            return True
        if execute and self._suggestion_mode == "commands" and self._prefer_command_draft():
            self.dismiss_suggestions()
            self._view.submit_from_input()
            return True
        selected = self._view.select_highlighted_suggestion(execute=execute)
        if not selected and execute:
            mode = self._suggestion_mode
            if mode not in {"commands", "subcommands", "agents", "models", "files"}:
                return True

            text = self._view.input_value()
            if mode == "agents" and not self._agent_fallback_should_submit(text):
                return True
            if mode == "models" and not self._model_fallback_should_submit(text):
                return True
            self.dismiss_suggestions()
            # What Enter does with the list closed, through the one submit path.
            self._view.submit_from_input()
            return True
        return bool(selected)

    def on_suggestion_selected(self, mode: str, text: str, execute: bool, kind: str = "") -> None:
        """Handle a confirmed suggestion selection."""
        if mode == "commands":
            if kind == "prompt":
                chosen = self._view.chosen_suggestion()
                if chosen is not None and chosen != text:
                    return
                # Enter and Tab both expand: a shortcut's text is always shown before it is sent.
                self.dismiss_suggestions()
                command = self._prompt_shortcut_for_value(text)
                if command is not None:
                    expanded = self.build_shortcut_draft(command, "")
                    if expanded is not None:
                        self._view.expand_prompt_in_input(expanded)
                return
            if kind == "skill":
                self.dismiss_suggestions()
                if execute:
                    if self._state.transition_busy:
                        return
                    invocation = f"/{text}"
                    if self._state.run.agent_running:
                        # Lock the completed invocation, not the query that selected it.
                        self._view.expand_prompt_in_input(ChatDraft(invocation))
                    else:
                        self._view.consume_suggestion_input()
                    self._callbacks.submit_user_text(invocation)
                else:
                    self._view.replace_input_trigger_text("/", f"/{text} ")
                return
            cmd = next((c for c in self._slash_commands if c.name == text), None)
            if cmd is None:
                self.dismiss_suggestions()
                return
            if cmd.name in self._disabled_commands():
                return
            sub_items = cmd.subcommands() if cmd.subcommands else ()
            if sub_items:
                self._view.replace_input_trigger_text("/", f"/{text} ")
                self._suggestion_mode = "subcommands"
                self._active_command = cmd
                self._active_subcommand = None
                initial = cmd.initial() if cmd.initial else None
                self._view.show_subcommand_suggestions(sub_items, initial=initial)
                return
            if execute:
                self.dismiss_suggestions()
                self._view.consume_suggestion_input()
                cmd.action("")
            else:
                self._view.replace_input_trigger_text("/", f"/{text} ")
                self.dismiss_suggestions()

        elif mode == "subcommands":
            cmd = self._active_command
            if not cmd or cmd.name in self._disabled_commands():
                self.dismiss_suggestions()
                if cmd and execute and not self._state.transition_busy:
                    self._warn_disabled_command(cmd)
                return
            if (action := self._active_subcommand) is not None:
                spec = cmd.subcommand_arguments.get(action)
                if execute and spec is not None and spec.exact:
                    draft = parse_slash_draft(self._view.input_value().lstrip())
                    if draft is None or draft.name != cmd.name:
                        execute = False
                    elif (matches := spec.matches) is not None:
                        execute = matches(draft.arguments, text)
                    else:
                        execute = draft.arguments.split(maxsplit=1) == [action, text]
                self.dismiss_suggestions()
                if not execute:
                    self._view.replace_input_trigger_text("/", f"/{cmd.name} {action} {text}")
                    return
                self._view.consume_suggestion_input()
                cmd.action(f"{action} {text}")
            elif (spec := cmd.subcommand_arguments.get(text)) is not None and spec.choices is not None:
                self._view.replace_input_trigger_text("/", f"/{cmd.name} {text} ")
                # The input change opens the argument list once, with the updated draft.
            elif text in cmd.subcommand_arguments:
                self._view.replace_input_trigger_text("/", f"/{cmd.name} {text} ")
                self.dismiss_suggestions()
            else:
                # Execute immediately for parameterless subcommands
                self.dismiss_suggestions()
                self._view.consume_suggestion_input()
                cmd.action(text)

        elif mode == "files":
            if kind == "status":
                return
            selected_path = text
            if kind == "directory" and not selected_path.endswith(("/", "\\")):
                selected_path = f"{selected_path}/"
            mention = format_file_mention(selected_path, always_quote=False)
            self._view.replace_input_trigger_text("@", f"{mention} ")
            self.dismiss_suggestions()

        elif mode == "agents":
            self.dismiss_suggestions()
            if self._state.transition_busy:
                return
            self._view.consume_suggestion_input()
            self._callbacks.start_agent_profile_switch(text)

        elif mode == "models":
            if self._state.input_claimed:
                self._view.flash_submit_still_sending()
                return
            self.dismiss_suggestions()
            if self._state.transition_busy:
                return
            self._view.consume_suggestion_input()
            self._callbacks.start_model_profile_switch(text)

        elif mode == "history":
            self.dismiss_suggestions()
            self._view.select_input_history(text)

    @property
    def suggestion_mode(self) -> str | None:
        return self._suggestion_mode
