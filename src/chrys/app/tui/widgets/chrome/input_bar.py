# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""InputBar widget — multi-line input with send, interrupt and queued-message actions.

Enter submits, or sends a queued draft now. Ctrl+J, Shift+Enter and Ctrl+Enter insert a newline.
Cross-platform system clipboard support (macOS pbcopy/pbpaste,
Win32 ``SetClipboardData``/``GetClipboardData`` on Windows,
xclip/xsel on Linux).
When the agent is running, nonempty input offers Send beside Interrupt; a queued draft offers Send Now and Cancel.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from secrets import token_hex
from time import monotonic, time
from typing import TYPE_CHECKING, Any, ClassVar, Literal
from weakref import WeakKeyDictionary, WeakSet

from rich.text import Text
from textual import events, on
from textual.containers import Horizontal
from textual.content import Content
from textual.css.scalar import Scalar
from textual.geometry import Spacing
from textual.message import Message
from textual.notifications import Notification, Notify
from textual.reactive import reactive
from textual.strip import Strip
from textual.timer import Timer
from textual.widget import Widget
from textual.widgets import Button, TextArea

from chrys.app.tui.i18n import render_content, render_str, widget_localizer
from chrys.app.tui.support.prompt_history import (
    DEFAULT_MAX_ENTRIES,
    PromptHistoryWriter,
    append_history,
    load_history,
    prompt_history_enabled,
)
from chrys.app.tui.toasts import dismiss_toast
from chrys.app.tui.util.diff_comments import CommentProbe, CommentReplacement
from chrys.app.tui.util.spinner import SPINNER_FRAMES
from chrys.app.tui.util.visibility import resync_compositor_regions
from chrys.app.tui.widgets import EnhancedTextArea
from chrys.app.tui.widgets.chrome.commands import completion_token_start, is_slash_command_candidate
from chrys.app.tui.widgets.chrome.draft_text_area import DRAFT_COMPONENT_CLASSES, DraftTextArea, draft_text_area_css
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft, ShortcutIntent
from chrys.app.tui.widgets.selection import NonSelectableTextMixin
from chrys.app.tui.widgets.text_area import MESSAGE_EDITOR_PASTE_MAX_TOKENS, NEWLINE_SHORTCUT_KEYS
from chrys.foundation.i18n import Localizer, MessageRef, msg
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.platform import safe_getcwd
from chrys.foundation.text.draft_references import (
    DraftReference,
    ReferenceKind,
    expand_with_quote_spans,
)
from chrys.foundation.text.mentions import is_mention_boundary
from chrys.foundation.text.slash import parse_slash_draft
from chrys.service.prompt_shortcuts.shell import shell_command_spans

INPUT_SEND = msg("tui.input.send", fallback="Send")
INPUT_BTW_SEND = msg("tui.btw.send", fallback="Send side question")
INPUT_BTW_OPEN = msg("tui.btw.open", fallback="Open side questions")
INPUT_NEW = msg("tui.input.new", fallback="New")
INPUT_NEW_DESCRIPTION = msg("tui.input.new_description", fallback="Create a new session")
INPUT_QUEUED = msg("tui.input.queued", fallback="Queued")
INPUT_STEER = msg("tui.input.steer", fallback="Send Now")
INPUT_CANCEL_QUEUE = msg("tui.input.cancel_queue", fallback="Cancel")
_INPUT_QUEUED_HINT = msg(
    "tui.input.queued_hint",
    fallback="Queued · Esc to cancel · Ctrl+B to interrupt · Enter to send now",
)
_INPUT_STEERING = msg("tui.input.steering", fallback="Steering…")
_INPUT_STEER_DESCRIPTION = msg(
    "tui.input.steer_description", fallback="Try to stop the current work and continue with this message"
)
_INPUT_CANCEL_DESCRIPTION = msg("tui.input.cancel_description", fallback="Cancel queue and keep editing")
INPUT_INTERRUPT = msg("tui.input.interrupt", fallback="Interrupt")
INPUT_CONTINUE = msg("tui.input.continue", fallback="Continue")
INPUT_RETRY = msg("tui.input.retry", fallback="Retry")
_INPUT_PROMPT_PLACEHOLDER = msg(
    "tui.input.placeholder.prompt",
    fallback="Type a message ({shortcut} for Editor)",
)
_INPUT_INJECT_PLACEHOLDER = msg("tui.input.placeholder.inject", fallback="Type a message · Enter to queue")
_INPUT_PLACEHOLDER_AGENTS = msg("tui.input.placeholder.agents", fallback="Agents")
_INPUT_PLACEHOLDER_MODELS = msg("tui.input.placeholder.models", fallback="Models")
_INPUT_PLACEHOLDER_SHELL = msg("tui.input.placeholder.shell", fallback="Shell")
_INPUT_PLACEHOLDER_COMMANDS = msg("tui.input.placeholder.commands", fallback="Commands")
_INPUT_PLACEHOLDER_FILES = msg("tui.input.placeholder.files", fallback="Files")
_INPUT_NEWLINE_HINT = msg("tui.input.hint.newline", fallback="{shortcut} for newline")
_INPUT_HISTORY_SEARCH_PLACEHOLDER = msg("tui.input.placeholder.history_search", fallback="Search prompt history")
_INPUT_PLACEHOLDER_HISTORY_SELECT = msg("tui.input.placeholder.history_select", fallback="Select")
_INPUT_PLACEHOLDER_HISTORY_CLOSE = msg("tui.input.placeholder.history_close", fallback="Close")
_INPUT_PROMPT_FIELDS_PENDING_TITLE = msg("tui.input.title.prompt_fields_pending", fallback="Not sent")
_INPUT_PROMPT_FIELDS_PENDING = msg(
    "tui.input.prompt_fields_pending",
    fallback="{count} highlighted placeholder is not filled in. Press Enter again to send as is.",
    plural_fallback="{count} highlighted placeholders are not filled in. Press Enter again to send as is.",
)
_INPUT_QUOTE_IN_COMMAND_TITLE = msg("tui.input.title.quote_in_command", fallback="Not sent")
_INPUT_QUOTE_IN_COMMAND = msg(
    "tui.input.quote_in_command",
    fallback="A quote inside a !`command` would run as part of it. Move the quote out of the command to send.",
)
_PROMPT_FIELDS_CONFIRM_SECONDS = 2.0
"""A second Enter within this window sends a draft whose prompt fields are still unfilled."""

type InputLabel = MessageRef | str


def _placeholder_fragment(localizer: Localizer | None, reference: MessageRef) -> Content:
    if localizer is None:
        return Content.from_text(format_message(reference), markup=False)
    return render_content(localizer, reference)


def _build_prompt_placeholder(localizer: Localizer | None = None) -> Content:
    """Build the default placeholder with shortcut hints (reverse-video pills)."""
    return Content.assemble(
        _placeholder_fragment(localizer, _INPUT_PROMPT_PLACEHOLDER.bind(shortcut="Ctrl+O")),
        "  ",
        (" # ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_AGENTS.bind()),
        " ",
        (" $ ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_MODELS.bind()),
        " ",
        (" / ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_COMMANDS.bind()),
        " ",
        (" @ ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_FILES.bind()),
        " ",
        (" ! ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_SHELL.bind()),
    )


def _build_inject_placeholder(localizer: Localizer | None = None) -> Content:
    """Build placeholder for when agent is running (inject + commands/files)."""
    return Content.assemble(
        _placeholder_fragment(localizer, _INPUT_INJECT_PLACEHOLDER.bind()),
        " ",
        (" / ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_COMMANDS.bind()),
        " ",
        (" @ ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_FILES.bind()),
    )


def _build_history_search_placeholder(localizer: Localizer | None = None) -> Content:
    """Build the placeholder shown while the Ctrl+R prompt-history search is open."""
    return Content.assemble(
        _placeholder_fragment(localizer, _INPUT_HISTORY_SEARCH_PLACEHOLDER.bind()),
        "  ",
        (" Enter ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_HISTORY_SELECT.bind()),
        " ",
        (" Esc ", "r"),
        " ",
        _placeholder_fragment(localizer, _INPUT_PLACEHOLDER_HISTORY_CLOSE.bind()),
    )


if TYPE_CHECKING:
    from textual.app import ComposeResult

    from chrys.app.tui.i18n import LocaleController


_HISTORY_PREVIOUS_KEYS = frozenset({"up"})
_HISTORY_NEXT_KEYS = frozenset({"down"})
_BUTTON_GROUP_HORIZONTAL_PADDING = 2


def _suggestion_key(key: str, *, history: bool) -> bool:
    return key in ("up", "down", "tab") or (history and key in ("pageup", "pagedown"))


@dataclass(frozen=True, slots=True)
class RetainedDraft:
    """Identify the editable draft left in the composer when submitting during a run."""

    revision: int
    place: object


@dataclass(frozen=True, slots=True)
class InputDraftSnapshot:
    """The chat draft, whole, with its cursor and revision, captured before opening the message editor."""

    draft: ChatDraft
    cursor_location: tuple[int, int]
    revision: int

    @property
    def text(self) -> str:
        return self.draft.text


@dataclass
class _HistoryBrowser:
    """Mutable prompt-history browsing state for one history scope."""

    entries: list[str] = field(default_factory=list)
    index: int = -1
    max_entries: int = DEFAULT_MAX_ENTRIES
    storage_loaded: bool = False

    def reset(self, entries: list[str] | None = None) -> None:
        if entries is not None:
            self.entries = list(entries)
        self.index = -1

    def append(self, text: str) -> None:
        text = text.strip()
        if text and (not self.entries or self.entries[-1] != text):
            self.entries.append(text)
            overflow = len(self.entries) - self.max_entries
            if overflow > 0:
                del self.entries[:overflow]
                if self.index != -1:
                    self.index = max(0, self.index - overflow)


@dataclass(frozen=True, slots=True)
class SubmitRequest:
    """A submit gesture's draft and what the gesture asks for, for the screen's router."""

    draft: ChatDraft
    continue_turn: bool
    """The gesture continues the current task: Continue, or Enter while it offers Continue."""
    runs_commands: bool
    """A typed slash command runs as a command; False for the Continue button, whose text is a note."""
    enter: bool = False


type SubmitRoute = Literal["taken", "command", "message", "continue"]
"""Where a submit goes: ``taken`` by the screen (the composer is left as it is), a slash
``command``, a new ``message`` (kept in the composer while a turn runs, for the injection
lock), or a ``continue`` note. The composer is cleared for the last three."""

type SubmitRouter = Callable[[SubmitRequest], SubmitRoute]


def default_submit_route(request: SubmitRequest) -> SubmitRoute:
    """Keep managed expansions on their own turn even without a screen router."""
    if request.draft.is_managed_shortcut:
        return "taken" if request.continue_turn and not request.runs_commands else "message"
    if request.runs_commands and is_slash_command_candidate(request.draft.text.strip()):
        return "command"
    return "continue" if request.continue_turn else "message"


class _ChatTextArea(DraftTextArea, EnhancedTextArea):
    """Chat input with Enter-submit, explicit newline shortcuts and input history.

    Editing the draft itself (labels, prompt fields, owner, pastes) is
    :class:`DraftTextArea`'s, shared with the message editor.
    """

    COMPONENT_CLASSES: ClassVar[set[str]] = set(DRAFT_COMPONENT_CLASSES)

    DEFAULT_CSS = draft_text_area_css("_ChatTextArea")

    _history: _HistoryBrowser
    _history_browsing: bool
    _history_draft: ChatDraft | None
    _instance_id: str
    _right_placeholder: str

    class Submitted(Message):
        """Posted when the user presses Enter."""

        def __init__(self, action: _InputButtonAction) -> None:
            self.action = action
            super().__init__()

    class EditorRequested(Message):
        """Posted when the user requests the full-screen message editor."""

    class ShellModeCancelled(Message):
        """Posted when user exits shell mode (Escape or backspace-to-empty)."""

    class FileTrigger(Message):
        """Posted when user types ``@``."""

    class AgentTrigger(Message):
        """Posted when user types ``#`` at start of empty input."""

    class ModelTrigger(Message):
        """Posted when user types ``$`` at start of empty input."""

    def __init__(
        self,
        *args,
        capture_submit: Callable[[], _InputButtonAction],
        request_shell_mode: Callable[[], bool],
        draft_changed: Callable[[], None] | None = None,
        **kwargs,
    ) -> None:
        self.command_key: Callable[[str], bool] | None = None
        self.prepare_shortcut: Callable[[], asyncio.Event | None] | None = None
        self._shortcut_ready: asyncio.Event | None = None
        self._capture_submit = capture_submit
        self._request_shell_mode = request_shell_mode
        self._enter_actions: WeakKeyDictionary[events.Key, _InputButtonAction] = WeakKeyDictionary()
        self._readonly_keys: WeakSet[events.Key] = WeakSet()
        self._draft_changed = draft_changed
        kwargs.setdefault("max_paste_tokens", MESSAGE_EDITOR_PASTE_MAX_TOKENS)
        super().__init__(*args, **kwargs)
        self._history = _HistoryBrowser()
        self._history_browsing = False
        self._history_draft: ChatDraft | None = None
        self._instance_id = token_hex(8)
        self._history_writer = PromptHistoryWriter(append_history)
        self._suggestions_active: bool = False
        # Prompt-history search types !, /, @, # and $ as query text instead of entering shell mode
        # or opening their popups; Esc closes the search first.
        self._history_search_active: bool = False
        self._right_placeholder = ""

    def post_message(self, message: Message) -> bool:
        if self.read_only:
            if isinstance(message, events.Paste):
                return False
            if isinstance(message, events.Key):
                self._readonly_keys.add(message)
        if isinstance(message, events.Key) and message.key == "enter":
            # Earlier character events in this pump still belong to this Enter.
            # Freeze run/lock ownership now, and the draft only when the key runs.
            self._enter_actions[message] = replace(self._capture_submit(), draft_revision=None)
        # Advance ownership when the document changes, before Changed travels
        # through either message pump. Editing and undoing back to the same
        # text must invalidate a submitted draft even before notification dispatch.
        if isinstance(message, TextArea.Changed | DraftTextArea.DraftOwnerChanged):
            self._shortcut_ready = None
            if self._draft_changed is not None:
                self._draft_changed()
        return super().post_message(message)

    def _finish_paste_attempt(self) -> None:
        super()._finish_paste_attempt()
        self._prepare_shortcut_call()

    def _prepare_shortcut_call(self) -> None:
        if self.prepare_shortcut and self.draft_owner is None and not self.read_only:
            self._shortcut_ready = self.prepare_shortcut()

    def set_right_placeholder(self, text: str) -> None:
        """Set literal placeholder text rendered against the input's right edge."""
        if text == self._right_placeholder:
            return
        self._right_placeholder = text
        self.refresh()

    def render_line(self, y: int) -> Strip:
        """Render the optional right placeholder without adding a layout widget."""
        line = super().render_line(y)
        if self.text or y != 0 or not self.placeholder or not self._right_placeholder:
            return line

        hint = Content.from_text(self._right_placeholder, markup=False)
        right_padding = 1
        gap = self.content_size.width - line.cell_length - hint.cell_length - right_padding
        if gap < 1:
            return line

        placeholder_style = self.get_visual_style("text-area--placeholder")
        styled_hint = hint.stylize(placeholder_style)
        hint_strip = Strip(
            styled_hint.render_segments(self.visual_style),
            styled_hint.cell_length,
        )
        return Strip.join(
            (
                line,
                Strip.blank(gap, self.rich_style),
                hint_strip,
                Strip.blank(right_padding, self.rich_style),
            )
        )

    def _show_history_draft(self, draft: ChatDraft) -> None:
        """Show *draft* while browsing history, the cursor at its end."""
        self.rewrite_draft(draft, select_field=False)

    async def _refresh_history_entries(self) -> None:
        browser = self._history
        if browser.entries or browser.storage_loaded:
            # Appends reach memory before their queued disk writes.  Once this
            # instance has entries, disk can only be an older prefix and must
            # not replace the authoritative in-memory list.
            return
        refreshed_entries = await asyncio.to_thread(
            load_history,
            max_entries=browser.max_entries,
            instance_id=self._instance_id,
        )
        browser.storage_loaded = True
        if not browser.entries:
            browser.entries = list(refreshed_entries)

    def _capture_visible_draft(self) -> None:
        # The whole draft, so stepping back past the newest entry returns its fields and owner too.
        if not self._history_browsing:
            self._history_draft = self.chat_draft()

    async def _browse_history(self, direction: Literal[-1, 1]) -> bool:
        """Move within instance history, returning True when the key was handled."""
        browser = self._history

        # First entry into browsing mode saves the visible draft.
        self._capture_visible_draft()

        self._history_browsing = True

        if browser.index == -1:
            await self._refresh_history_entries()
            # A button can submit or replace the draft while disk history loads
            # in this input's message pump. Resetting browsing revokes that read,
            # including when the submitted draft has already been unlocked again.
            if self.read_only or not self._history_browsing:
                return False
            if not browser.entries:
                self._history_browsing = False
                return False
            browser.index = len(browser.entries) - 1
            self._show_history_draft(ChatDraft(browser.entries[browser.index]))
            return True

        if direction < 0:
            if browser.index <= 0:
                self._show_history_draft(ChatDraft(browser.entries[browser.index]))
                return True
            browser.index -= 1
            self._show_history_draft(ChatDraft(browser.entries[browser.index]))
            return True

        if browser.index < len(browser.entries) - 1:
            browser.index += 1
            self._show_history_draft(ChatDraft(browser.entries[browser.index]))
            return True

        # Past the last entry — restore the saved draft and exit browsing.
        browser.index = -1
        self._history_browsing = False
        self._show_history_draft(self._history_draft or ChatDraft(""))
        return True

    def _reset_history_browsing(self) -> None:
        self._history_browsing = False
        self._history_draft = None
        self._history.reset()

    async def _on_key(self, event) -> None:
        was_readonly = event in self._readonly_keys
        self._readonly_keys.discard(event)
        if was_readonly and not self.read_only:
            # Keys pressed against a queued draft cannot edit its later,
            # unlocked replacement. While still locked, navigation works normally.
            event.stop()
            event.prevent_default()
            return
        # History skips the command list, and a burst of keys can beat its opening.
        # Reuse the read on retry if the first Enter timed out without editing the draft.
        if event.key == "enter" and not self._suggestions_active and self._shortcut_ready is None:
            self._prepare_shortcut_call()
        if self._shortcut_ready is not None and event.key in ("enter", "tab"):
            ready = self._shortcut_ready
            if not ready.is_set():
                # Let an immediate key use the refreshed shortcut. Slow reads
                # keep the usual loading notice instead of stalling input.
                try:
                    async with asyncio.timeout(0.2):
                        await ready.wait()
                except TimeoutError:
                    pass
            if ready.is_set():
                self._shortcut_ready = None
        if event.key in ("up", "down", "tab") and not self.read_only:
            if event.key == "tab" and not self._suggestions_active and self.select_next_prompt_field():
                event.stop()
                event.prevent_default()
                return
            if self.command_key and self.command_key(event.key):
                event.stop()
                event.prevent_default()
                return
        # Prompt history navigation: up on the first row shown, down on the last.
        # Rows, not lines: a long line wrapped onto several rows is still one
        # line, and the arrows move between its rows first.
        # Skip history when suggestion list is active — arrows navigate suggestions instead
        if (
            not self.read_only
            and event.key in _HISTORY_PREVIOUS_KEYS
            and self.navigator.is_first_wrapped_line(self.cursor_location)
            and not self._suggestions_active
            and await self._browse_history(-1)
        ):
            event.stop()
            event.prevent_default()
            return
        if (
            not self.read_only
            and event.key in _HISTORY_NEXT_KEYS
            and self._history.index != -1
            and not self._suggestions_active
            and self.navigator.is_last_wrapped_line(self.cursor_location)
        ):
            if await self._browse_history(1):
                event.stop()
                event.prevent_default()
            return
        if event.key == "ctrl+o":
            event.stop()
            event.prevent_default()
            self.post_message(self.EditorRequested())
            return
        # Shell mode trigger: "!" or fullwidth "!" (U+FF01) at start of empty input
        if (
            event.character in ("!", "\uff01")
            and not self.text
            and self.cursor_location == (0, 0)
            and not self._history_search_active
            and self._request_shell_mode()
        ):
            event.stop()
            event.prevent_default()
            return
        if event.key == "escape":
            self.post_message(self.ShellModeCancelled())
        if event.key in NEWLINE_SHORTCUT_KEYS:
            # Insert newline
            event.stop()
            event.prevent_default()
            start, end = self.selection
            if self._replace_via_keyboard("\n", start, end):
                self.scroll_cursor_visible()
            return
        if event.key == "enter":
            # Submit; while a queued draft holds the composer, Enter is the Send Now button's
            # second trigger. Any other read-only key is swallowed.
            event.stop()
            event.prevent_default()
            action = self._capture_submit()
            frozen = self._enter_actions.pop(event, None)
            if frozen != replace(action, draft_revision=None):
                return
            if self.read_only and action.kind != "steer":
                return
            if self.read_only or self.text.strip() or self._suggestions_active:
                self._reset_history_browsing()
                if not self.read_only and self.command_key and self.command_key("enter"):
                    return
                self.post_message(self.Submitted(action))
            return
        await super()._on_key(event)
        if self._history_search_active:
            return
        # After character insertion, check for @, #, $ triggers; ``/`` needs none, since the
        # draft becoming a bare slash token opens its list (``SlashQueryChanged``).
        # Accept fullwidth variants (U+FF20, U+FF03, U+FF04) for CJK keyboards.
        if (
            event.character in ("@", "\uff20")
            and self.cursor_location == self.document.end
            and self.text.endswith(event.character)
            and is_mention_boundary(self.text, len(self.text) - 1)
        ):
            # A mark at the end opens the list after whitespace, a CJK character or punctuation: "@", "你好@".
            self.post_message(self.FileTrigger())
        elif event.character in ("#", "\uff03") and self.text in ("#", "\uff03") and self.cursor_location == (0, 1):
            self.post_message(self.AgentTrigger())
        elif event.character in ("$", "\uff04") and self.text in ("$", "\uff04") and self.cursor_location == (0, 1):
            self.post_message(self.ModelTrigger())

    def _runs_own_bindings_on_arrival(self, key: str) -> bool:
        # Only the keys InputBar.on_key consumes need to bubble. Deferring
        # editing keys lets the next character overtake Home or Backspace.
        return not (self._suggestions_active and _suggestion_key(key, history=self._history_search_active))

    def add_to_history(self, text: str, *, session_id: str | None = None) -> None:
        """Append *text* to input history (deduplicates consecutive)."""
        self._history.append(text)
        self._history_writer.enqueue(
            text,
            session_id=session_id,
            instance_id=self._instance_id,
            cwd=self._paste_cwd,
        )

    async def on_unmount(self) -> None:
        """Best-effort drain persisted prompt history during TUI shutdown."""
        await self._history_writer.close()

    async def load_prompt_history(self, *, max_entries: int) -> list[str]:
        """Load global MRU entries after making this instance's queued writes visible."""
        await self._history_writer.flush()
        return await asyncio.to_thread(load_history, max_entries=max_entries)


type _InputActionKind = Literal[
    "editor", "new", "send", "submit_running", "side_question", "retry", "interrupt", "steer", "cancel", "unavailable"
]


@dataclass(frozen=True)
class _InputButtonAction:
    """The action and queue ownership visible when an input button was pressed."""

    kind: _InputActionKind
    queue_generation: int
    run_generation: int
    draft_revision: int | None


class _InputBarButton(NonSelectableTextMixin, Button):
    """Input button whose queued press cannot change meaning before dispatch."""

    class ActionPressed(Button.Pressed):
        def __init__(self, button: Button, action: _InputButtonAction) -> None:
            super().__init__(button)
            self.action = action

    def __init__(self, label: Text, *, capture_action: Callable[[], _InputButtonAction], **kwargs: Any) -> None:
        self._capture_action = capture_action
        self._gesture_actions: WeakKeyDictionary[events.Click | events.Key, _InputButtonAction] = WeakKeyDictionary()
        super().__init__(label, **kwargs)

    def post_message(self, message: Message) -> bool:
        if isinstance(message, events.Click) or (isinstance(message, events.Key) and message.key == "enter"):
            self._gesture_actions[message] = self._capture_action()
        # Button.press posts synchronously for both pointer and keyboard
        # activation. Keep its animation and guards, but freeze the action
        # before either this button's or its parent's message pump can yield.
        if type(message) is Button.Pressed and message.button is self:
            message = self.ActionPressed(self, self._capture_action())
        return super().post_message(message)

    async def _on_click(self, event: events.Click) -> None:
        if self._gesture_actions.pop(event, None) != self._capture_action():
            event.stop()
            event.prevent_default()

    async def _on_key(self, event: events.Key) -> None:
        if event.key == "enter":
            # Resolve this button's Enter binding before another message-pump
            # hop can turn a queued Send Now into Interrupt or an idle Send.
            event.stop()
            event.prevent_default()
            if self._gesture_actions.pop(event, None) == self._capture_action():
                self.action_press()


class InputBar(Widget):
    """Multi-line input bar with Send/Stop button.

    - Enter or clicking Send submits the message.
    - Ctrl+J, Shift+Enter and Ctrl+Enter insert a newline for multi-line input.
    - While running, nonempty input offers Send beside Interrupt; a queued draft offers Send Now and Cancel,
      and Enter acts as Send Now.
    """

    DEFAULT_CSS = """
    InputBar {
        height: auto;
        max-height: 9;
        padding: 0;
    }
    InputBar > Horizontal {
        height: auto;
        max-height: 9;
        border: round $tui-border-accent $border-opacity;
    }
    InputBar > Horizontal > #editor-btn {
        width: 3;
        min-width: 3;
        height: 1;
        border: none;
        padding: 0;
        content-align: center middle;
        background: transparent;
        color: $accent;
        text-style: bold;
    }
    InputBar > Horizontal > #editor-btn:hover,
    InputBar > Horizontal > #editor-btn:focus,
    InputBar > Horizontal > #editor-btn.-active {
        background: $foreground;
        color: $background;
    }
    InputBar > Horizontal > _ChatTextArea {
        width: 1fr;
        min-width: 4;
        height: auto;
        max-height: 7;
        background: $foreground 4%;
        padding: 0 0 0 1;
        scrollbar-background: $foreground 12%;
        scrollbar-background-hover: $foreground 16%;
        scrollbar-background-active: $foreground 20%;
    }
    InputBar > Horizontal > #btn-group {
        width: auto;
        height: 1;
        align: left middle;
        padding: 0 1;
    }
    InputBar > Horizontal > #btn-group > Button {
        height: 1;
        border: none;
        padding: 0 1;
        background: $accent;
        color: $button-color-foreground;
    }
    InputBar > Horizontal > #btn-group > #send-btn,
    InputBar > Horizontal > #btn-group > #running-send-btn {
        width: auto;
        min-width: 0;
    }
    InputBar > Horizontal > #btn-group > Button:hover,
    InputBar > Horizontal > #btn-group > Button:focus,
    InputBar > Horizontal > #btn-group > Button.-active {
        background: $foreground;
        color: $background;
    }
    InputBar > Horizontal > #btn-group > #send-btn.-stop {
        background: $error;
    }
    InputBar > Horizontal > #btn-group > #cancel-btn {
        width: 0;
        min-width: 0;
        padding: 0;
        background: $foreground 12%;
        color: $foreground;
    }
    InputBar > Horizontal > #btn-group > #new-btn {
        visibility: hidden;
        width: 0;
        min-width: 0;
        margin: 0;
    }
    InputBar.-locked > Horizontal > #editor-btn {
        color: $text-muted;
    }
    InputBar.-locked > Horizontal > _ChatTextArea {
        color: $text-muted;
    }
    """

    agent_running: reactive[bool] = reactive(False)
    agent_loading: reactive[bool] = reactive(False)
    locked: reactive[bool] = reactive(False)
    injection_phase: reactive[Literal["", "queued", "steering"]] = reactive("")
    has_messages: reactive[bool] = reactive(False)
    shell_mode: reactive[bool] = reactive(False)
    # ``_retry_label`` is a semantic plain attribute, so label-only transitions
    # (e.g. Retry -> Continue while retry_mode stays True) reach the interaction
    # refresh via the always-firing watcher; the refresh itself dedupes.
    retry_mode: reactive[bool] = reactive(False, always_update=True)
    retry_pending: reactive[bool] = reactive(False)
    _retry_label: InputLabel

    class DraftChanged(Message):
        """Posted when the draft's text or owner changed, however (an edit, a whole write).

        The input bar posts it itself: a message the text area posts while the
        input bar is handling one (a submit's whole write) has the input bar as
        its sender, and Textual stops such a message there.
        """

    class UserSubmitted(Message):
        """Posted when the user submits text: *text* stripped, *draft* the composer's whole draft it came from."""

        def __init__(self, text: str, draft: ChatDraft | None = None, *, retained: RetainedDraft | None = None) -> None:
            self.text = text
            self.draft = draft if draft is not None else ChatDraft(text)
            self.retained = retained
            super().__init__()

    class ReferenceOpened(Message):
        """Posted when a live label in the draft is clicked: *reference* is what it stands for."""

        def __init__(self, reference: DraftReference) -> None:
            self.reference = reference
            super().__init__()

    class SteerRequested(Message):
        """Try steering with the queued message."""

        def __init__(self, queue_generation: int) -> None:
            super().__init__()
            self.queue_generation = queue_generation

    class CancelQueueRequested(Message):
        """Withdraw the queued message for editing."""

        def __init__(self, queue_generation: int) -> None:
            super().__init__()
            self.queue_generation = queue_generation

    class InterruptRequested(Message):
        """Posted when the user clicks Interrupt."""

        def __init__(self, run_generation: int) -> None:
            super().__init__()
            self.run_generation = run_generation

    class RetryRequested(Message):
        """Posted when the user clicks Retry / Continue.

        Carries the current input-bar text (may be empty).  When
        non-empty, the engine uses it as the mid-turn continuation
        prompt instead of the default ``"continue"`` placeholder.
        *draft* is the composer's whole draft that text came from (its
        unfilled fields included), for a refused Continue to give back.
        """

        def __init__(self, text: str = "", draft: ChatDraft | None = None) -> None:
            self.text = text
            self.draft = draft
            super().__init__()

    class ShellModeRequested(Message):
        """Posted when the user requests shell mode from the input."""

    class EditorRequested(Message):
        """Request the message editor: the whole draft, or with *reference_start* only the paste label clicked there."""

        def __init__(self, reference_start: int | None = None) -> None:
            self.reference_start = reference_start
            super().__init__()

    class SlashQueryChanged(Message):
        """Posted when the draft becomes a bare slash token (``/``, ``/name``) while no suggestion list is open.

        The one way a ``/`` list opens from the draft: typing ``/`` into an
        empty draft, or deleting back to the token, both arrive here.
        """

        def __init__(self, text: str) -> None:
            self.text = text
            super().__init__()

    class NewSessionRequested(Message):
        """Posted when the user clicks New."""

    class FileTriggered(Message):
        """Posted when ``@`` is typed at a file-mention boundary."""

    class AgentTriggered(Message):
        """Posted when ``#`` is typed at start of empty input."""

    class ModelTriggered(Message):
        """Posted when ``$`` is typed at start of empty input."""

    class SuggestionNavigate(Message):
        """Arrow key pressed while suggestions are active."""

        def __init__(self, direction: str) -> None:
            self.direction = direction
            super().__init__()

    class SuggestionSelect(Message):
        """Tab or Enter pressed while suggestions are active."""

        def __init__(self, execute: bool = False) -> None:
            self.execute = execute
            super().__init__()

    class SuggestionDismiss(Message):
        """Escape pressed while suggestions are active."""

    class TextChanged(Message):
        """Text changed while suggestions are active."""

        def __init__(self, text: str) -> None:
            self.text = text
            super().__init__()

    class LockedChanged(Message):
        """Posted when queued-injection locking changes."""

        def __init__(self, locked: bool) -> None:
            self.locked = locked
            super().__init__()

    def __init__(
        self,
        placeholder: str | Content | None = None,
        *,
        locale_controller: LocaleController | None = None,
        **kwargs: Any,
    ) -> None:
        self._draft_revision = 0
        self._dismissed_revision = -1
        self._queue_generation = 0
        self._run_generation = 0
        self._locale_controller = locale_controller
        self._uses_default_placeholder = placeholder is None
        self._placeholder = placeholder if placeholder is not None else _build_prompt_placeholder(self._localizer())
        self._suggestions_active: bool = False
        # Session restore/workspace updates replace this before normal use; this covers early paste during startup.
        self._paste_cwd: str = safe_getcwd()
        self._clipboard_image_dir: Path | None = None
        self._spin_timer: Timer | None = None
        self._lock_label: InputLabel = ""
        self._lock_stop_style: bool = False
        self._lock_spin_prompt: bool = False
        self._interaction_signature: tuple[object, ...] | None = None
        self._button_geometry_dirty = False
        self._retry_label = INPUT_CONTINUE.bind()
        self._inject_placeholder = _build_inject_placeholder(self._localizer())
        self._history_search_placeholder = _build_history_search_placeholder(self._localizer())
        self.command_key: Callable[[str], bool] | None = None
        self.prepare_shortcut: Callable[[], asyncio.Event | None] | None = None
        self.submit_router: SubmitRouter | None = None
        """Where a submit goes (:class:`SubmitRequest`); the screen installs its own, else :func:`default_submit_route`."""
        self.draft_place: Callable[[], object] | None = None
        """Where a prompt shortcut's owner holds (``DraftTextArea.draft_place``); the screen installs its session and folder."""
        # When the unfilled-fields warning was shown, for which draft revision, and its toast.
        self._prompt_fields_warned: tuple[float, int, Notification] | None = None
        super().__init__(**kwargs)

    def set_suggestions_active(self, active: bool, mode: str = "") -> None:
        """Set suggestion-active state on both InputBar and _ChatTextArea."""
        if self._suggestions_active and not active:
            self._dismissed_revision = self._draft_revision
        self._suggestions_active = active
        self._suggestion_mode = mode
        text_area = self.query_one("#chat-input", _ChatTextArea)
        text_area._suggestions_active = active
        text_area._history_search_active = active and mode == "history"
        self._apply_placeholders(text_area)

    def _apply_placeholders(self, text_area: _ChatTextArea) -> None:
        """Show the placeholder and right-edge hint for the current input mode.

        Both setters skip unchanged values, so a repeated call repaints nothing.
        """
        if text_area._history_search_active:
            text_area.placeholder = self._history_search_placeholder
            text_area.set_right_placeholder("")
            return
        text_area.placeholder = self._inject_placeholder if self.agent_running else self._placeholder
        text_area.set_right_placeholder(self._render_newline_hint())

    @property
    def suggestions_active(self) -> bool:
        """Whether the completion suggestion list is currently using input keys."""
        return self._suggestions_active

    def set_paste_cwd(self, cwd: str) -> None:
        """Set the cwd used to resolve relative pasted/dropped image paths."""
        self._paste_cwd = cwd
        if self.is_mounted:
            self.query_one("#chat-input", _ChatTextArea).set_paste_cwd(cwd)

    def _draft_place_now(self) -> object:
        return self.draft_place() if self.draft_place is not None else None

    @property
    def paste_cwd(self) -> str:
        """The folder relative pasted or dropped image paths resolve against."""
        return self._paste_cwd

    @property
    def clipboard_image_dir(self) -> Path | None:
        """The session-scoped folder pasted clipboard images are saved to."""
        return self._clipboard_image_dir

    def set_clipboard_image_dir(self, directory: str | Path | None) -> None:
        """Set the session-scoped directory used for clipboard image attachments."""
        self._clipboard_image_dir = Path(directory) if directory is not None else None
        if self.is_mounted:
            self.query_one("#chat-input", _ChatTextArea).set_clipboard_image_dir(self._clipboard_image_dir)

    def compose(self) -> ComposeResult:
        with Horizontal():
            yield _InputBarButton(Text(">"), id="editor-btn", capture_action=lambda: self._button_action("editor-btn"))
            yield _ChatTextArea(
                id="chat-input",
                capture_submit=lambda: self._button_action("chat-input"),
                request_shell_mode=self._request_shell_mode,
                draft_changed=self._advance_draft_revision,
                compact=True,
                soft_wrap=True,
                show_line_numbers=False,
            )
            with Horizontal(id="btn-group"):
                running_send = _InputBarButton(
                    Text(self._render_label(INPUT_SEND.bind())),
                    id="running-send-btn",
                    capture_action=lambda: self._button_action("running-send-btn"),
                )
                running_send.display = False
                yield running_send
                yield _InputBarButton(
                    Text(self._render_label(INPUT_SEND.bind())),
                    id="send-btn",
                    capture_action=lambda: self._button_action("send-btn"),
                )
                cancel = _InputBarButton(
                    Text(self._render_label(INPUT_CANCEL_QUEUE.bind())),
                    id="cancel-btn",
                    capture_action=lambda: self._button_action("cancel-btn"),
                )
                cancel.display = False
                yield cancel
                yield _InputBarButton(
                    Text(self._render_label(INPUT_NEW.bind())),
                    id="new-btn",
                    capture_action=lambda: self._button_action("new-btn"),
                    variant="primary",
                    flat=True,
                    tooltip=Text(self._render_label(INPUT_NEW_DESCRIPTION.bind())),
                )

    def on_mount(self) -> None:
        if self._locale_controller is not None:
            self._locale_controller.register_surface(self)
        ta = self.query_one("#chat-input", _ChatTextArea)
        ta.set_paste_cwd(self._paste_cwd)
        ta.set_clipboard_image_dir(self._clipboard_image_dir)
        ta.draft_place = self._draft_place_now
        ta.command_key = self.command_key
        ta.prepare_shortcut = self.prepare_shortcut
        self._apply_placeholders(ta)
        self.focus_input()
        # Pin the group to the current visible button widths. Subsequent state
        # changes remap only this fixed InputBar row, never MainScreen layout.
        self._set_btn_label(self._render_label(INPUT_SEND.bind()), defer_geometry=True)
        self._refresh_interaction_state()

    def on_unmount(self) -> None:
        if self._locale_controller is not None:
            self._locale_controller.unregister_surface(self)

    def refresh_localization(self) -> None:
        """Retranslate placeholders and semantic button state in place."""
        if self._uses_default_placeholder:
            self._placeholder = _build_prompt_placeholder(self._localizer())
        self._inject_placeholder = _build_inject_placeholder(self._localizer())
        self._history_search_placeholder = _build_history_search_placeholder(self._localizer())
        self._interaction_signature = None
        if not self.is_mounted:
            return
        self._apply_placeholders(self.query_one("#chat-input", _ChatTextArea))
        self._set_btn_label(
            self._render_label(INPUT_NEW.bind()),
            button_id="new-btn",
            defer_geometry=True,
        )
        self.query_one("#new-btn", Button).tooltip = Text(self._render_label(INPUT_NEW_DESCRIPTION.bind()))
        self._refresh_interaction_state()

    def _localizer(self) -> Localizer | None:
        controller = self._locale_controller
        if controller is None:
            return None
        return controller.localizer

    def _render_label(self, label: InputLabel) -> str:
        if isinstance(label, str):
            return label
        localizer = self._localizer()
        if localizer is None:
            return format_message(label)
        return render_str(localizer, label)

    def _render_newline_hint(self) -> str:
        return self._render_label(_INPUT_NEWLINE_HINT.bind(shortcut="Ctrl+J"))

    def _update_new_btn_visibility(self) -> None:
        """Show New when Chat has history and execution is idle."""
        btn = self.query_one("#new-btn", Button)
        # Admission can outlive an interrupted run's unwind. Reflect the
        # navigation guard instead of leaving a seemingly actionable button.
        btn.disabled = self.retry_pending
        visible = self.has_messages and not self.retry_mode and not self.agent_running and not self.agent_loading
        width = Scalar.from_number(Text(str(btn.label)).cell_len + 4 if visible else 0)
        changed = btn.styles.set_rule("width", width)
        changed = btn.styles.set_rule("min_width", width) or changed
        changed = btn.styles.set_rule("margin", Spacing(0, 0, 0, 1 if visible else 0)) or changed
        changed = btn.styles.set_rule("padding", Spacing(0, 1, 0, 1) if visible else Spacing.all(0)) or changed
        changed = btn.styles.set_rule("visibility", "visible" if visible else "hidden") or changed
        if not visible and btn.has_focus:
            btn.blur()
        if changed:
            self._mark_button_geometry_dirty()
        self._flush_button_geometry()

    def watch_agent_running(self, running: bool) -> None:
        self._run_generation += 1
        if running:
            self.retry_mode = False
        self._refresh_interaction_state()

    def watch_agent_loading(self, loading: bool) -> None:
        self._refresh_interaction_state()

    def watch_locked(self, locked: bool) -> None:
        if locked and self.is_mounted:
            self.query_one("#chat-input", _ChatTextArea)._reset_history_browsing()
        elif not locked:
            self.injection_phase = ""
        self.post_message(self.LockedChanged(locked))
        self._refresh_interaction_state()

    def validate_injection_phase(self, phase: Literal["", "queued", "steering"]) -> Literal["", "queued", "steering"]:
        """Queue actions belong only to a locked composer, including delayed worker updates."""
        return phase if self.locked else ""

    def watch_injection_phase(self, _phase: str) -> None:
        self._refresh_interaction_state()

    def watch_retry_mode(self, retry: bool) -> None:
        self._refresh_interaction_state()

    def watch_retry_pending(self, pending: bool) -> None:
        self._refresh_interaction_state()

    def _set_btn_label(
        self,
        label: str,
        *,
        button_id: str = "send-btn",
        defer_geometry: bool = False,
    ) -> None:
        """Set a cell-aware natural label width without escalating screen layout."""
        btn = self.query_one(f"#{button_id}", Button)
        if str(btn.label) != label:
            btn.label = Text(label)
        changed = False
        if button_id in ("send-btn", "running-send-btn", "cancel-btn"):
            width = Scalar.from_number(Text(label).cell_len + 4)
            changed = btn.styles.set_rule("width", width)
            changed = btn.styles.set_rule("min_width", width) or changed
        else:
            changed = True
        if changed:
            self._mark_button_geometry_dirty()
        if not defer_geometry:
            self._flush_button_geometry()

    def _mark_button_geometry_dirty(self) -> None:
        """Invalidate only the InputBar row affected by button geometry."""
        self._button_geometry_dirty = True
        if self.is_mounted:
            group = self.query_one("#btn-group", Horizontal)
            self._pin_button_group_width(group)
            group._clear_arrangement_cache()
            row = group.parent
            if isinstance(row, Widget):
                row._clear_arrangement_cache()

    def _set_button_display(self, button: Button, visible: bool) -> None:
        """Keep the displayed-child focus cache in sync with a local geometry change."""
        if button.styles.set_rule("display", "block" if visible else "none"):
            # The public display setter invalidates this cache before requesting
            # layout. Keep its cache update, then remap only our fixed row.
            self.query_one("#btn-group", Horizontal)._nodes.updated()
            self._mark_button_geometry_dirty()

    def _flush_button_geometry(self) -> None:
        """Apply cache-local geometry, deferring while an overlay is active."""
        if not self._button_geometry_dirty or not self.is_mounted or self.app.screen is not self.screen:
            return
        group = self.query_one("#btn-group", Horizontal)
        group._clear_arrangement_cache()
        row = group.parent
        if not isinstance(row, Widget):
            return
        row._clear_arrangement_cache()
        resync_compositor_regions(row)
        self._button_geometry_dirty = False

    def _pin_button_group_width(self, group: Horizontal) -> None:
        """Content-size the group from its currently visible buttons."""
        visible = [button for button in group.query(Button) if button.display and button.styles.visibility != "hidden"]
        width = sum(Text(str(button.label)).cell_len + 4 for button in visible)
        width += max(0, len(visible) - 1) + _BUTTON_GROUP_HORIZONTAL_PADDING
        group.styles.set_rule("width", Scalar.from_number(width))

    def sync_deferred_button_geometry(self) -> None:
        """Apply geometry deferred while an overlay covered the owning screen."""
        self._flush_button_geometry()

    def _set_prompt_spinner(self, active: bool) -> None:
        if active:
            if self._spin_timer is None:
                self._spin_timer = self.set_interval(0.08, self._spin_prompt)
            return
        if self._spin_timer is not None:
            self._spin_timer.stop()
            self._spin_timer = None
        self.query_one("#editor-btn", Button).label = Text(">")

    def _request_editor(self, reference_start: int | None = None) -> None:
        """Request the prompt editor through the shared keyboard/button path."""
        if self.locked or self.shell_mode:
            return
        # A mouse press focuses the prompt button before this handler runs.
        # Restore the chat input first so closing the editor returns focus and
        # its cursor to the draft instead of leaving focus on the button.
        self.focus_input()
        if self._suggestions_active:
            self.post_message(self.SuggestionDismiss())
        self.post_message(self.EditorRequested(reference_start))

    def _refresh_interaction_state(self) -> None:
        """Derive the complete input/button state from the current mode flags."""
        ta = self.query_one("#chat-input", _ChatTextArea)
        btn = self.query_one("#send-btn", Button)
        self.query_one("#editor-btn", Button).disabled = self.locked or self.shell_mode
        draft = ta.chat_draft()
        slash = draft.command_source().slash
        side_question = slash is not None and slash.name == "btw"
        open_history = side_question and slash is not None and not slash.arguments.strip()

        signature = (
            self.locked,
            self.injection_phase,
            self._lock_label,
            self._lock_stop_style,
            self._lock_spin_prompt,
            self.agent_running,
            self.agent_loading,
            self.retry_mode,
            self.retry_pending,
            self._retry_label,
            bool(ta.text.strip()),
            self.has_messages,
            self.shell_mode,
            side_question,
            open_history,
        )
        if signature == self._interaction_signature:
            return
        self._interaction_signature = signature

        # Editing and actions are independent: a queued draft keeps focus, while its buttons work.
        ta.read_only = self.locked
        ta.disabled = False
        self.set_class(self.locked, "-locked")
        running_send = self.query_one("#running-send-btn", Button)
        show_running_send = self._can_send_while_running()
        if running_send.has_focus and not show_running_send:
            self.focus_input()
        running_send.disabled = not show_running_send
        self._set_button_display(running_send, show_running_send)
        if btn.styles.set_rule("margin", Spacing(0, 0, 0, 1 if show_running_send else 0)):
            self._mark_button_geometry_dirty()
        self._set_btn_label(self._render_label(INPUT_SEND.bind()), button_id="running-send-btn", defer_geometry=True)
        cancel = self.query_one("#cancel-btn", Button)
        queued = self.injection_phase == "queued"
        if cancel.has_focus and not queued:
            self.focus_input()
        self._set_button_display(cancel, queued)
        self._set_btn_label(self._render_label(INPUT_CANCEL_QUEUE.bind()), button_id="cancel-btn", defer_geometry=True)
        cancel.styles.set_rule("margin", Spacing(0, 0, 0, 1))
        cancel.styles.set_rule("padding", Spacing(0, 1, 0, 1))
        cancel.tooltip = Text(self._render_label(_INPUT_CANCEL_DESCRIPTION.bind()))
        row = self.query_one("#btn-group").parent
        if isinstance(row, Widget):
            title = _INPUT_QUEUED_HINT if queued else _INPUT_STEERING
            row.border_title = Text(self._render_label(title.bind())) if self.injection_phase else ""
        btn.tooltip = Text(self._render_label(_INPUT_STEER_DESCRIPTION.bind())) if queued else None
        if self.locked:
            label = INPUT_STEER if queued else INPUT_INTERRUPT
            self._set_btn_label(
                self._render_label(label.bind() if self.injection_phase else self._lock_label or INPUT_QUEUED.bind()),
                defer_geometry=True,
            )
            btn.set_class(
                self.injection_phase == "steering" or (not self.injection_phase and self._lock_stop_style), "-stop"
            )
            btn.disabled = not bool(self.injection_phase)
            self._set_prompt_spinner(self._lock_spin_prompt)
            self._update_new_btn_visibility()
            return

        ta.show_cursor = True
        self._set_prompt_spinner(False)

        if self.agent_running:
            self._set_btn_label(self._render_label(INPUT_INTERRUPT.bind()), defer_geometry=True)
            btn.add_class("-stop")
            btn.disabled = False
        elif side_question:
            self._set_btn_label(
                self._render_label((INPUT_BTW_OPEN if open_history else INPUT_BTW_SEND).bind()), defer_geometry=True
            )
            btn.remove_class("-stop")
            btn.disabled = self.retry_pending or self.agent_loading
        else:
            btn.remove_class("-stop")
            retry = self.retry_mode
            label = self._retry_label if retry else INPUT_SEND.bind()
            self._set_btn_label(self._render_label(label), defer_geometry=True)
            btn.disabled = self.retry_pending or self.agent_loading or (not retry and not bool(ta.text.strip()))

        self._apply_placeholders(ta)
        self._update_new_btn_visibility()

    def watch_has_messages(self, _has_messages: bool) -> None:
        self._refresh_interaction_state()

    def watch_shell_mode(self, shell_mode: bool) -> None:
        ta = self.query_one("#chat-input", _ChatTextArea)
        if not shell_mode:
            # Restore normal state when exiting shell mode
            ta.clear()
        self._refresh_interaction_state()

    def _request_shell_mode(self) -> bool:
        """Consume the opening exclamation mark only when the composer can open the shell."""
        if self.agent_running or self.agent_loading or self.locked:
            return False
        self.post_message(self.ShellModeRequested())
        return True

    def on__chat_text_area_editor_requested(self, event: _ChatTextArea.EditorRequested) -> None:
        """Forward editor requests when the chat draft remains writable."""
        event.stop()
        self._request_editor()

    def on__chat_text_area_shell_mode_cancelled(self, event: _ChatTextArea.ShellModeCancelled) -> None:
        event.stop()
        if self._suggestions_active:
            self.post_message(self.SuggestionDismiss())

    def on__chat_text_area_file_trigger(self, event: _ChatTextArea.FileTrigger) -> None:
        event.stop()
        if self.locked or self.shell_mode:
            return
        self.post_message(self.FileTriggered())

    def on__chat_text_area_agent_trigger(self, event: _ChatTextArea.AgentTrigger) -> None:
        event.stop()
        if self.agent_running or self.agent_loading or self.locked or self.shell_mode:
            return
        self.post_message(self.AgentTriggered())

    def on__chat_text_area_model_trigger(self, event: _ChatTextArea.ModelTrigger) -> None:
        event.stop()
        # Same four guards the status-bar selectors use: a profile switch that
        # lands mid-load is dropped downstream, after the draft is already gone.
        if self.agent_running or self.agent_loading or self.locked or self.shell_mode:
            return
        self.post_message(self.ModelTriggered())

    def on__chat_text_area_submitted(self, event: _ChatTextArea.Submitted) -> None:
        """Forward Enter-submit, selecting the active suggestion when applicable."""
        event.stop()
        if not self.display or event.action != self._button_action("chat-input"):
            return
        if event.action.kind == "steer":
            # Enter over a queued draft does what Send Now does: steer with the queued message.
            self.post_message(self.SteerRequested(event.action.queue_generation))
            return
        self.submit_from_input()

    def submit_from_input(self) -> None:
        """Use the same suggestion, validation and routing rules for Enter and running Send."""
        if not self.display:
            return
        if self._suggestions_active and self._suggestion_mode == "history":
            self.post_message(self.SuggestionSelect(execute=True))
            return
        if self.retry_pending or self.locked:
            return
        if self.agent_loading:
            self._refresh_interaction_state()
            return
        if self._suggestions_active:
            if self._suggestion_mode in ("files", "agents", "models", "commands", "subcommands"):
                self.post_message(self.SuggestionSelect(execute=True))
                return
            self.post_message(self.SuggestionDismiss())
        # In retry_mode Enter offers what Continue does: the typed text rides
        # along as a mid-turn note rather than starting a brand-new turn.
        self._submit(continue_turn=self.retry_mode and not self.agent_running, runs_commands=True)

    def submit_typed_command(self) -> None:
        self._submit(continue_turn=self.retry_mode and not self.agent_running, runs_commands=True, enter=True)

    def _submit(self, *, continue_turn: bool, runs_commands: bool, enter: bool = False) -> None:
        """Hand the draft to where the router sends it: the one place a submit leaves the composer.

        A draft the screen takes stays as it is (a send that locks it, or
        text that waits). Otherwise the text is posted and the composer
        cleared, except a message while a turn runs, which the injection
        lock keeps on screen. Every gesture asks here, once, before sending
        a draft whose prompt fields are still unfilled.
        """
        if self.locked:
            return
        ta = self.query_one("#chat-input", _ChatTextArea)
        draft = ta.chat_draft()
        text = draft.text.strip()
        if not text and not continue_turn:
            self._refresh_interaction_state()
            return
        if text and not self._confirm_unfilled_prompt_fields():
            return
        if text and not self.confirm_no_quote_in_command(draft):
            return
        ta._reset_history_browsing()
        router = self.submit_router or default_submit_route
        route = (
            router(SubmitRequest(draft, continue_turn=continue_turn, runs_commands=runs_commands, enter=enter))
            if text
            else "continue"
        )
        if route == "taken":
            self._refresh_interaction_state()
            return
        # The one place text leaves the composer: its labels expand here, and the
        # draft rides along whole for whatever hands it back.
        sent = draft.sent_text() if text else ""
        retained = self.draft_identity() if route == "message" and self.agent_running else None
        if route == "continue":
            self.post_message(self.RetryRequested(text=sent, draft=draft if text else None))
        else:
            self.post_message(self.UserSubmitted(sent, draft, retained=retained))
        if retained is None:
            ta.leave_draft()
        self._refresh_interaction_state()

    def leave_direct(self) -> Callable[[ChatDraft], bool]:
        """Leave the invocation on the undo stack and return an edit for this departure only."""
        area = self.query_one("#chat-input", _ChatTextArea)
        area.leave_draft()
        revision, place, app = self.draft_revision, self._draft_place_now(), self.app

        def restore(draft: ChatDraft) -> bool:
            if (
                not self.is_attached
                or not area.is_attached
                or self.screen not in app.screen_stack
                or self.locked
                or self.shell_mode
                or not self.display
                or self.draft_revision != revision
                or self._draft_place_now() != place
                or area.text
            ):
                return False
            # The expansion differs from the invocation. take_back would clear its undo history.
            self.rewrite_draft(draft)
            return True

        return restore

    def submit_input(self) -> None:
        """Send the draft as the Send button does."""
        if not self.display or self.agent_loading or self.retry_pending or self.locked:
            self._refresh_interaction_state()
            return
        self._submit(continue_turn=False, runs_commands=True)

    def _advance_draft_revision(self) -> None:
        """Invalidate draft credentials synchronously, including edit/undo before dispatch."""
        self._draft_revision += 1

    def on_draft_text_area_draft_owner_changed(self, event: DraftTextArea.DraftOwnerChanged) -> None:
        event.stop()
        # The owner is part of the draft: an open editor must see it changed.
        self.post_message(self.DraftChanged())

    def on_text_area_changed(self, event: TextArea.Changed) -> None:
        """Forward text changes when suggestions are active, or offer a closed list a ``/name`` draft."""
        self.post_message(self.DraftChanged())
        text = event.text_area.text
        chat_input = event.text_area if isinstance(event.text_area, _ChatTextArea) else None
        if self._suggestions_active:
            self.post_message(self.TextChanged(text))
        elif (
            chat_input is not None
            and not self.locked
            and not self.shell_mode
            and not chat_input._history_browsing
            and (slash := parse_slash_draft(text.lstrip())) is not None
            and slash.bare
        ):
            # Deleting back from "/name args" (or after the list closed) brings the list back, as in opencode.
            self.post_message(self.SlashQueryChanged(text))
        self._refresh_interaction_state()

    def on_key(self, event) -> None:
        """Intercept arrow keys and Tab when suggestions are active, and page keys for prompt history."""
        if not self._suggestions_active or not _suggestion_key(event.key, history=self._suggestion_mode == "history"):
            return
        event.stop()
        event.prevent_default()
        if event.key == "tab":
            self.post_message(self.SuggestionSelect())
        else:
            self.post_message(self.SuggestionNavigate(direction=event.key))

    def _can_send_while_running(self) -> bool:
        return (
            self.agent_running
            and not (self.locked or self.agent_loading or self.retry_pending or self.shell_mode)
            and bool(self.value.strip())
        )

    def _button_action(self, button_id: str | None) -> _InputButtonAction:
        """Resolve what a button, or Enter in ``chat-input``, means now, independently of any label."""
        kind: _InputActionKind = "unavailable"
        if button_id == "chat-input":
            if self.locked and self.injection_phase == "queued":
                kind = "steer"
            elif not (self.locked or self.retry_pending or self.agent_loading):
                kind = "send"
        elif button_id == "running-send-btn":
            if self._can_send_while_running():
                kind = "submit_running"
        elif button_id == "editor-btn":
            if not self.locked and not self.shell_mode:
                kind = "editor"
        elif self.injection_phase:
            if button_id == "cancel-btn" and self.injection_phase == "queued":
                kind = "cancel"
            elif button_id == "send-btn":
                kind = "steer" if self.injection_phase == "queued" else "interrupt"
        elif not (self.locked or self.retry_pending or self.agent_loading):
            if button_id == "new-btn":
                kind = "new"
            elif button_id == "send-btn":
                if self.agent_running:
                    kind = "interrupt"
                elif self._is_side_question():
                    kind = "side_question"
                elif self.retry_mode:
                    kind = "retry"
                else:
                    kind = "send"
        return _InputButtonAction(
            kind,
            self._queue_generation,
            self._run_generation,
            self._draft_revision if kind in ("send", "submit_running", "side_question", "retry") else None,
        )

    def owns_running_action(self, run_generation: int) -> bool:
        """A delayed Interrupt may only stop the run that displayed it."""
        return self.agent_running and self._run_generation == run_generation

    def owns_queued_action(self, queue_generation: int) -> bool:
        """Recheck ownership after a queue action travelled to the main screen."""
        return self.locked and self.injection_phase == "queued" and self._queue_generation == queue_generation

    @on(Button.Pressed)
    def on_button_pressed(self, event: Button.Pressed) -> None:
        event.stop()
        if not self.display:
            return
        action = self._button_action(event.button.id)
        if isinstance(event, _InputBarButton.ActionPressed) and event.action != action:
            return
        if action.kind == "editor":
            self._request_editor()
        elif action.kind == "submit_running":
            self.focus_input()
            self.submit_from_input()
        elif action.kind in ("steer", "cancel"):
            self.focus_input()
            self.post_message(
                self.SteerRequested(action.queue_generation)
                if action.kind == "steer"
                else self.CancelQueueRequested(action.queue_generation)
            )
        elif action.kind == "new":
            self.post_message(self.NewSessionRequested())
        elif action.kind == "interrupt":
            if self.injection_phase:
                self.focus_input()
            self.post_message(self.InterruptRequested(action.run_generation))
        elif action.kind == "retry":
            # In retry mode the button always resumes the current turn.
            # Any text the user typed rides along as a mid-turn note;
            # the engine will use it as the continuation prompt in place
            # of the default ``"continue"`` placeholder.
            self._submit(continue_turn=True, runs_commands=False)
        elif action.kind in ("send", "side_question"):
            self.submit_input()

    def _is_side_question(self) -> bool:
        draft = self.query_one("#chat-input", _ChatTextArea).chat_draft()
        slash = draft.command_source().slash
        return slash is not None and slash.name == "btw"

    def confirm_no_quote_in_command(self, draft: ChatDraft) -> bool:
        """Return whether no command *draft* runs holds a quote; warn and keep the draft when one does.

        A quote never acts (``draft_references.inert_quote``), but one inside a
        prompt shortcut's ``!`command``` would be run as part of it, wherever
        the command's text comes from (typed, or a paste). Judged on what the
        draft sends; only a shortcut's draft runs commands.
        """
        if draft.owner is None or draft.is_managed_shortcut:
            return True
        sent, quotes = expand_with_quote_spans(
            draft.text.strip(), draft.references, offset=len(draft.text) - len(draft.text.lstrip())
        )
        commands = shell_command_spans(sent)
        if not any(
            start < quote_end and quote_start < end for quote_start, quote_end in quotes for start, end in commands
        ):
            return True
        localizer = widget_localizer(self)
        self.app.post_message(
            Notify(
                Notification(
                    render_str(localizer, _INPUT_QUOTE_IN_COMMAND.bind()),
                    title=render_str(localizer, _INPUT_QUOTE_IN_COMMAND_TITLE.bind()),
                    severity="warning",
                    markup=False,
                )
            )
        )
        return False

    def _confirm_unfilled_prompt_fields(self) -> bool:
        """Return whether a submit may go ahead with the draft's prompt fields.

        With fields left unfilled the first submit only warns; a second one on
        the same draft within :data:`_PROMPT_FIELDS_CONFIRM_SECONDS` sends it as is.
        """
        count = len(self.query_one("#chat-input", _ChatTextArea).prompt_fields)
        if not count:
            if self._prompt_fields_warned is not None:
                dismiss_toast(self.app, self._prompt_fields_warned[2])
            self._prompt_fields_warned = None
            return True
        now = monotonic()
        warned = self._prompt_fields_warned
        if (
            warned is not None
            and warned[1] == self._draft_revision
            and now - warned[0] <= _PROMPT_FIELDS_CONFIRM_SECONDS
        ):
            self._prompt_fields_warned = None
            # The draft is going out: the "Not sent" warning no longer holds.
            dismiss_toast(self.app, warned[2])
            return True
        localizer = widget_localizer(self)
        notification = Notification(
            render_str(localizer, _INPUT_PROMPT_FIELDS_PENDING.bind(count=count)),
            title=render_str(localizer, _INPUT_PROMPT_FIELDS_PENDING_TITLE.bind()),
            severity="warning",
            timeout=_PROMPT_FIELDS_CONFIRM_SECONDS + 1,
            markup=False,
        )
        self._prompt_fields_warned = (now, self._draft_revision, notification)
        self.app.post_message(Notify(notification))
        return False

    def on_draft_text_area_reference_clicked(self, event: DraftTextArea.ReferenceClicked) -> None:
        event.stop()
        if event.reference.kind == "paste":
            self._request_editor(event.start)
        else:
            self.post_message(self.ReferenceOpened(event.reference))

    def insert_reference(
        self,
        kind: ReferenceKind,
        content: str,
        *,
        following_text: str | None = None,
        focus: bool = True,
    ) -> str | None:
        """Insert a reference, optionally followed by a comment as one edit."""
        if self.shell_mode or not self.display:
            return None
        ta = self.query_one("#chat-input", _ChatTextArea)
        label = ta.insert_reference(kind, content, following_text=following_text)
        if label is None:
            return None
        if focus:
            self.focus_input()
        self._refresh_interaction_state()
        return label

    def add_diff_quote(self, content: str, comment: str) -> DraftReference | None:
        """Add one Diff quote, returning the reference actually owned by the composer."""
        label = self.insert_reference("quote", content, following_text=comment, focus=False)
        if label is None:
            return None
        return next(entry for entry in reversed(self.draft().references.entries) if entry.label == label)

    def probe_diff_comment(self, handle: DraftReference) -> CommentProbe:
        return self.query_one("#chat-input", _ChatTextArea).probe_comment(handle)

    def diff_comment(self, handle: DraftReference) -> str | None:
        return self.query_one("#chat-input", _ChatTextArea).comment(handle)

    def replace_diff_comment(self, handle: DraftReference, old: str, new: str) -> CommentReplacement:
        if self.locked or self.shell_mode or not self.display:
            return "unavailable"
        area = self.query_one("#chat-input", _ChatTextArea)
        result = area.replace_comment(handle, old, new)
        if result == "success" and old != new:
            self._draft_revision += 1
            area._reset_history_browsing()
            self._refresh_interaction_state()
        return result

    @property
    def can_expand_prompt(self) -> bool:
        return self.display and not (self.locked or self.retry_pending or self.shell_mode)

    def expand_prompt(self, draft: ChatDraft) -> None:
        """Replace the draft with an expanded prompt shortcut, its first unfilled field selected.

        The expansion is this draft rewritten around the arguments typed in it:
        the labels it carries over still name what they named. An empty
        expansion is the same reversible clear step as any other empty whole
        write, with no owner carried by its empty side.
        """
        if not self.can_expand_prompt:
            return
        self.rewrite_draft(draft, select_field=True)
        self.focus_input()

    def _lock(self, label: InputLabel, *, stop_style: bool, spin_prompt: bool = True) -> None:
        """Lock the input bar — text stays visible, input becomes read-only."""
        self._lock_label = label
        self._lock_stop_style = stop_style
        self._lock_spin_prompt = spin_prompt
        self.locked = True
        self._refresh_interaction_state()

    def lock_with_text(self) -> None:
        """Lock while a typed injection is queued for a running agent."""
        self._queue_generation += 1
        self._lock(INPUT_QUEUED.bind(), stop_style=False, spin_prompt=False)
        self.injection_phase = "queued"

    def _spin_prompt(self) -> None:
        """Update the prompt indicator with a spinner frame."""
        frame = SPINNER_FRAMES[int(time() * 8) % len(SPINNER_FRAMES)]
        self.query_one("#editor-btn", Button).label = Text(frame)

    def _unlock(self) -> None:
        """Common unlock logic."""
        self.injection_phase = ""
        self.locked = False
        self._lock_label = ""
        self._lock_stop_style = False
        self._lock_spin_prompt = False
        self._refresh_interaction_state()

    def unlock_and_clear(self) -> None:
        """Unlock and clear the text — injection was consumed."""
        self._unlock()
        ta = self.query_one("#chat-input", _ChatTextArea)
        ta.leave_draft()
        self.focus_input()
        self._refresh_interaction_state()

    def unlock_and_keep(self) -> None:
        """Unlock but keep the text — injection was abandoned."""
        self._unlock()
        self.focus_input()
        self._refresh_interaction_state()

    def focus_input(self, *, cursor_at_end: bool = False) -> None:
        """Focus the visible composer without activating a hidden Chat draft."""
        if self.display:
            text_area = self.query_one("#chat-input", _ChatTextArea)
            if cursor_at_end:
                with text_area.programmatic_cursor():
                    text_area.move_cursor(text_area.document.end)
            text_area.focus()

    def focus_input_if_unfocused(self) -> None:
        """Restore the keyboard after a dialog without overriding a newer focus choice."""
        screen = self.screen
        if self.display and screen.is_active and screen.focused is None:
            # Set focus in this callback: a queued focus could overwrite a later request.
            screen.set_focus(self.query_one("#chat-input", _ChatTextArea))

    def draft_identity(self) -> RetainedDraft:
        """Identify the current revision in its session and working folder."""
        return RetainedDraft(self.draft_revision, self._draft_place_now())

    def snapshot_draft(self) -> InputDraftSnapshot:
        """Capture the current chat draft and cursor without mutating them."""
        text_area = self.query_one("#chat-input", _ChatTextArea)
        return InputDraftSnapshot(text_area.chat_draft(), text_area.cursor_location, self._draft_revision)

    @property
    def draft_revision(self) -> int:
        """Return the monotonic generation of the underlying chat draft."""
        return self._draft_revision

    def draft(self) -> ChatDraft:
        """The draft now, as one value: text, unfilled fields, owner and label references."""
        return self.query_one("#chat-input", _ChatTextArea).chat_draft()

    @property
    def draft_owner(self) -> ShortcutIntent | None:
        """The prompt shortcut the draft belongs to, if any."""
        return self.query_one("#chat-input", _ChatTextArea).draft_owner

    def set_draft_owner(self, owner: ShortcutIntent | None) -> None:
        """Change what the draft belongs to, keeping its text and fields."""
        self.query_one("#chat-input", _ChatTextArea).set_draft_owner(owner)

    def restore_draft(self, draft: str | ChatDraft) -> bool:
        """Hand *draft* back to an empty composer, whole (fields, owner, references); return whether it was written.

        A plain string is sent text and comes back as plain text: labels live
        only in the draft that has not left the composer.

        Every caller reaches this from a path that already consumed the draft —
        a submit, a retry, a rollback, a rejection — and the hand-back travels
        as a message, so the user may have started typing before it lands.
        ``replace_draft`` would destroy that draft and move the cursor, which
        also breaks an in-progress IME composition, so a draft that is already
        there wins and the caller is told nothing was restored. Whitespace is
        such a draft: an indent, a newline or a single space is something the
        user typed, and no consume path can leave one behind — a whitespace-only
        composer never submits.
        """
        whole = draft if isinstance(draft, ChatDraft) else ChatDraft(draft)
        if self.locked or not whole.text:
            return False
        text_area = self.query_one("#chat-input", _ChatTextArea)
        if text_area.text:
            return False
        # A draft is what the last draft to leave comes back as; plain text is sent text.
        if text_area.take_back(whole, replaces=isinstance(draft, ChatDraft)):
            # The draft that just left: undoing its leaving brings it back.
            self._draft_revision += 1
            text_area._reset_history_browsing()
            self._refresh_interaction_state()
            return True
        self.set_draft(whole)
        return True

    def replace_draft(self, text: str) -> None:
        """Replace the draft with plain *text* (no fields, no owner, no references), cursor at its end."""
        self.set_draft(ChatDraft(text))

    def set_draft(
        self, draft: ChatDraft, *, select_field: bool = False, cursor_location: tuple[int, int] | None = None
    ) -> None:
        """Replace the whole draft with *draft* as a normal reset, and refresh controls.

        The cursor ends at its end, or at *cursor_location* (where the editor left it).
        """
        self._draft_revision += 1
        text_area = self.query_one("#chat-input", _ChatTextArea)
        text_area._reset_history_browsing()
        text_area.write_draft(draft, select_field=select_field)
        if cursor_location is not None:
            with text_area.programmatic_cursor():
                text_area.move_cursor(cursor_location)
        self._refresh_interaction_state()

    def rewrite_draft(
        self, draft: ChatDraft, *, select_field: bool = False, cursor_location: tuple[int, int] | None = None
    ) -> None:
        """Replace the whole draft as a reversible user edit, and refresh controls.

        Prompt history, Ctrl+R selection and shortcut expansion share this
        entry so their actual edit steps stay undoable; the revision advances,
        history browsing exits, and the cursor ends at the end (or
        *cursor_location*, where the editor left it).
        """
        self._draft_revision += 1
        text_area = self.query_one("#chat-input", _ChatTextArea)
        text_area._reset_history_browsing()
        text_area.rewrite_draft(draft, select_field=select_field)
        if cursor_location is not None:
            with text_area.programmatic_cursor():
                text_area.move_cursor(cursor_location)
        self._refresh_interaction_state()

    def replace_editor_draft(self, draft: ChatDraft, *, cursor_location: tuple[int, int]) -> None:
        """Commit an editor draft as one undo step."""
        self._draft_revision += 1
        text_area = self.query_one("#chat-input", _ChatTextArea)
        text_area._reset_history_browsing()
        text_area.replace_draft(draft)
        with text_area.programmatic_cursor():
            text_area.move_cursor(cursor_location)
        self._refresh_interaction_state()

    def edit_paste(self, entry: DraftReference, content: str, *, start: int) -> None:
        """Save an edited paste as one undo step (``DraftTextArea.edit_paste``)."""
        text_area = self.query_one("#chat-input", _ChatTextArea)
        before = text_area.chat_draft()
        text_area.edit_paste(entry, content, start=start)
        if text_area.chat_draft() != before:
            self._draft_revision += 1
            text_area._reset_history_browsing()
            self._refresh_interaction_state()

    def move_draft_cursor(self, location: tuple[int, int]) -> None:
        """Move the composer cursor without changing its draft or undo history."""
        text_area = self.query_one("#chat-input", _ChatTextArea)
        with text_area.programmatic_cursor():
            text_area.move_cursor(location)

    def can_commit_editor_draft(self) -> bool:
        """Return whether an open editor may currently replace this draft."""
        return not self.locked and not self.shell_mode

    def insert_image_paste_payload(self, text: str) -> bool:
        """Insert a pasted/dropped image path payload into the chat input.

        Returns ``True`` only when *text* was recognized as supported image
        path input and inserted. Normal prose/code pastes are left for the
        original event target to handle.
        """
        # MainScreen also guards shell mode; keep this local guard for direct InputBar callers.
        if self.shell_mode:
            return False
        ta = self.query_one("#chat-input", _ChatTextArea)
        if ta.read_only:
            return False
        before = ta.references
        try:
            prepared = ta._prepare_image_path_paste_text(text)
        except OSError, RuntimeError, ValueError:
            return False
        if not prepared:
            return False
        # This fallback handles path-only image payloads; normal large text pastes stay on the original target.
        result = ta._replace_via_keyboard(prepared, *ta.selection)
        if not result:
            ta._restore_references(before)
            return False
        with ta.programmatic_cursor():
            ta.move_cursor(result.end_location)
        self.focus_input()
        self._refresh_interaction_state()
        return True

    def insert_clipboard_image_paste(self) -> bool:
        """Insert the current platform clipboard bitmap into the chat input."""
        # MainScreen also guards shell mode; keep this local guard for direct InputBar callers.
        if self.shell_mode:
            return False
        ta = self.query_one("#chat-input", _ChatTextArea)
        if ta.read_only:
            return False
        if not ta._insert_clipboard_image_paste():
            return False
        self.focus_input()
        self._refresh_interaction_state()
        return True

    def replace_trigger_text(self, trigger: str, replacement: str) -> None:
        """Replace the token an open suggestion list completes (``/query``, ``@query``) with *replacement*.

        The token is the span the list filtered on, from its trigger to the
        end of the text (:func:`completion_token_start`), wherever the cursor
        is. Text before it, and the prompt fields there, stay.
        """
        ta = self.query_one("#chat-input", _ChatTextArea)
        document = ta.document
        start = completion_token_start(ta.text, trigger)
        if start is None:
            return
        # One edit, so the prompt fields shift with it (``_ChatTextArea.edit``).
        result = ta.replace(replacement, document.get_location_from_index(start), document.end)
        with ta.programmatic_cursor():
            ta.move_cursor(result.end_location)

    def after_draft_keys(self, callback: Callable[[], None]) -> None:
        """Order an action with keys already posted to the editor."""
        self.query_one("#chat-input", _ChatTextArea).call_later(callback)

    @property
    def pending_slash_query(self) -> bool:
        """An arrow can open a new query, but never reopen a dismissed or recalled draft."""
        area = self.query_one("#chat-input", _ChatTextArea)
        if area._history_browsing or self._draft_revision == self._dismissed_revision:
            return False
        slash = parse_slash_draft(area.text.lstrip())
        return slash is not None and slash.bare

    @property
    def draft_has_focus(self) -> bool:
        """Whether the chat input itself has focus, not one of the bar's buttons."""
        return self.query_one("#chat-input", _ChatTextArea).has_focus

    @property
    def value(self) -> str:
        return self.query_one("#chat-input", _ChatTextArea).text

    @value.setter
    def value(self, text: str) -> None:
        self.replace_draft(text)

    def add_to_history(self, text: str, *, session_id: str | None = None) -> None:
        """Add *text* to input history."""
        self.query_one("#chat-input", _ChatTextArea).add_to_history(text, session_id=session_id)

    def prompt_history_enabled(self) -> bool:
        """Return whether the Save prompt history setting is on."""
        return prompt_history_enabled()

    async def load_prompt_history(self, *, max_entries: int) -> list[str]:
        """Load global prompt history for the suggestion popup."""
        return await self.query_one("#chat-input", _ChatTextArea).load_prompt_history(max_entries=max_entries)

    async def action_submit(self) -> None:
        """Programmatic submit (for testing)."""
        self.submit_input()
