# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A single disposable side answer beneath the main chat, beside the full-height sidebar."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import TYPE_CHECKING, ClassVar

from rich.text import Text
from textual import events, on
from textual.actions import SkipAction
from textual.containers import Horizontal, Vertical, VerticalScroll
from textual.css.scalar import Scalar
from textual.message import Message
from textual.scrollbar import ScrollDown, ScrollTo, ScrollUp
from textual.widget import Widget
from textual.widgets import Button, Static

from chrys.app.tui.i18n import render_str, render_text, widget_localizer
from chrys.app.tui.support.gc_freeze import (
    GcFreezeBlockReason,
    GcReclaimReason,
    GcReclaimRequested,
    raise_gc_freeze_hook_errors,
)
from chrys.app.tui.util.liveness import composed_live
from chrys.app.tui.util.removal import finish_shielded, remove_all_shielded
from chrys.app.tui.util.source_text import sanitize_source_text
from chrys.app.tui.widgets.chat.messages import AgentMessage, UserMessage
from chrys.app.tui.widgets.chat.scroll_controller import ManualScrollGcGuard
from chrys.app.tui.widgets.chrome.draft_text_area import DRAFT_COMPONENT_CLASSES, DraftTextArea, draft_text_area_css
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft
from chrys.app.tui.widgets.loading import RunningTitle
from chrys.app.tui.widgets.markdown import VirtualizedMarkdown
from chrys.app.tui.widgets.text_area import MESSAGE_EDITOR_PASTE_MAX_TOKENS, NEWLINE_SHORTCUT_KEYS, EnhancedTextArea
from chrys.foundation.i18n import DisplayBlock, msg
from chrys.foundation.text.draft_references import EMPTY_REFERENCES, DraftReferences

if TYPE_CHECKING:
    from collections.abc import Sequence

    from textual.app import ComposeResult
    from textual.geometry import Size

    from chrys.app.tui.i18n import LocaleController
    from chrys.foundation.models.side_questions import SideQuestionEntry
    from chrys.foundation.text.draft_references import DraftReference

_CLOSE = msg("tui.btw.close", fallback="Close (Esc)")
_PREVIOUS = msg("tui.btw.previous", fallback="Previous side question")
_NEXT = msg("tui.btw.next", fallback="Next side question")
_EMPTY = msg("tui.btw.empty", fallback="No side questions yet. Use /btw <question> to ask one.")
_READING = msg("tui.btw.reading", fallback="Loading side questions...")
_READ_FAILED = msg("tui.btw.read_failed", fallback="Side question history could not be read. Your saved file was kept.")
_UNAVAILABLE = msg(
    "tui.btw.unavailable",
    fallback="Side questions are unavailable while the session is changing. Try again when it is ready.",
)
_BLOCKED = msg("tui.btw.blocked", fallback="The side question was blocked by a hook.\n{reason}", multiline=True)
_SAVE_FAILED = msg(
    "tui.btw.save_failed",
    fallback="This side answer could not be saved. It stays available until you leave this session.",
)
_PREVIOUS_SAVE_FAILED = msg(
    "tui.btw.previous_save_failed",
    fallback="A side answer from an earlier session could not be saved. If you can reopen it, copy the answer before quitting.",
)
_TITLE = msg("tui.btw.title", fallback="Side Questions")
_THINKING = msg("tui.btw.thinking", fallback="Thinking...")
_FAILED = msg("tui.btw.failed", fallback="The side question could not finish. Ask again to retry.")
_QUESTION = msg("tui.btw.question", fallback="Question")
_ANSWER = msg("tui.btw.answer", fallback="Answer")
_FOLLOW_UP_PLACEHOLDER = msg("tui.btw.follow_up_placeholder", fallback="Ask a follow-up...")
_SEND_FOLLOW_UP = msg("tui.btw.send_follow_up", fallback="Ask")
_STOP = msg("tui.btw.stop", fallback="Stop")
_QUEUED = msg("tui.btw.queued", fallback="Queued · Esc to cancel")
_FOLLOW_UP_PENDING = msg(
    "tui.btw.follow_up_pending",
    fallback="A follow-up is already queued. Wait for it to run, or press Esc to cancel it.",
)
_INTERRUPTED = msg("tui.btw.interrupted", fallback="This side question was interrupted and is not saved.")
_log = logging.getLogger(__name__)


class ChatColumn(Vertical):
    """The chat and its side question share a column; the sidebar remains its sibling."""

    DEFAULT_CSS = """
    ChatColumn { width: 1fr; height: 1fr; min-width: 35; }
    """


class BtwButton(Button):
    """Card actions keep the composer's focus when clicked."""

    FOCUS_ON_CLICK = False


class BtwPage(VerticalScroll, can_focus_children=False):
    """The question and its answer, scrolled together; clicks leave typing directed at the composer.

    Tab stops at the page, to scroll it, and moves on to the card's controls: its text is not a stop of its own.
    """

    FOCUS_ON_CLICK = False

    def __init__(self) -> None:
        super().__init__()
        self.content_generation = 0
        self._reveal_target: Widget | None = None
        self._reveal_row: Widget | None = None
        self._pull_target: Widget | None = None
        self._reveal_scroll_y = 0.0
        self._scroll_gc_guard = ManualScrollGcGuard(self)
        self._discard_scroll_to_generation: int | None = None

    def on_mount(self) -> None:
        self.watch(self.vertical_scrollbar, "grabbed", self._on_scrollbar_grabbed_changed, init=False)

    def on_unmount(self) -> None:
        self._cancel_auto_positioning()
        self._scroll_gc_guard.stop()

    def _card_displayed(self) -> bool:
        """Whether this page and every ancestor widget up to the screen are displayed."""
        return composed_live(self) and all(
            node.display for node in self.ancestors_with_self if isinstance(node, Widget)
        )

    def _cancel_auto_positioning(self) -> None:
        """Drop pending reveal/bottom-pull callbacks once the user scrolls manually."""
        self._reveal_target = self._reveal_row = None
        self._pull_target = None

    def _release_scrollbar_grab(self) -> None:
        """End any active thumb capture immediately when the card closes or switches records."""
        scrollbar = self._vertical_scrollbar
        if scrollbar is not None and scrollbar.grabbed is not None:
            if scrollbar.is_attached:
                scrollbar.release_mouse()
            scrollbar.grabbed = None

    def _arm_stale_scroll_to_fence(self) -> None:
        """Discard scrollbar messages already queued for the retired page without blocking newer drags."""
        generation = self.content_generation
        if self.call_later(self._clear_stale_scroll_to_fence, generation):
            self._discard_scroll_to_generation = generation

    def _clear_stale_scroll_to_fence(self, generation: int) -> None:
        if self._discard_scroll_to_generation == generation:
            self._discard_scroll_to_generation = None

    def stop_manual_scroll(self) -> None:
        """Release GC pause, thumb capture, and pending auto-positioning when the card closes."""
        self._cancel_auto_positioning()
        self._scroll_gc_guard.stop()
        self._release_scrollbar_grab()
        self._arm_stale_scroll_to_fence()

    def _on_scrollbar_grabbed_changed(self, grabbed: object) -> None:
        if grabbed is not None:
            if not self._card_displayed():
                self._release_scrollbar_grab()
                return
            self._discard_scroll_to_generation = None
            self._cancel_auto_positioning()
            self._scroll_gc_guard.set_scrollbar_grabbed(True)
            return
        self._scroll_gc_guard.set_scrollbar_grabbed(False)

    def replace_content(self) -> None:
        """Retire selections, pending scroll targets, and gesture GC holds belonging to the previous record."""
        self.content_generation += 1
        self._cancel_auto_positioning()
        self._scroll_gc_guard.stop()
        self._release_scrollbar_grab()
        self._arm_stale_scroll_to_fence()
        self.clear_selection_in([self])

    def clear_selection_in(self, roots: list[Widget]) -> None:
        """Clear the screen's selection if it reaches into any of *roots*: their text is about to go."""
        if any(root in widget.ancestors_with_self for widget in self.screen.selections for root in roots):
            self.screen.clear_selection()

    def start_at_top(self) -> None:
        """Reset positioning only when the replacement is ready to mount."""
        self._reveal_scroll_y = 0
        self.scroll_to(y=0, animate=False, immediate=True)

    def reveal(self, target: Widget, row: Widget | None = None) -> None:
        """Bring the output that just arrived into view, and keep it there as the question reflows.

        What must show is the first row of *row* (*target* itself by default): an answer's text, not just its
        header. As the chat pulls to an answer or error that lands after its reader scrolled up, it brings this
        one in once; scrolling away afterwards ends the following.
        """
        # Sync the expected baseline to the current scroll position so a viewport growth clamp
        # (e.g. hiding #btw-queued or clearing a multi-line composer) does not trip watch_scroll_y
        # into mistaking the clamp for a user scroll and aborting this reveal.
        self._pull_target = None
        self._reveal_scroll_y = self.scroll_y
        self._reveal_target = target
        self._reveal_row = row or target
        self.call_later(self._reveal_output)

    def clear_pending_pull(self) -> None:
        """Retire the prior round's bottom alignment when a new round begins."""
        self._pull_target = None

    def on_resize(self) -> None:
        self.call_later(self._reveal_output)
        if self._pull_target is not None:
            self.call_later(self._pull_to_bottom)

    def watch_virtual_size(self, _old: Size, _new: Size) -> None:
        self.call_later(self._reveal_output)
        if self._pull_target is not None:
            # The pending bottom pull rides the same reflow: the target has laid out once
            # its rows are in the content, and that is the moment its distance is final.
            self.call_later(self._pull_to_bottom)

    def _reveal_output(self) -> None:
        target, row = self._reveal_target, self._reveal_row
        if not composed_live(self) or target is None or row is None or not composed_live(row) or not target.display:
            return
        top = target.virtual_region
        if not top.width or not row.region.width or top.bottom > self.virtual_size.height:
            # Just shown, or its rows are not yet reflected in the page's own virtual_size:
            # wait for layout/virtual_size so we do not clamp against a stale max_scroll_y.
            if self.region.width:
                self.call_after_refresh(self._reveal_output)
            return
        first = top.y + row.region.y - target.region.y
        height = self.scrollable_content_region.height
        if not self.scroll_y <= first < self.scroll_y + height:
            # Its first row in view, under the output's header when both fit.
            self._reveal_scroll_y = min(max(top.y, first - height + 1), self.max_scroll_y)
            self.scroll_to(y=self._reveal_scroll_y, animate=False, immediate=True)

    def pull_to_bottom(self, target: Widget) -> None:
        """Land the page on *target*'s end: terminal content shows its last row at the window's bottom.

        Keep the end aligned through layout changes until the reader scrolls away or a newer
        positioning request takes over. The card's initial responsive sizing may change its
        viewport after the first landing; that adjustment must not consume the request early.
        """
        self._reveal_target = self._reveal_row = None
        self._reveal_scroll_y = self.scroll_y
        self._pull_target = target
        self.call_later(self._pull_to_bottom)

    def _pull_to_bottom(self) -> None:
        target = self._pull_target
        if target is None:
            # The reader or a newer positioning request retired this landing
            # between arming it and this callback. Nothing to bring in.
            return
        if not composed_live(self) or not composed_live(target) or not target.display:
            self._pull_target = None
            return
        if not target.virtual_region.height or target.virtual_region.bottom > self.virtual_size.height:
            # The target's rows are not in the page's own measure yet — its box lands before the
            # page's virtual size does, and the distance is final only once it has. The content's
            # growth re-invokes this (watch_virtual_size); the refresh below is the second chance.
            if self.region.width:
                self.call_after_refresh(self._pull_to_bottom)
            return
        # The target's last row fills the window's bottom, never overshooting into the blank rows a
        # trailing margin leaves below it: a cramped card keeps the newest text in view.
        height = self.scrollable_content_region.height
        bottom = min(max(target.virtual_region.bottom - height, 0), self.max_scroll_y)
        self._reveal_scroll_y = bottom
        self.scroll_to(y=bottom, animate=False, immediate=True)

    def user_scroll_page(self, direction: int) -> None:
        """Scroll one viewport page in *direction* (-1 up, +1 down), dropping pending auto-positioning."""
        self._cancel_auto_positioning()
        if self._card_displayed() and self.allow_vertical_scroll:
            self._scroll_gc_guard.pause()
        base = self.scroll_target_y if self.app.animator.is_being_animated(self, "scroll_y") else self.scroll_y
        distance = direction * self.scrollable_content_region.height
        self.scroll_to(y=base + distance, animate=False, immediate=True)

    def jump_to_bottom(self) -> None:
        """Jump straight to the bottom of the card's transcript, dropping pending auto-positioning."""
        self._cancel_auto_positioning()
        if self._card_displayed() and self.allow_vertical_scroll:
            self._scroll_gc_guard.pause()
        self.scroll_to(y=self.max_scroll_y, animate=False, immediate=True)

    def action_scroll_up(self) -> None:
        """Scroll one line up immediately when the page has focus, dropping pending auto-positioning."""
        if not self.allow_vertical_scroll:
            raise SkipAction()
        self._cancel_auto_positioning()
        if self._card_displayed():
            self._scroll_gc_guard.pause()
        self.scroll_up(animate=False, immediate=True)

    def action_scroll_down(self) -> None:
        """Scroll one line down immediately when the page has focus, dropping pending auto-positioning."""
        if not self.allow_vertical_scroll:
            raise SkipAction()
        self._cancel_auto_positioning()
        if self._card_displayed():
            self._scroll_gc_guard.pause()
        self.scroll_down(animate=False, immediate=True)

    def action_scroll_home(self) -> None:
        """Jump to the top immediately when the page has focus, dropping pending auto-positioning."""
        if not self.allow_vertical_scroll:
            raise SkipAction()
        self._cancel_auto_positioning()
        if self._card_displayed():
            self._scroll_gc_guard.pause()
        self.scroll_to(y=0, animate=False, immediate=True)

    def action_scroll_end(self) -> None:
        """Jump to the bottom immediately when the page has focus, dropping pending auto-positioning."""
        if not self.allow_vertical_scroll:
            raise SkipAction()
        self._cancel_auto_positioning()
        if self._card_displayed():
            self._scroll_gc_guard.pause()
        self.scroll_to(y=self.max_scroll_y, animate=False, immediate=True)

    def action_page_up(self) -> None:
        """Page up immediately when the page has focus, dropping pending auto-positioning."""
        if not self.allow_vertical_scroll:
            raise SkipAction()
        self.user_scroll_page(-1)

    def action_page_down(self) -> None:
        """Page down immediately when the page has focus, dropping pending auto-positioning."""
        if not self.allow_vertical_scroll:
            raise SkipAction()
        self.user_scroll_page(1)

    def _on_mouse_scroll_up(self, event: events.MouseScrollUp) -> None:
        """Pause GC and drop pending auto-positioning before Textual applies vertical wheel scroll."""
        if not (event.ctrl or event.shift) and self._card_displayed() and self.allow_vertical_scroll:
            self._cancel_auto_positioning()
            self._scroll_gc_guard.pause()

    def _on_mouse_scroll_down(self, event: events.MouseScrollDown) -> None:
        """Pause GC and drop pending auto-positioning before Textual applies vertical wheel scroll."""
        if not (event.ctrl or event.shift) and self._card_displayed() and self.allow_vertical_scroll:
            self._cancel_auto_positioning()
            self._scroll_gc_guard.pause()

    def _on_scroll_to(self, message: ScrollTo) -> None:
        """Apply vertical scrollbar drags immediately without animation and pause GC for the gesture."""
        # Do not call super(): Textual dispatches Widget._on_scroll_to later in the MRO walk
        # unless the handled message is prevented and stopped here.
        if message.y is None:
            return
        if not self._card_displayed() or self._discard_scroll_to_generation is not None:
            message.prevent_default()
            message.stop()
            return
        if not self.allow_vertical_scroll:
            return
        self._cancel_auto_positioning()
        self._scroll_gc_guard.pause()
        self.scroll_to(x=message.x, y=message.y, animate=False, immediate=True)
        message.prevent_default()
        message.stop()

    def _on_scroll_up(self, event: ScrollUp) -> None:
        """Page up immediately on scrollbar track clicks instead of scheduling animated base scroll."""
        if not self._card_displayed() or self._discard_scroll_to_generation is not None:
            event.prevent_default()
            event.stop()
            return
        if self.allow_vertical_scroll:
            self.user_scroll_page(-1)
            event.prevent_default()
            event.stop()

    def _on_scroll_down(self, event: ScrollDown) -> None:
        """Page down immediately on scrollbar track clicks instead of scheduling animated base scroll."""
        if not self._card_displayed() or self._discard_scroll_to_generation is not None:
            event.prevent_default()
            event.stop()
            return
        if self.allow_vertical_scroll:
            self.user_scroll_page(1)
            event.prevent_default()
            event.stop()

    def watch_scroll_y(self, old_value: float, new_value: float) -> None:
        super().watch_scroll_y(old_value, new_value)
        if new_value != min(self._reveal_scroll_y, self.max_scroll_y):
            self._reveal_target = self._reveal_row = None
            self._pull_target = None
        self.post_message(BtwPanel.Scrolled(self))


class BtwQuestion(UserMessage):
    """The question, shown as the main chat shows what the user sent, under a plain label."""

    def __init__(self, text: str, *, request_id: str = "") -> None:
        super().__init__(text)
        self.request_id = request_id

    def _copy_label(self) -> str:
        return render_str(widget_localizer(self), _QUESTION.bind())

    def _header_text(self) -> Text:
        return Text.assemble((self._copy_label(), "bold cyan"))


class BtwAnswer(AgentMessage):
    """The answer, shown as the main chat shows a reply; the card's one answer never folds away."""

    def _copy_label(self) -> str:
        return render_str(widget_localizer(self), _ANSWER.bind())

    def _header_text(self) -> Text:
        # Styled as the chat's reply header styles its label, only without the fold arrow.
        return Text.assemble((self._copy_label(), "bold green"))

    def __init__(self) -> None:
        super().__init__()
        self._written = ""
        """The answer as the model wrote it: the page shows it made safe for the terminal."""

    def validate_collapsed(self, collapsed: bool) -> bool:
        return False

    def format_agent_response_copy(self) -> str:
        # Copied as written, tabs and all, as the chat copies its replies.
        return self._written

    async def show_text(self, text: str) -> None:
        """Show *text*; a parse that fails raises here, where the card can say so, not in the app."""
        self._written = text
        self.stream_update(sanitize_source_text(text), is_final=True)
        if self._body_parse is not None:
            await self._body_parse


class BtwThinking(RunningTitle, Static):
    """The existing gated thinking animation, parked while the card is hidden."""

    SHIMMER_COMPONENT = "btw-thinking--lit"
    COMPONENT_CLASSES: ClassVar[set[str]] = {SHIMMER_COMPONENT}
    DEFAULT_CSS = """
    BtwThinking { height: 1; color: $text-muted; }
    BtwThinking > .btw-thinking--lit { color: $text; }
    """

    def render(self) -> Text:
        return self.running_title(render_text(widget_localizer(self), _THINKING.bind()))


class _BtwControls(Horizontal):
    """The pager and close button over the card's top row."""

    def on_resize(self) -> None:
        # The counter's width follows the record count; the card's text keeps clear of all of it.
        parent = self.parent
        if isinstance(parent, BtwPanel):
            parent.keep_text_clear_of_controls()


class BtwFollowUpInput(DraftTextArea, EnhancedTextArea):
    """The follow-up composer: Enter submits, explicit shortcuts newline — the main bar's contract.

    Bare Enter posts :class:`BtwInputRow.Submitted`; the newline shortcuts insert a line
    break themselves, the way every other composer in this app does. Live ``[Quote #n]``
    labels share :class:`DraftTextArea`'s atomic-unit, preview and expansion rules; long
    text pastes stay inline (capped by token count) and image pastes are disabled because
    side questions carry text only.
    """

    FOLD_PASTES: ClassVar[bool] = False
    COMPONENT_CLASSES: ClassVar[set[str]] = set(DRAFT_COMPONENT_CLASSES)
    DEFAULT_CSS = draft_text_area_css("BtwFollowUpInput")

    def __init__(self, *args, **kwargs) -> None:
        kwargs.setdefault("max_paste_tokens", MESSAGE_EDITOR_PASTE_MAX_TOKENS)
        super().__init__(*args, **kwargs)

    def _image_paste_text(self, text: str) -> None:
        return None

    def action_paste(self) -> None:
        """Paste clipboard text only; side questions do not accept image attachments."""
        if self.read_only:
            return
        EnhancedTextArea.action_paste(self)

    async def _on_key(self, event: events.Key) -> None:
        if event.key in NEWLINE_SHORTCUT_KEYS:
            event.stop()
            event.prevent_default()
            if not self.read_only:
                start, end = self.selection
                if self._replace_via_keyboard("\n", start, end):
                    self.scroll_cursor_visible()
            return
        if event.key == "enter":
            event.stop()
            event.prevent_default()
            if not self.read_only:
                parent_row = self.parent.parent if self.parent is not None else None
                if isinstance(parent_row, BtwInputRow):
                    draft = parent_row.begin_submit()
                else:
                    candidate = self.chat_draft()
                    draft = candidate if candidate.text.strip() else None
                if draft is not None:
                    self.post_message(BtwInputRow.Submitted(self, draft))
            return
        await super()._on_key(event)


class BtwInputRow(Vertical):
    """One follow-up composer under the card's thread: a bordered input box like the main
    input bar's, with its action button inside the same border and the queue note below."""

    class Submitted(Message):
        """Enter (or the idle button) submitted the composer's draft."""

        def __init__(self, input: BtwFollowUpInput, draft: ChatDraft | str) -> None:
            self.input = input
            self.draft = draft if isinstance(draft, ChatDraft) else ChatDraft(draft)
            self.text = self.draft.sent_text()
            super().__init__()

    def __init__(self) -> None:
        super().__init__(id="btw-input-row")
        self._sending = False
        self._queued = False
        self._submitting = False
        self._enabled = True

    def compose(self) -> ComposeResult:
        with Horizontal(id="btw-input-box"):
            yield BtwFollowUpInput(id="btw-follow-up-input")
            with Horizontal(id="btw-follow-up-group"):
                yield BtwButton("Ask", id="btw-follow-up-send")
        yield Static("", id="btw-queued", markup=False)

    def on_mount(self) -> None:
        self.query_one(BtwFollowUpInput).placeholder = render_str(widget_localizer(self), _FOLLOW_UP_PLACEHOLDER.bind())
        self.query_one("#btw-queued").display = False
        self._refresh_button()
        self._resize_button()

    def _refresh_button(self) -> None:
        """Swap the state label; the shared width makes this a paint-only change."""
        localizer = widget_localizer(self)
        button = self.query_one("#btw-follow-up-send", BtwButton)
        button.label = render_str(localizer, (_STOP if self._sending else _SEND_FOLLOW_UP).bind())
        button.set_class(self._sending, "-stop")
        # Keep the button enabled while it acts as Stop for a running side question.
        button.disabled = not self._enabled and not self._sending

    def _resize_button(self) -> None:
        """One width per locale, at the wider of the two state labels plus the main bar's
        four-cell slack: a label swap does not re-measure an auto width, and a tight
        width clips the paint. A state swap never re-lays anything out."""
        localizer = widget_localizer(self)
        cells = max(Text(render_str(localizer, reference.bind())).cell_len for reference in (_SEND_FOLLOW_UP, _STOP))
        button = self.query_one("#btw-follow-up-send", BtwButton)
        if button.styles.set_rule("width", Scalar.from_number(cells + 4)):
            button.refresh(layout=True)

    @property
    def draft(self) -> str:
        return self.query_one(BtwFollowUpInput).text

    def chat_draft(self) -> ChatDraft:
        return self.query_one(BtwFollowUpInput).chat_draft()

    def load_draft(self, draft: ChatDraft | str, *, preserve_history: bool = False) -> None:
        """Set the composer's whole draft; switching threads resets undo, same-thread queue swaps keep it."""
        self._submitting = False
        input = self.query_one(BtwFollowUpInput)
        target = draft if isinstance(draft, ChatDraft) else ChatDraft(draft)
        if input.chat_draft().same_identity(target):
            if not preserve_history:
                input.history.clear()
            return
        if target.text or target.references:
            input.write_draft(target)
            input.history.clear()
        else:
            input.load_text("")
            input.history.clear()

    def reset_draft(self) -> None:
        """Drop draft text, references and undo history across a session boundary."""
        self._submitting = False
        input = self.query_one(BtwFollowUpInput)
        input.load_text("")
        input.history.clear()

    def clear_draft(self) -> bool:
        """Erase a non-empty draft as one undoable step; False when there was nothing to erase."""
        self._submitting = False
        input = self.query_one(BtwFollowUpInput)
        if not input.text.strip():
            return False
        input.leave_draft()
        return True

    def leave_draft(self) -> None:
        """Empty the composer as one undo step after a follow-up starts running."""
        self._submitting = False
        self.query_one(BtwFollowUpInput).leave_draft()

    def insert_quote(self, content: str) -> str | None:
        """Insert a live ``[Quote #n]`` label into the composer, or None while unavailable."""
        input = self.query_one(BtwFollowUpInput)
        if input.disabled or input.read_only:
            return None
        return input.insert_reference("quote", content)

    def begin_submit(self) -> ChatDraft | None:
        """Claim one in-flight follow-up submission so batched Enter/clicks cannot duplicate it."""
        if self._queued or self._submitting:
            return None
        input = self.query_one(BtwFollowUpInput)
        if input.read_only:
            return None
        draft = input.chat_draft()
        if not draft.text.strip():
            return None
        self._submitting = True
        return draft

    def set_submitting(self, submitting: bool) -> None:
        self._submitting = submitting

    def set_sending(self, sending: bool) -> None:
        """The action button follows the card's run state: Stop while a round runs."""
        if self._sending == sending:
            return
        self._sending = sending
        self._refresh_button()

    @property
    def queued(self) -> bool:
        return self._queued

    def set_queued(self, queued: bool) -> None:
        if self._queued == queued:
            return
        self._queued = queued
        self.set_class(queued, "-queued")
        input = self.query_one(BtwFollowUpInput)
        input.read_only = queued
        input.set_class(queued, "-locked")
        note = self.query_one("#btw-queued", Static)
        note.update(render_text(widget_localizer(self), _QUEUED.bind()) if queued else "")
        note.display = queued

    def set_enabled(self, enabled: bool) -> None:
        self._enabled = enabled
        self.query_one(BtwFollowUpInput).disabled = not enabled
        self._refresh_button()

    def refresh_localization(self) -> None:
        self.query_one(BtwFollowUpInput).placeholder = render_str(widget_localizer(self), _FOLLOW_UP_PLACEHOLDER.bind())
        self._refresh_button()
        self._resize_button()
        if self._queued:
            # Repaint the queued note in the new locale; the idempotent setter would skip it.
            self.query_one("#btw-queued", Static).update(render_text(widget_localizer(self), _QUEUED.bind()))


def _prune_unused_references(draft: ChatDraft) -> ChatDraft:
    """Drop deleted quote payloads before parking a draft in the per-thread cache.

    Non-empty tables keep their matching rule: an unbound table resolves by
    label spelling, while a bound table resolves only its explicit positions
    (an empty binding means no live labels). Once every entry is pruned the
    cache uses the canonical empty table, including a zero-entry explicit
    empty binding, so text that only looks like a label stays literal.
    """
    references = draft.references
    if not references:
        if references.bound == () and references != EMPTY_REFERENCES:
            return ChatDraft(draft.text, draft.fields, draft.owner, EMPTY_REFERENCES)
        return draft
    if references.bound is None:
        live = tuple(entry for entry in references.entries if entry.label in draft.text)
        if len(live) == len(references.entries):
            return draft
        if not live:
            return ChatDraft(draft.text, draft.fields, draft.owner, EMPTY_REFERENCES)
        live_ids = {id(entry) for entry in live}
        following = tuple(pair for pair in references.following if id(pair[0]) in live_ids)
        return ChatDraft(
            draft.text,
            draft.fields,
            draft.owner,
            DraftReferences(live, following),
        )
    span_refs = {id(span.reference) for span in references.bound}
    live = tuple(entry for entry in references.entries if id(entry) in span_refs)
    if len(live) == len(references.entries):
        return draft
    if not live:
        return ChatDraft(draft.text, draft.fields, draft.owner, EMPTY_REFERENCES)
    live_ids = {id(entry) for entry in live}
    spans = tuple(span for span in references.bound if id(span.reference) in live_ids)
    following = tuple(pair for pair in references.following if id(pair[0]) in live_ids)
    return ChatDraft(
        draft.text,
        draft.fields,
        draft.owner,
        DraftReferences(live, following, bound=spans),
    )


async def _await_update(task: asyncio.Task[None]) -> None:
    """Wait for a card update to its end, which the card's own cancelling reaches too: as it closes or leaves,
    from wherever the update was, even before it started. Only the caller being cancelled reaches the caller."""
    try:
        await finish_shielded(task)
    except asyncio.CancelledError:
        caller = asyncio.current_task()
        if caller is not None and caller.cancelling():
            raise


_ROOMY_HEIGHT = 4
"""Rows a card needs for its border, the controls' row under its title and one row of content."""

_COMPACT_INPUT_HEIGHT = 12
"""Below this height, cap the composer to leave room for the thread and queued note."""

_TIGHT_INPUT_HEIGHT = 8
"""Below this height even a 2-line composer box crowds the page; cap the composer to 1 text row."""


class BtwPanel(Vertical):
    """A side-question thread on a bounded card, with history controls, a follow-up composer and an always-visible close."""

    DEFAULT_CSS = """
    BtwPanel {
        height: 1fr;
        border: round $tui-border-accent $border-opacity;
        border-title-align: left;
        border-title-color: $accent;
        layers: page controls;
    }
    /* On the row under the card's title, which the page leaves blank, as between the question and the answer.
       In a card of a single row the page takes that row too, and its text keeps clear of them. */
    BtwPanel #btw-history-controls { layer: controls; dock: right; width: auto; height: 1; margin: 0 1 0 0; }
    BtwPanel Button.btw-action {
        width: 3; min-width: 3; height: 1; padding: 0;
        border: none; background: transparent; color: $text-muted; text-style: none;
    }
    BtwPanel Button.btw-action:hover, BtwPanel Button.btw-action:focus {
        background: $foreground 8%; color: $accent; text-style: bold; text-opacity: 100%;
    }
    BtwPanel Button.btw-action:disabled { background: transparent; color: $foreground 25%; }
    BtwPanel #btw-close { background: $primary 20%; color: $text; text-style: bold; }
    BtwPanel #btw-close:hover, BtwPanel #btw-close:focus { background: $primary 35%; }
    BtwPanel #btw-position { width: auto; min-width: 3; height: 1; padding: 0; color: $text-muted; text-align: center; }
    BtwPanel BtwPage {
        width: 1fr; height: 1fr; min-height: 1; margin: 1 0 0 0; padding: 0 0 0 1; overflow-x: hidden; scrollbar-size: 1 1;
    }
    BtwPanel.-cramped BtwPage { margin: 0; }
    /* The question opens the page, plain on the card, under the controls' row. */
    BtwPanel BtwQuestion, BtwPanel BtwQuestion:ansi { margin: 0 0 1 0; background: transparent; }
    BtwPanel BtwThinking { margin: 1 0 0 1; }
    BtwPanel #btw-error { height: auto; margin: 1 0 0 0; padding: 0 1; }
    /* The follow-up composer under the thread: one bordered input box like the main bar's,
       its action button inside the same border, the queue note below it. The box frames in
       the card's accent family, at the inner-box opacity. */
    BtwPanel #btw-input-row { height: auto; margin: 0; }
    BtwPanel #btw-input-box {
        height: auto; max-height: 6;
        border: round $tui-border-accent $inner-border-opacity;
    }
    BtwPanel #btw-input-box > BtwFollowUpInput,
    BtwPanel #btw-input-box > BtwFollowUpInput:focus {
        width: 1fr; min-width: 4;
        height: auto; max-height: 4;
        border: none;
        background: $foreground 4%;
        padding: 0 0 0 1;
        scrollbar-background: $foreground 12%;
        scrollbar-background-hover: $foreground 16%;
        scrollbar-background-active: $foreground 20%;
    }
    BtwPanel #btw-input-box > BtwFollowUpInput.-locked,
    BtwPanel #btw-input-box > BtwFollowUpInput.-locked:focus {
        color: $text-muted;
    }
    BtwPanel #btw-input-box > #btw-follow-up-group {
        width: auto; height: 1;
        padding: 0 1;
    }
    BtwPanel #btw-input-box > #btw-follow-up-group > #btw-follow-up-send {
        width: auto; min-width: 0; height: 1;
        border: none; padding: 0 1;
        background: $accent; color: $button-color-foreground;
    }
    BtwPanel #btw-input-box > #btw-follow-up-group > #btw-follow-up-send:hover,
    BtwPanel #btw-input-box > #btw-follow-up-group > #btw-follow-up-send:focus {
        background: $foreground; color: $background;
    }
    BtwPanel #btw-input-box > #btw-follow-up-group > #btw-follow-up-send.-stop { background: $error; }
    BtwPanel #btw-input-box > #btw-follow-up-group > #btw-follow-up-send:disabled {
        background: $foreground 25%; color: $text-muted;
    }
    BtwPanel #btw-queued { height: 1; margin: 0; padding: 0 1; color: $text-muted; }
    /* On short cards (e.g. an 80x24 terminal where the card is 8-9 rows tall), cap the
       input box so multi-line drafts scroll internally instead of clipping the box's
       bottom border or the queued notice off the card. */
    BtwPanel.-compact-input #btw-input-box { max-height: 4; }
    BtwPanel.-compact-input #btw-input-box > BtwFollowUpInput,
    BtwPanel.-compact-input #btw-input-box > BtwFollowUpInput:focus { max-height: 2; }
    BtwPanel.-compact-input #btw-input-row.-queued #btw-input-box,
    BtwPanel.-tight-input #btw-input-box { max-height: 3; }
    BtwPanel.-compact-input #btw-input-row.-queued #btw-input-box > BtwFollowUpInput,
    BtwPanel.-compact-input #btw-input-row.-queued #btw-input-box > BtwFollowUpInput:focus,
    BtwPanel.-tight-input #btw-input-box > BtwFollowUpInput,
    BtwPanel.-tight-input #btw-input-box > BtwFollowUpInput:focus { max-height: 1; }
    """

    class Closed(Message):
        """The user closes this one question, even while its request is running."""

    class Navigate(Message):
        def __init__(self, delta: int) -> None:
            super().__init__()
            self.delta = delta

    class FollowUpSubmitted(Message):
        """The composer submitted a follow-up on the thread the card shows."""

        def __init__(self, thread_id: str, text: str, draft: ChatDraft | None = None) -> None:
            self.thread_id = thread_id
            self.draft = draft if draft is not None else ChatDraft(text)
            self.text = text
            super().__init__()

    class ReferenceOpened(Message):
        """The user clicked a live quote label in the card's composer."""

        def __init__(self, reference: DraftReference) -> None:
            self.reference = reference
            super().__init__()

    class InterruptRequested(Message):
        """The user asked to stop the round the card shows (the Stop button)."""

    class Scrolled(Message):
        """The page scrolled: a quote offer for its text no longer sits beside it."""

        def __init__(self, page: BtwPage) -> None:
            super().__init__()
            self.page = page

    def __init__(self, *, locale_controller: LocaleController | None = None) -> None:
        super().__init__()
        self._locale_controller = locale_controller
        self.request_id = ""
        self.thread_id = ""
        self.running = False
        self.display = False
        self._notice = _FAILED.bind()
        self._content_tasks: set[asyncio.Task[None]] = set()
        self._content_lock = asyncio.Lock()
        self._answer_updates = 0
        self._drafts: dict[str, ChatDraft] = {}
        """Per-thread follow-up drafts (P1): they survive the card closing, not the session."""
        self._round_appends = False
        """Whether the running round appends after this thread's turns (a follow-up) or replaces."""
        self._unanswered_request_id = ""
        """Trailing round that ended without an answer (interrupted/failed/unavailable); cleared on next submit."""
        self._discarded_question_ids: set[str] = set()
        """Superseded unanswered round ids whose questions are removed (or skipped) on the next submit."""
        self._answered_request_id = ""
        """Current round whose completed answer entered finish(); protects it from late interrupt marking."""
        self._history_index: int | None = None
        self._history_total = 0

    def compose(self) -> ComposeResult:
        with _BtwControls(id="btw-history-controls"):
            yield BtwButton("‹", id="btw-previous", classes="btw-action", compact=True, disabled=True)  # noqa: RUF001 - navigation glyph
            yield Static("0/0", id="btw-position", markup=False)
            yield BtwButton("›", id="btw-next", classes="btw-action", compact=True, disabled=True)  # noqa: RUF001 - navigation glyph
            yield BtwButton("✕", id="btw-close", classes="btw-action", compact=True)
        with BtwPage():
            yield BtwThinking()
            yield Static(markup=False, id="btw-error")
        yield BtwInputRow()

    def gc_freeze_block_reason(self) -> GcFreezeBlockReason | None:
        return GcFreezeBlockReason.PARTICIPANT if self.running else None

    def prepare_for_gc_freeze(self) -> None:
        for markdown in self.query(VirtualizedMarkdown):
            markdown.prepare_for_gc_freeze()

    def after_gc_freeze(self) -> None:
        """Renew every body's render caches, then report every failure."""
        errors: list[Exception] = []
        for markdown in self.query(VirtualizedMarkdown):
            try:
                markdown.after_gc_freeze()
            except Exception as error:
                errors.append(error)
        raise_gc_freeze_hook_errors("Side question cache renewal failed", errors)

    def abort_gc_freeze(self) -> None:
        """Best-effort restore every body's detached render caches."""
        for markdown in self.query(VirtualizedMarkdown):
            try:
                markdown.abort_gc_freeze()
            except Exception:
                _log.exception("Failed to restore a detached side question cache")

    def on_mount(self) -> None:
        self.query_one(BtwThinking).display = False
        self.query_one("#btw-error").display = False
        if self._locale_controller is not None:
            self._locale_controller.register_surface(self)
        self.refresh_localization()

    def on_resize(self) -> None:
        # Measured with the border and the controls' row, so giving the row up cannot undo itself.
        height = self.region.height
        self.set_class(height < _ROOMY_HEIGHT, "-cramped")
        self.set_class(height < _COMPACT_INPUT_HEIGHT, "-compact-input")
        self.set_class(height < _TIGHT_INPUT_HEIGHT, "-tight-input")
        self.keep_text_clear_of_controls()

    def keep_text_clear_of_controls(self) -> None:
        """In a card of one row every line passes under the controls: there the text leaves their width free.

        A taller card gives them the row under its title, above the page, which no line passes.
        """
        controls = self.query_one("#btw-history-controls")
        page = self.query_one(BtwPage)
        # From where they start to the page's edge: their margin, and the scrollbar column it leaves, included.
        clear = max(0, page.region.right - controls.region.x) if self.has_class("-cramped") else 0
        top, right, bottom, left = page.styles.padding
        if right != clear:
            page.styles.padding = (top, clear, bottom, left)

    def on_unmount(self) -> None:
        if self._locale_controller is not None:
            self._locale_controller.unregister_surface(self)
        self._stop_content_updates()

    def _stop_content_updates(self) -> None:
        """Stop every update still running, an answer still parsing after a newer update replaced it included, so
        no caller waits on it. Removals they started are shielded and still finish."""
        for task in tuple(self._content_tasks):
            task.cancel()

    def refresh_localization(self) -> None:
        if not self.children:
            return
        localizer = widget_localizer(self)
        self.border_title = render_str(localizer, _TITLE.bind())
        self.query_one("#btw-close", Button).tooltip = render_text(localizer, _CLOSE.bind())
        self.query_one("#btw-previous", Button).tooltip = render_text(localizer, _PREVIOUS.bind())
        self.query_one("#btw-next", Button).tooltip = render_text(localizer, _NEXT.bind())
        self._refresh_notice()
        self.query_one(BtwThinking).refresh()
        self.query_one(BtwInputRow).refresh_localization()
        for message in (*self.query(BtwQuestion), *self.query(BtwAnswer)):
            message.refresh_labels()

    def _refresh_notice(self) -> None:
        self.query_one("#btw-error", Static).update(render_text(widget_localizer(self), self._notice))

    def _show(
        self, question: str | None, answer: str | None, request_id: str, *, append: bool = False
    ) -> asyncio.Task[None] | None:
        """Queue a replacement, or put the answer under the question already on this record.

        The card owns these tasks: cancelling an EventBus publisher cannot cancel DOM work.
        Only replacing a record invalidates earlier work, including a queued quote request.
        ``append`` adds a follow-up round's question after the thread's turns instead.
        None when the card is leaving the screen: there is nothing left to show.
        """
        if not composed_live(self):
            return None
        page = self.query_one(BtwPage)
        if question is not None and not append:
            page.replace_content()
        generation = page.content_generation
        if answer is not None:
            self._answer_updates += 1
        answer_update = self._answer_updates

        def current() -> bool:
            return composed_live(self) and composed_live(page) and page.content_generation == generation

        def decides() -> bool:
            # A repeated completion keeps the record: of its answers, the latest says how the card ends.
            return current() and self._answer_updates == answer_update

        async def present() -> None:
            reply: BtwAnswer | None = None
            mounted = False
            try:
                # One update changes the page's widgets at a time. An answer's parse runs after that, unwaited for:
                # a newer update can replace the answer meanwhile, and this one then lets it go.
                async with self._content_lock:
                    if not current():
                        return
                    if question is not None and request_id and request_id in self._discarded_question_ids:
                        self._discarded_question_ids.discard(request_id)
                        return
                    with self.app.batch_update():
                        # A record's own answer replaces any it showed, as a repeated completion does.
                        kinds = "BtwQuestion, BtwAnswer" if question is not None else "BtwAnswer"
                        old: list[Widget]
                        removed_discarded_ids: tuple[str, ...] = ()
                        if not append:
                            old = list(page.query_children(kinds))
                        elif question is not None and self._discarded_question_ids:
                            discarded = [
                                widget
                                for widget in page.query_children(BtwQuestion)
                                if widget.request_id and widget.request_id in self._discarded_question_ids
                            ]
                            old = list(discarded)
                            removed_discarded_ids = tuple(widget.request_id for widget in discarded)
                        else:
                            old = []
                        # A replaced answer takes a selection in it along, as a new record does with the page's.
                        page.clear_selection_in(old)
                        if old:
                            await self._remove_messages(old)
                            if removed_discarded_ids:
                                self._discarded_question_ids.difference_update(removed_discarded_ids)
                            if not current():
                                return
                            if question is not None and request_id and request_id in self._discarded_question_ids:
                                self._discarded_question_ids.discard(request_id)
                                if not any(page.query_children("BtwQuestion, BtwAnswer")):
                                    page.start_at_top()
                                return
                        if question is not None and (
                            not append or (old and not any(page.query_children("BtwQuestion, BtwAnswer")))
                        ):
                            page.start_at_top()
                        shown: list[Widget] = [BtwQuestion(question, request_id=request_id)] if question else []
                        # Parse only after mounting: failures belong to this card, not the App.
                        if answer is not None:
                            reply = BtwAnswer()
                            # Hidden until its text shows, as the card always showed an answer: whole or not at all.
                            reply.display = False
                            shown.append(reply)
                        if shown:
                            await page.mount(*shown, before=self.query_one(BtwThinking))
                            mounted = True
                            if not current():
                                return
                if reply is not None and answer is not None:
                    await reply.show_text(answer)
                    # Not once its removal begins: a newer update may be taking it off the page.
                    if not current() or not composed_live(reply):
                        return
                    if self.request_id == request_id and not decides():
                        # A newer completion for this same round already superseded this answer.
                        return
                    # Reveal this round's completed answer even if a follow-up already started
                    # on the same thread while markdown parsing was in flight.
                    reply.display = True
                    if self.request_id == request_id:
                        self.running = False
                        self._stop_thinking()
                        # An earlier completion of this record may have failed: this one stands.
                        self.query_one("#btw-error").display = False
                        page.pull_to_bottom(reply)
                elif (append and question is not None) or self.query_one(BtwThinking).display:
                    page.reveal(self.query_one(BtwThinking))
                elif self.query_one("#btw-error").display:
                    page.reveal(self.query_one("#btw-error"))
            except asyncio.CancelledError:
                # Cancelled only as the card closes or leaves: whoever waits on it just stops waiting.
                return
            except Exception:
                if not decides() or (mounted and reply is not None and not composed_live(reply)):
                    # Replaced while it parsed, its removal begun or done: what failed is no longer on the card.
                    return
                _log.warning("Could not render side question", exc_info=True)
                try:
                    if reply is not None:
                        await self._remove_messages([reply])
                        if not decides():
                            return
                except Exception:
                    _log.exception("Could not remove side question answer")
                finally:
                    # A newer answer to the record may have shown while this one was taken away.
                    if self.request_id == request_id and decides():
                        self.fail(request_id)

        task = asyncio.create_task(present())
        self._content_tasks.add(task)
        task.add_done_callback(self._content_tasks.discard)
        return task

    async def _remove_messages(self, messages: list[Widget]) -> None:
        await remove_all_shielded(messages)
        if composed_live(self) and messages:
            self.post_message(GcReclaimRequested(GcReclaimReason.STABLE_CONTENT_REMOVED, prompt=False))

    def draft(self) -> ChatDraft:
        """The composer's live draft: text and quote references."""
        return self.query_one(BtwInputRow).chat_draft()

    def insert_quote(self, content: str) -> str | None:
        """Insert a live ``[Quote #n]`` label into the card's composer and focus it."""
        if not composed_live(self) or not self.display or not self.children or not self.thread_id:
            return None
        label = self.query_one(BtwInputRow).insert_quote(content)
        if label is None:
            return None
        self.focus_composer()
        return label

    def _save_current_draft(self) -> None:
        """Persist or drop the shown thread's draft so cache and composer stay in sync."""
        if not self.thread_id or not composed_live(self) or not self.children:
            return
        row = self.query_one(BtwInputRow)
        if row.queued:
            return
        draft = row.chat_draft()
        if draft.text.strip():
            self._drafts[self.thread_id] = _prune_unused_references(draft)
        else:
            self._drafts.pop(self.thread_id, None)

    def _swap_thread(self, thread_id: str) -> None:
        """Keep each thread's draft its own (P1): the composer swaps with the thread shown."""
        row = self.query_one(BtwInputRow)
        if self.thread_id == thread_id:
            # Same thread: whatever the composer holds now is that thread's live draft.
            return
        self._save_current_draft()
        self.thread_id = thread_id
        row.load_draft(self._drafts.get(thread_id, ChatDraft("")))

    def clear_drafts(self) -> None:
        """The session ended: no draft follows it into the next one."""
        self._drafts.clear()
        self.query_one(BtwInputRow).reset_draft()

    def discard_thread_draft(self, thread_id: str) -> None:
        """Drop any cached draft for an unadmitted thread that can never be reopened."""
        if thread_id:
            self._drafts.pop(thread_id, None)

    def set_composer_sending(self, sending: bool) -> None:
        self.query_one(BtwInputRow).set_sending(sending)

    def set_composer_queued(self, queued: bool) -> None:
        if not composed_live(self) or not self.children:
            return
        self.query_one(BtwInputRow).set_queued(queued)
        self._sync_pager_buttons()

    def show_queued_text(self, draft: ChatDraft | str) -> None:
        """Keep the queued follow-up visible, muted and read-only; drop its unsaved draft cache."""
        if self.thread_id:
            self._drafts.pop(self.thread_id, None)
        if not composed_live(self) or not self.children:
            return
        row = self.query_one(BtwInputRow)
        row.load_draft(draft, preserve_history=True)
        row.set_queued(True)
        self._sync_pager_buttons()

    def finish_follow_up_submit(self) -> None:
        """Release the single-flight submit guard once admission or rejection has settled."""
        if composed_live(self) and self.children:
            self.query_one(BtwInputRow).set_submitting(False)

    def set_composer_enabled(self, enabled: bool) -> None:
        """Workflow mode and agent rebuilds refuse follow-ups; the composer says so visually."""
        if not composed_live(self) or not self.children:
            return
        self.query_one(BtwInputRow).set_enabled(enabled)

    def composer_has_draft(self) -> bool:
        row = self.query_one(BtwInputRow)
        return not row.queued and bool(row.draft.strip())

    def clear_composer_draft(self) -> bool:
        if self.thread_id:
            self._drafts.pop(self.thread_id, None)
        return self.query_one(BtwInputRow).clear_draft()

    def clear_composer_text(self) -> None:
        if self.thread_id:
            self._drafts.pop(self.thread_id, None)
        self.query_one(BtwInputRow).leave_draft()

    def return_pending_to_draft(self, draft: ChatDraft | str) -> None:
        """A cancelled pending round comes back to the composer it left."""
        row = self.query_one(BtwInputRow)
        target = draft if isinstance(draft, ChatDraft) else ChatDraft(draft)
        row.set_queued(False)
        row.load_draft(target, preserve_history=True)
        if self.thread_id:
            if target.text.strip():
                self._drafts[self.thread_id] = _prune_unused_references(target)
            else:
                self._drafts.pop(self.thread_id, None)
        self._sync_pager_buttons()

    def focus_composer(self) -> bool:
        """Hand the keyboard to the follow-up composer; False leaves focus wherever it is.

        Only a card showing a thread the composer can continue takes the keyboard: a hidden
        card or a disabled composer (workflow mode, an agent rebuild) cannot take it.
        """
        if not self.display or not self.children:
            return False
        input = self.query_one(BtwFollowUpInput)
        if not input.focusable:
            return False
        input.focus()
        return True

    def _reset_round_tracking(self) -> None:
        self._unanswered_request_id = ""
        self._discarded_question_ids.clear()
        self._answered_request_id = ""

    def begin(self, request_id: str, question: str, *, thread_id: str = "", append: bool = False) -> None:
        if append:
            if self._unanswered_request_id:
                self._discarded_question_ids.add(self._unanswered_request_id)
                self._unanswered_request_id = ""
            self._answered_request_id = ""
        else:
            self._reset_round_tracking()
        self.request_id = request_id
        self.running = True
        self._round_appends = append
        self._swap_thread(thread_id or request_id)
        if not append:
            self.set_history_position(None, 0)
        else:
            self._sync_pager_buttons()
        self.query_one(BtwPage).clear_pending_pull()
        self.query_one("#btw-error").display = False
        thinking = self.query_one(BtwThinking)
        thinking.display = True
        thinking.set_running(True)
        self._show(question, None, request_id, append=append)
        self.set_composer_sending(True)
        self.display = True

    async def finish(self, request_id: str, answer: str) -> None:
        if self.request_id != request_id:
            return
        self._answered_request_id = request_id
        if self._unanswered_request_id == request_id:
            self._unanswered_request_id = ""
        # The thinking row stays until the answer takes its place: with neither, the page would jump to its top.
        if (task := self._show(None, answer, request_id, append=self._round_appends)) is not None:
            await _await_update(task)
        if self.request_id != request_id:
            return
        self.set_composer_sending(False)
        self._sync_pager_buttons()

    def fail(self, request_id: str, *, blocked_reason: str | None = None) -> None:
        if self.request_id != request_id:
            return
        if self._answered_request_id == request_id:
            self._answered_request_id = ""
        self._unanswered_request_id = request_id
        self.running = False
        self._stop_thinking()
        self.set_composer_sending(False)
        self._sync_pager_buttons()
        self._notice = _FAILED.bind() if blocked_reason is None else _BLOCKED.bind(reason=DisplayBlock(blocked_reason))
        self._refresh_notice()
        self.query_one("#btw-error").display = True
        self.query_one(BtwPage).pull_to_bottom(self.query_one("#btw-error"))

    def interrupted(self, request_id: str) -> None:
        """The running round was stopped: the card stays open, its question kept."""
        if self.request_id != request_id:
            return
        if self._answered_request_id != request_id:
            self._unanswered_request_id = request_id
        self.running = False
        self._stop_thinking()
        self.set_composer_sending(False)
        self._sync_pager_buttons()
        self._notice = _INTERRUPTED.bind()
        self._refresh_notice()
        self.query_one("#btw-error").display = True
        self.query_one(BtwPage).pull_to_bottom(self.query_one("#btw-error"))

    def unavailable(self, request_id: str) -> None:
        """Admission refused the round (the engine busy, an unknown thread): it never ran."""
        if self.request_id != request_id:
            return
        if self._answered_request_id == request_id:
            self._answered_request_id = ""
        self._unanswered_request_id = request_id
        self.running = False
        self._stop_thinking()
        self.set_composer_sending(False)
        self._sync_pager_buttons()
        self._notice = _UNAVAILABLE.bind()
        self._refresh_notice()
        self.query_one("#btw-error").display = True
        self.query_one(BtwPage).pull_to_bottom(self.query_one("#btw-error"))

    def show_history_notice(self, request_id: str, *, loading: bool = False, reveal: bool = True) -> None:
        self._reset_round_tracking()
        self.request_id = request_id
        self.thread_id = ""
        self.running = False
        self._stop_thinking()
        self._show("", None, request_id)
        self._notice = (_READING if loading else _READ_FAILED).bind()
        self._refresh_notice()
        self.query_one("#btw-error").display = True
        self.set_history_position(None, 0)
        if reveal:
            self.display = True

    def notify_empty_history(self) -> None:
        self.close_question()
        localizer = widget_localizer(self)
        self.notify(
            render_str(localizer, _EMPTY.bind()),
            title=render_str(localizer, _TITLE.bind()),
            severity="warning",
            timeout=3,
            markup=False,
        )

    def notify_history_unavailable(self) -> None:
        self.close_question()
        self.notify(render_str(widget_localizer(self), _UNAVAILABLE.bind()))

    def notify_history_read_failed(self) -> None:
        self.notify(render_str(widget_localizer(self), _READ_FAILED.bind()), severity="warning")

    async def show_thread(self, request_id: str, entries: Sequence[SideQuestionEntry], thread_id: str) -> None:
        """Show one saved thread's turns in order; drafts swap with the thread."""
        self._reset_round_tracking()
        self.request_id = request_id
        self.running = False
        self._stop_thinking()
        self.set_composer_sending(False)
        self.set_composer_queued(False)
        self.finish_follow_up_submit()
        self.query_one("#btw-error").display = False
        self.display = True
        self._swap_thread(thread_id)
        turns = [(entry.question, entry.answer) for entry in entries]
        if (task := self._show_turns(turns, request_id)) is not None:
            await _await_update(task)

    async def show_record(self, request_id: str, entry: SideQuestionEntry) -> None:
        """Show one single-turn record; kept for callers that hold a single entry."""
        await self.show_thread(request_id, (entry,), entry.thread_id or entry.created_at)

    def _show_turns(self, turns: list[tuple[str, str]], request_id: str) -> asyncio.Task[None] | None:
        """Replace the page with a whole thread's turns; the newest answer is revealed last."""
        if not composed_live(self):
            return None
        page = self.query_one(BtwPage)
        page.replace_content()
        generation = page.content_generation
        self._answer_updates += 1
        answer_update = self._answer_updates

        def current() -> bool:
            return composed_live(self) and composed_live(page) and page.content_generation == generation

        def decides() -> bool:
            return current() and self._answer_updates == answer_update

        async def present() -> None:
            try:
                async with self._content_lock:
                    if not current():
                        return
                    with self.app.batch_update():
                        old = list(page.query_children("BtwQuestion, BtwAnswer"))
                        page.clear_selection_in(old)
                        if old:
                            await self._remove_messages(old)
                            if not current():
                                return
                        page.start_at_top()
                        shown: list[Widget] = []
                        for question, _answer in turns:
                            shown.append(BtwQuestion(question))
                            answer = BtwAnswer()
                            answer.display = False
                            shown.append(answer)
                        await page.mount(*shown, before=self.query_one(BtwThinking))
                        if not current():
                            return
                replies = [widget for widget in page.query(BtwAnswer) if composed_live(widget)]
                for _question, answer_text, reply in zip(
                    (turn[0] for turn in turns), (turn[1] for turn in turns), replies, strict=False
                ):
                    await reply.show_text(answer_text)
                    if not decides() or not composed_live(reply):
                        return
                    reply.display = True
                if replies and composed_live(replies[-1]):
                    page.pull_to_bottom(replies[-1])
            except asyncio.CancelledError:
                # Cancelled only as the card closes or leaves: whoever waits on it just stops waiting.
                return
            except Exception:
                if not decides():
                    return
                _log.warning("Could not render side question thread", exc_info=True)
                self.fail(request_id)

        task = asyncio.create_task(present())
        self._content_tasks.add(task)
        task.add_done_callback(self._content_tasks.discard)
        return task

    def _sync_pager_buttons(self) -> None:
        """Keep previous/next locked while a round runs or a follow-up waits in the queue."""
        if not composed_live(self) or not self.children:
            return
        locked = self.running or self.query_one(BtwInputRow).queued
        index = self._history_index
        total = self._history_total
        self.query_one("#btw-previous", Button).disabled = locked or index is None or index <= 0
        self.query_one("#btw-next", Button).disabled = locked or index is None or index >= total - 1

    def set_history_position(self, index: int | None, total: int, created_at: str = "") -> None:
        """Show which saved record the card shows; with none (a question still on its way, a notice), no pager."""
        self._history_index = index
        self._history_total = total
        for pager in self.query("#btw-previous, #btw-position, #btw-next"):
            pager.display = index is not None
        counter = self.query_one("#btw-position", Static)
        counter.update(f"{index + 1 if index is not None else 0}/{total}")
        counter.tooltip = (
            datetime.fromisoformat(created_at).astimezone().strftime("%Y-%m-%d %H:%M:%S") if created_at else None
        )
        self._sync_pager_buttons()

    def warn_unsaved(self, *, previous: bool = False) -> None:
        message = _PREVIOUS_SAVE_FAILED if previous else _SAVE_FAILED
        self.notify(render_str(widget_localizer(self), message.bind()), severity="warning")

    def notify_follow_up_pending(self) -> None:
        self.notify(render_str(widget_localizer(self), _FOLLOW_UP_PENDING.bind()), severity="warning")

    def _stop_thinking(self) -> None:
        thinking = self.query_one(BtwThinking)
        thinking.set_running(False)
        thinking.display = False

    def close_question(self) -> None:
        self._save_current_draft()
        self._reset_round_tracking()
        self.request_id = ""
        self.thread_id = ""
        self.running = False
        if composed_live(self) and self.children:
            self._stop_thinking()
            self.set_composer_sending(False)
            self.set_composer_queued(False)
            self.finish_follow_up_submit()
            self.query_one("#btw-error").display = False
            self.display = False
            self.query_one(BtwPage).stop_manual_scroll()
            # Before the update that empties the page, which must run.
            self._stop_content_updates()
            self._show("", None, "")

    @on(Button.Pressed, "#btw-close")
    def _close_pressed(self, event: Button.Pressed) -> None:
        event.stop()
        self.post_message(self.Closed())

    @on(Button.Pressed, "#btw-previous")
    def _previous_pressed(self, event: Button.Pressed) -> None:
        event.stop()
        self.post_message(self.Navigate(-1))

    @on(Button.Pressed, "#btw-next")
    def _next_pressed(self, event: Button.Pressed) -> None:
        event.stop()
        self.post_message(self.Navigate(1))

    @on(DraftTextArea.ReferenceClicked)
    def _reference_clicked(self, event: DraftTextArea.ReferenceClicked) -> None:
        event.stop()
        self.post_message(BtwPanel.ReferenceOpened(event.reference))

    @on(BtwInputRow.Submitted)
    def _follow_up_submitted(self, event: BtwInputRow.Submitted) -> None:
        """Enter in the composer: a follow-up on the thread shown, queued if a round still runs."""
        event.stop()
        self.post_message(BtwPanel.FollowUpSubmitted(self.thread_id, event.text, event.draft))

    @on(Button.Pressed, "#btw-follow-up-send")
    def _follow_up_send_pressed(self, event: Button.Pressed) -> None:
        event.stop()
        if self.running:
            self.post_message(BtwPanel.InterruptRequested())
            return
        if (draft := self.query_one(BtwInputRow).begin_submit()) is not None:
            self.post_message(BtwPanel.FollowUpSubmitted(self.thread_id, draft.sent_text(), draft))
