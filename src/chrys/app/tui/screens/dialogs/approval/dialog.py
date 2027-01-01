# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ApprovalDialog — modal dialog for tool call approval."""

from __future__ import annotations

import contextlib
from collections.abc import Callable
from typing import TYPE_CHECKING, Any, ClassVar

from rich.markup import escape
from rich.text import Text
from textual import events, on
from textual.binding import Binding
from textual.containers import HorizontalGroup, VerticalGroup
from textual.content import Content
from textual.geometry import Size
from textual.screen import ModalScreen
from textual.widgets import Button, Collapsible, RadioButton, RadioSet, Static, TextArea

from chrys.app.tui.behaviors.insert_clipboard import INSERT_CLIPBOARD_BINDINGS, InsertClipboardScreenMixin
from chrys.app.tui.behaviors.right_click_copy import RightClickScreenCopyMixin
from chrys.app.tui.i18n import render_str, widget_localizer
from chrys.app.tui.screens.dialogs.approval.bodies.file_edit import ApprovalDiffPreview
from chrys.app.tui.screens.dialogs.approval.review_reason import review_reason
from chrys.app.tui.util.liveness import composed_live
from chrys.app.tui.util.source_text import mark_hidden_format
from chrys.app.tui.widgets import Checkbox, ChrysLoadingIndicator, EnhancedTextArea, StableAutoHeightScroll
from chrys.app.tui.widgets.chat.delegations import VIEW_SUB_AGENT_BINDING
from chrys.app.tui.widgets.text_area import NEWLINE_SHORTCUT_KEYS
from chrys.app.tui.widgets.value_box import VALUE_DISPLAY_MAX_CHARS, ValueText, shown_line, value_box
from chrys.foundation.i18n import MessageDef, msg
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_block, sanitize_legacy_scalar
from chrys.foundation.models.approval_reuse import ApprovalReuseOffer, ReuseChoice
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_READ, KIND_FILESYSTEM_WRITE, KIND_SHELL

if TYPE_CHECKING:
    from textual.app import ComposeResult

    from chrys.app.tui.screens.dialogs.approval.body import ApprovalBody
    from chrys.app.tui.widgets.chat.delegations import SubAgentLink
    from chrys.service.approval.judge import JudgeVerdict

# Keys shown as the detail line (extracted from args, not repeated in the body).
# Lookup is keyed by the chrys tool kind (``chrys.foundation.tool_kinds`` constants).
_DETAIL_KEYS: dict[str, tuple[str, ...]] = {
    KIND_SHELL: ("reason",),
    KIND_FILESYSTEM_READ: ("path",),
    KIND_FILESYSTEM_WRITE: ("path",),
}

# Rationale-style arg keys any tool may carry (remote agents included);
# tried after the kind-specific keys so e.g. shell still prefers "reason".
_DEFAULT_DETAIL_KEYS: tuple[str, ...] = ("reason", "description")

# Keys to hide from the args body (always uninteresting or redundant)
_HIDDEN_KEYS = {"reason", "max_tokens"}

# Further keys hidden only for this host's own tools of a kind (keyed by the chrys
# tool kind, never a bridged request's presentation_kind): the built-in shell's
# output budget only trims what the model reads back, while an MCP or remote tool
# may spend the same name on what it generates.
_KIND_HIDDEN_KEYS: dict[str, frozenset[str]] = {KIND_SHELL: frozenset({"max_output_tokens"})}

# Human header labels for bridged remote (ACP) requests, keyed by the
# event's presentation_kind (``display_tool_kind`` values plus the broker's
# "remote" fallback). Unknown values also land on "Remote tool".
_RUN_COMMAND = msg("tui.approval.presentation.run_command", fallback="Run command")
_READ_FILES = msg("tui.approval.presentation.read_files", fallback="Read files")
_EDIT_FILES = msg("tui.approval.presentation.edit_files", fallback="Edit files")
_SEARCH = msg("tui.approval.presentation.search", fallback="Search")
_READ_OUTSIDE = msg("tui.approval.presentation.read_outside", fallback="Read outside the workspace")
_WRITE_OUTSIDE = msg("tui.approval.presentation.write_outside", fallback="Write outside the workspace")
_REMOTE_TOOL = msg("tui.approval.presentation.remote_tool", fallback="Remote tool")
_APPROVAL_REQUIRED = msg("tui.approval.required_title", fallback="Approval Required")
_EVALUATING = msg("tui.approval.evaluating", fallback="Evaluating")
_REASON_PLACEHOLDER = msg(
    "tui.approval.reason_placeholder",
    fallback="Reason (optional, sent to agent on Decline)",
)
_APPROVE = msg("tui.approval.button.approve", fallback="Approve (Y)")
_DECLINE = msg("tui.approval.button.decline", fallback="Decline (N)")
_REASON_TITLE = msg("tui.approval.reason_title", fallback="Add a decline reason")
_REUSE_TITLE = msg("tui.approval.reuse.title", fallback="Remember Approval")
_REUSE_TURN = msg("tui.approval.reuse.turn", fallback="This turn")
_REUSE_TURN_HINT = msg("tui.approval.reuse.turn_hint", fallback="Until the agent finishes answering this message.")
_REUSE_ONCE_HINT = msg(
    "tui.approval.reuse.once_hint",
    fallback="Approve alone allows only this one request; tick the box to allow the whole folder for longer.",
)
_REUSE_SESSION = msg("tui.approval.reuse.session", fallback="This session")
_REUSE_WORKSPACE = msg("tui.approval.reuse.workspace", fallback="This workspace")
_REUSE_WORKDIR = msg("tui.approval.reuse.workdir", fallback="This working directory")
_REUSE_SESSION_HINT = msg("tui.approval.reuse.session_hint", fallback="Also applies when you restore this session.")
_REUSE_WORKSPACE_HINT = msg(
    "tui.approval.reuse.workspace_hint", fallback="Also applies in other sessions in this workspace."
)
_REUSE_WORKDIR_HINT = msg(
    "tui.approval.reuse.workdir_hint", fallback="Also applies in other sessions in this working directory."
)
_REUSE_FILES = msg(
    "tui.approval.reuse.files",
    fallback="Don't ask again to modify these files",
)
_REUSE_WRITE_FOLDER = msg(
    "tui.approval.reuse.write_folder",
    fallback="Don't ask again to write in this folder",
)
_REUSE_READ_FOLDER = msg(
    "tui.approval.reuse.read_folder",
    fallback="Don't ask again to read in this folder",
)
_REUSE_COMMAND = msg(
    "tui.approval.reuse.command",
    fallback="Don't ask again for this command",
)
_REUSE_ADVANCED = msg("tui.approval.reuse.advanced", fallback="Advanced options")
_REUSE_EXTRA_ARGS = msg("tui.approval.reuse.extra_args", fallback="Allow arguments added to the end of this command")
_REUSE_PREFIX_WARNING = msg(
    "tui.approval.reuse.prefix_warning",
    fallback="Dangerous extra flags (such as --force) will also run without asking.",
)
_FLAGGED = msg("tui.approval.flagged", fallback="Flagged by Auto-Review")


_SANDBOX_OFFERS = frozenset({"read_folder", "write_folder"})
_PRESENTATION_LABELS: dict[str, MessageDef] = {
    KIND_SHELL: _RUN_COMMAND,
    KIND_FILESYSTEM_READ: _READ_FILES,
    KIND_FILESYSTEM_WRITE: _EDIT_FILES,
    "search": _SEARCH,
    "sandbox.read": _READ_OUTSIDE,
    "sandbox.write": _WRITE_OUTSIDE,
    "remote": _REMOTE_TOOL,
}

# The bridged tool_name is ``acp:`` + the remote-chosen title (spoof-proof
# namespace, mandated by the subagent design §9.2) — display strips it.
_ACP_TITLE_PREFIX = "acp:"

_REMOTE_TITLE_MAX_CHARS = 160


def _detail_candidates(tool_kind: str, tool_name: str) -> tuple[str, ...]:
    """Ordered arg keys eligible for the detail line under the header."""
    keys = _DETAIL_KEYS.get(tool_kind, ())
    if not keys and tool_name in ("write_file", "edit_file"):
        keys = ("path",)
    return keys + tuple(k for k in _DEFAULT_DETAIL_KEYS if k not in keys)


def _build_detail(tool_kind: str, tool_name: str, args: dict[str, Any]) -> str:
    """Extract a single human-readable detail line from args."""
    for k in _detail_candidates(tool_kind, tool_name):
        val = args.get(k, "")
        if val:
            return str(val)
    return ""


def _build_args_lines(
    args: dict[str, Any],
    detail_key: str,
    hidden_keys: frozenset[str] | None = None,
    *,
    tool_kind: str = "",
) -> list[tuple[str, str]]:
    """Build displayable (label, value) pairs, skipping the detail key and hidden keys."""
    extra_hidden = (hidden_keys or frozenset()) | _KIND_HIDDEN_KEYS.get(tool_kind, frozenset())
    skip = _HIDDEN_KEYS | extra_hidden | ({detail_key} if detail_key else set())
    lines: list[tuple[str, str]] = []
    for k, v in args.items():
        if k in skip:
            continue
        lines.append((k, str(v)))
    return lines


class _ApprovalReasonTextArea(EnhancedTextArea):
    """Decline reason input: Enter and explicit newline shortcuts add a line."""

    async def _on_key(self, event: events.Key) -> None:
        if event.key == "enter" or event.key in NEWLINE_SHORTCUT_KEYS:
            event.stop()
            event.prevent_default()
            start, end = self.selection
            if self._replace_via_keyboard("\n", start, end):
                self.scroll_cursor_visible()
            return
        await super()._on_key(event)


class _ApprovalButton(Button, inherit_bindings=False):
    """Approval dialog button without Enter-to-press behavior."""

    BINDINGS: ClassVar[list] = []


class _ReuseScope(RadioSet):
    """Keep every scope visible even when the translated labels no longer fit."""

    def on_resize(self, event: events.Resize) -> None:
        self.fit_options()

    def fit_options(self) -> None:
        buttons = self.query(RadioButton)
        required = sum(button.render().cell_length + button.styles.margin.right for button in buttons)
        self.set_class(required > self.size.width, "-stacked")
        if self.has_focus:
            self.call_after_refresh(self.scroll_visible, animate=False, immediate=True, top=True)

    def on_radio_set_changed(self, event: RadioSet.Changed) -> None:
        event.pressed.scroll_visible(animate=False, top=True)


class _ApprovalRadioButton(RadioButton):
    """Distinguish the selected scope by its mark as well as its color."""

    def get_content_height(self, container: Size, viewport: Size, width: int) -> int:
        # Textual's ToggleButton assumes a single row, including in a vertical set.
        return self.render().get_height(self.styles.get_rules(), max(1, width))

    def render(self) -> Content:
        return Content.assemble(
            ("(*)" if self.value else "( )", self.get_visual_style("toggle--button")),
            self.label.pad(1, 1).stylize_before(self.get_visual_style("toggle--label")),
        )


class ApprovalDialog(
    RightClickScreenCopyMixin,
    InsertClipboardScreenMixin,
    ModalScreen[tuple[bool, str, dict[str, Any] | None] | None],
):
    """Modal dialog for tool call approval.

    User must explicitly approve or decline — Esc is disabled.
    Dismisses with ``(approved, reason, modified_args)`` tuple.

    When ``judging=True`` (AUTO mode), the dialog shows a loading indicator
    at the bottom while the LLM judge evaluates.  Call ``receive_verdict()``
    to deliver the result: approved verdicts auto-dismiss; flagged verdicts
    display the reason and let the user decide.  The user can always click
    Approve/Decline at any time, even while the judge is still running.

    A flagged ``verdict`` given at construction (or delivered before mount)
    opens the dialog flagged with the reason input focused: it may pop up
    while the user is typing, and a stray ``y`` must not approve it.
    """

    BINDINGS: ClassVar[list] = [
        Binding("escape", "noop", show=False, priority=True),
        Binding("left", "switch_focus", show=False),
        Binding("right", "switch_focus", show=False),
        VIEW_SUB_AGENT_BINDING,
        Binding("y,Y", "approve", show=False),
        Binding("n,N", "decline", show=False),
        *INSERT_CLIPBOARD_BINDINGS,
    ]

    CSS_PATH = "approval.tcss"

    def __init__(
        self,
        caller_name: str,
        tool_name: str,
        tool_kind: str = "",
        args: dict[str, Any] | None = None,
        judging: bool = False,
        approval_body: ApprovalBody | None = None,
        presentation_kind: str = "",
        reuse_offer: ApprovalReuseOffer | None = None,
        verdict: JudgeVerdict | None = None,
    ) -> None:
        self.sub_agent_link: SubAgentLink | None = None
        self._ready_callbacks: list[Callable[[], None]] = []
        if reuse_offer and reuse_offer.kind in _SANDBOX_OFFERS and not reuse_offer.targets:
            reuse_offer = None
        self._reuse_offer = reuse_offer
        self.remember_choice: ReuseChoice = ""
        self._tool_name = tool_name
        self._tool_kind = tool_kind
        self._presentation_kind = presentation_kind
        self._args = args or {}
        self._caller_name = caller_name
        self._judging = judging
        self._approval_body = approval_body
        self._preview_blocks_approval = bool(
            approval_body and any(isinstance(widget, ApprovalDiffPreview) for widget in approval_body.widgets)
        )
        body_detail = approval_body.detail if approval_body is not None else None
        # Bridged (ACP) requests publish tool_kind="" and carry the chrys
        # kind in presentation_kind — fall back so e.g. a remote
        # filesystem.read still gets its path as the detail line.
        detail_kind = tool_kind or presentation_kind
        self._detail = body_detail if body_detail is not None else _build_detail(detail_kind, tool_name, self._args)
        # Find which key was used for the detail line so we can skip it in body
        self._detail_key = ""
        if isinstance(self._detail, str) and self._detail:
            for k in _detail_candidates(detail_kind, tool_name):
                if str(self._args.get(k, "")) == self._detail:
                    self._detail_key = k
                    break
        hidden_keys = approval_body.hidden_arg_keys if approval_body is not None else frozenset()
        self._arg_lines = _build_args_lines(self._args, self._detail_key, hidden_keys, tool_kind=tool_kind)
        self._dismissed = False
        self._dismiss_completed = False
        self._dismiss_result: tuple[bool, str, dict[str, Any] | None] | None = None
        self._user_decision_submitted = False
        self._dismiss_on_resume = False
        # A flag that lands while its widgets cannot show it waits here: before ``on_mount``, or once removal began.
        self._flagged: JudgeVerdict | None = None
        self._verdict_widgets_ready = False
        super().__init__()
        if verdict is not None:
            self.receive_verdict(verdict)

    def action_view_sub_agent(self) -> None:
        if self.sub_agent_link is not None:
            self.sub_agent_link.activate()

    def compose(self) -> ComposeResult:
        localizer = widget_localizer(self)
        with VerticalGroup(id="approval-container") as container:
            container.set_class(self._approval_body is not None, "-with-preview")
            container.border_title = Text(render_str(localizer, _APPROVAL_REQUIRED.bind()))
            if self.sub_agent_link is not None:
                container.border_subtitle = self.sub_agent_link.subtitle(self._caller_name)
            elif self._caller_name:
                container.border_subtitle = Text(self._caller_name)
            # Scrollable body — grows to fill, scrolls when tall.
            with StableAutoHeightScroll(id="approval-inner", can_focus=False):
                if self._presentation_kind:
                    label_definition = _PRESENTATION_LABELS.get(self._presentation_kind, _REMOTE_TOOL)
                    label = render_str(localizer, label_definition.bind())
                    yield Static(
                        f"[reverse] {escape(label)} [/reverse]",
                        id="approval-tool",
                        markup=True,
                    )
                    if remote_title := self._novel_remote_title():
                        yield Static(Text(shown_line(remote_title)), id="approval-remote-title")
                else:
                    yield Static(
                        f"[reverse] {escape(self._tool_name)} [/reverse]",
                        id="approval-tool",
                        markup=True,
                    )
                # Characters the dialog can still lay out whole.
                room = VALUE_DISPLAY_MAX_CHARS
                if self._detail:
                    detail = self._detail if isinstance(self._detail, str) else render_str(localizer, self._detail)
                    if len(detail) <= room:
                        room -= len(detail)
                        yield ValueText(detail, id="approval-detail")
                    else:
                        detail_box = value_box(detail, self._detail_key, whole=False, classes="approval-arg-box")
                        detail_box.add_class("approval-detail-box")
                        yield detail_box
                if self._approval_body is not None:
                    yield from self._approval_body.widgets
                if self._arg_lines:
                    with VerticalGroup(id="approval-args"):
                        for label, value in self._arg_lines:
                            whole = len(value) <= room
                            if whole:
                                room -= len(value)
                            yield value_box(value, label, whole=whole, classes="approval-arg-box")
                if self._reuse_offer is not None:
                    yield from self._compose_reuse_controls()
                with Collapsible(
                    title=render_str(localizer, _REASON_TITLE.bind()),
                    collapsed=self._flagged is None,
                    id="approval-reason-section",
                ):
                    reason_input = _ApprovalReasonTextArea(
                        id="approval-reason",
                        compact=True,
                        soft_wrap=True,
                        show_line_numbers=False,
                    )
                    reason_input.placeholder = render_str(localizer, _REASON_PLACEHOLDER.bind())
                    yield reason_input
            # Docked footer — separator + judge + buttons always pinned to bottom.
            with VerticalGroup(id="approval-footer"):
                separator = Static("\u2500" * 200, id="approval-separator", markup=False)
                yield separator
                separator.display = self._judging
                with VerticalGroup(id="approval-judge") as judge_area:
                    judge_area.border_title = Text(render_str(localizer, _EVALUATING.bind()))
                    yield ChrysLoadingIndicator(id="approval-judge-loading")
                    yield Static(id="approval-concern")
                judge_area.display = self._judging
                with HorizontalGroup(id="approval-buttons"):
                    yield _ApprovalButton(
                        Text(render_str(localizer, _APPROVE.bind())),
                        id="approval-yes",
                        disabled=self._preview_blocks_approval,
                        variant="success",
                        flat=True,
                    )
                    yield _ApprovalButton(
                        Text(render_str(localizer, _DECLINE.bind())),
                        id="approval-no",
                        variant="error",
                        flat=True,
                    )

    def _compose_reuse_controls(self) -> ComposeResult:
        offer = self._reuse_offer
        if offer is None:
            return
        localizer = widget_localizer(self)
        with VerticalGroup(id="approval-reuse") as reuse_group:
            reuse_group.border_title = Text(render_str(localizer, _REUSE_TITLE.bind()))
            description = {
                "files": _REUSE_FILES,
                "read_folder": _REUSE_READ_FOLDER,
                "write_folder": _REUSE_WRITE_FOLDER,
            }.get(offer.kind, _REUSE_COMMAND)
            yield Checkbox(
                Text(render_str(localizer, description.bind())),
                id="reuse-remember",
                compact=True,
                tooltip=Text(mark_hidden_format(sanitize_legacy_block("\n".join(offer.targets)))),
            )
            if offer.kind in _SANDBOX_OFFERS:
                yield Static(Text(render_str(localizer, _REUSE_ONCE_HINT.bind()), style="dim"), id="reuse-once-hint")
            with VerticalGroup(id="reuse-options") as options:
                options.display = False
                if offer.kind in _SANDBOX_OFFERS:
                    folder = mark_hidden_format(sanitize_legacy_scalar(offer.targets[0]))
                    yield Static(Text(folder, style="bold"), id="reuse-folder")
                with _ReuseScope(id="reuse-scope", compact=True):
                    if offer.kind in _SANDBOX_OFFERS:
                        yield _ApprovalRadioButton(
                            Text(render_str(localizer, _REUSE_TURN.bind())),
                            value=True,
                            id="reuse-turn",
                            tooltip=render_str(localizer, _REUSE_TURN_HINT.bind()),
                        )
                    yield _ApprovalRadioButton(
                        Text(render_str(localizer, _REUSE_SESSION.bind())),
                        value=offer.kind not in _SANDBOX_OFFERS,
                        id="reuse-session",
                        tooltip=render_str(localizer, _REUSE_SESSION_HINT.bind()),
                    )
                    # A write grant never outlives its session.
                    if offer.kind != "write_folder":
                        workspace_offer = offer.workspace and offer.kind not in _SANDBOX_OFFERS
                        shared_label = _REUSE_WORKSPACE if workspace_offer else _REUSE_WORKDIR
                        shared_hint = _REUSE_WORKSPACE_HINT if workspace_offer else _REUSE_WORKDIR_HINT
                        yield _ApprovalRadioButton(
                            Text(render_str(localizer, shared_label.bind())),
                            id="reuse-workdir" if offer.kind in _SANDBOX_OFFERS else "reuse-workspace",
                            tooltip=render_str(localizer, shared_hint.bind()),
                        )
                if offer.prefix:
                    with Collapsible(title=render_str(localizer, _REUSE_ADVANCED.bind()), id="reuse-advanced"):
                        yield Checkbox(
                            Text(render_str(localizer, _REUSE_EXTRA_ARGS.bind())),
                            id="reuse-extra-args",
                            compact=True,
                        )
                        warning = Static(Text(render_str(localizer, _REUSE_PREFIX_WARNING.bind())), id="reuse-warning")
                        warning.display = False
                        yield warning

    @on(Checkbox.Changed, "#reuse-remember")
    def _on_reuse_remember_changed(self, event: Checkbox.Changed) -> None:
        self.query_one("#reuse-options").display = event.value
        if event.value:
            # Showing a child of a scrolled container need not emit Resize.
            scope = self.query_one("#reuse-scope", _ReuseScope)
            scope.add_class("-stacked")
            self.call_after_refresh(scope.fit_options)
        if self._reuse_offer is not None and self._reuse_offer.kind in _SANDBOX_OFFERS:
            self.query_one("#reuse-once-hint").display = not event.value
        if not event.value and self._reuse_offer is not None and self._reuse_offer.prefix:
            # Opting out must not leave a broader hidden permission selected.
            self.query_one("#reuse-extra-args", Checkbox).value = False
            self.query_one("#reuse-advanced", Collapsible).collapsed = True

    @on(Checkbox.Changed, "#reuse-extra-args")
    def _on_reuse_extra_args_changed(self, event: Checkbox.Changed) -> None:
        self.query_one("#reuse-warning").display = event.value

    def _selected_reuse_choice(self) -> ReuseChoice:
        offer = self._reuse_offer
        if offer is None or not self.query_one("#reuse-remember", Checkbox).value:
            return ""
        if offer.kind in _SANDBOX_OFFERS and self.query_one("#reuse-turn", RadioButton).value:
            return "EXACT_TURN"
        session = self.query_one("#reuse-session", RadioButton).value
        prefix = offer.prefix and self.query_one("#reuse-extra-args", Checkbox).value
        if offer.kind in _SANDBOX_OFFERS:
            return "EXACT_SESSION" if session else "EXACT_WORKDIR"
        if prefix:
            return "PREFIX_SESSION" if session else "PREFIX_WORKSPACE"
        return "EXACT_SESSION" if session else "EXACT_WORKSPACE"

    def _novel_remote_title(self) -> str:
        """Remote-chosen title, only when it adds information beyond the body.

        For shell-style requests the remote title is the command itself and
        already fills an arg box — repeating it as a header is pure noise.
        Probe with a bounded prefix so the broker's over-2000-char digest
        suffix can never defeat the containment check.
        """
        title = self._tool_name.removeprefix(_ACP_TITLE_PREFIX).strip().strip("`").strip()
        if not title:
            return ""
        definition = _PRESENTATION_LABELS.get(self._presentation_kind, _REMOTE_TOOL)
        english_label = format_message(definition.bind())
        localized_label = render_str(widget_localizer(self), definition.bind())
        if title.casefold() in {english_label.casefold(), localized_label.casefold()}:
            # A title that merely echoes the header chip adds nothing.
            return ""
        probe = title[:120]
        haystacks = [str(value) for value in self._args.values()]
        if self._detail:
            detail = self._detail if isinstance(self._detail, str) else render_str(widget_localizer(self), self._detail)
            haystacks.append(detail)
        if any(probe in haystack for haystack in haystacks):
            return ""
        if len(title) > _REMOTE_TITLE_MAX_CHARS:
            return title[: _REMOTE_TITLE_MAX_CHARS - 1] + "…"
        return title

    def on_mount(self) -> None:
        if not composed_live(self):
            return
        self.call_after_refresh(self._notify_ready)
        self._verdict_widgets_ready = True
        if self._flagged is not None:
            self._show_flagged(self._flagged)
            self.query_one("#approval-reason", _ApprovalReasonTextArea).focus()
        else:
            self.query_one("#approval-yes", Button).focus()
        if self._dismissed:
            # The dialog counts as mounted only once its mount handlers have returned.
            self.call_later(self._dismiss_if_top)

    def when_ready(self, callback: Callable[[], None]) -> None:
        """Run after mount and asynchronous preview content have been painted."""
        if self._dismissed:
            return
        self._ready_callbacks.append(callback)
        if self.is_mounted:
            self.call_after_refresh(self._notify_ready)

    @on(ApprovalDiffPreview.Ready)
    def _on_preview_ready(self, event: ApprovalDiffPreview.Ready) -> None:
        event.stop()
        self.call_after_refresh(self._notify_ready)

    def _notify_ready(self) -> None:
        if not self.is_mounted or self._dismissed or self.app.screen is not self:
            return
        previews = self.query(ApprovalDiffPreview)
        if any(not preview.is_ready for preview in previews):
            return
        # Called after paint. Preparing an error message also signals Ready,
        # but it must never enable approval of an unseen change.
        if self._preview_blocks_approval and not any(preview.preparation_failed for preview in previews):
            self._preview_blocks_approval = False
            self._refresh_approve_disabled(self.query_one("#approval-reason", _ApprovalReasonTextArea).text)
            if self.focused is None:
                self.query_one("#approval-yes", Button).focus()
        callbacks, self._ready_callbacks = self._ready_callbacks, []
        for callback in callbacks:
            callback()

    @property
    def tool_name(self) -> str:
        """The tool name this dialog asks about, as it was given."""
        return self._tool_name

    @property
    def is_dismissed(self) -> bool:
        """True once the dialog has been dismissed (approve/decline/verdict)."""
        return self._dismissed

    @property
    def user_decision_submitted(self) -> bool:
        """True once the user has clicked Approve or Decline."""
        return self._user_decision_submitted

    def _safe_dismiss(
        self,
        result: tuple[bool, str, dict[str, Any] | None] | None,
        *,
        user_decision: bool = False,
    ) -> None:
        """Dismiss the dialog at most once, preventing double-dismiss races.

        Hides the container synchronously before calling ``dismiss()`` so the
        user gets instant visual feedback: Textual's ``dismiss`` schedules the
        result callback via ``call_next`` and the DOM removal as an
        ``AwaitComplete`` — until those run, the dialog stays visible and any
        further button clicks hit this same guard and silently no-op.  Hiding
        the container here guarantees the dialog disappears the moment the
        verdict lands, even when the judge auto-approves from an event-bus
        handler (where the Textual message pump might be busy).
        """
        if self._dismissed:
            return
        self._dismissed = True
        self._ready_callbacks.clear()
        self._dismiss_result = result
        self._user_decision_submitted = user_decision
        with contextlib.suppress(Exception):
            self.query_one("#approval-container").display = False
        self._dismiss_if_top()

    def _dismiss_if_top(self) -> None:
        if self._dismiss_completed:
            return
        if not self.is_mounted:
            # Removing a dialog that is still composing mounts its widgets without their children.
            return
        is_top = False
        with contextlib.suppress(Exception):
            is_top = self.app.screen is self
        if not is_top:
            self._dismiss_on_resume = True
            return
        self._dismiss_on_resume = False
        self._dismiss_completed = True
        self.dismiss(self._dismiss_result)

    def dismiss_due_to_cancellation(self) -> None:
        """Close an abandoned request without manufacturing a user decision."""
        self._safe_dismiss(None)

    def on_screen_resume(self, _event: events.ScreenResume) -> None:
        self.call_after_refresh(self._notify_ready)
        if self._dismiss_on_resume:
            self._dismiss_on_resume = False
            # Resume is queued; another modal may already cover us again.
            self._dismiss_if_top()

    def receive_verdict(self, verdict: JudgeVerdict) -> None:
        """Deliver the LLM judge result to the dialog.

        Called by the event handler once the judge finishes.  If the verdict
        approves the tool call, the dialog auto-dismisses.  Otherwise it
        shows the concern and lets the user decide; before mount it keeps
        the verdict and opens flagged, and once removal began it only keeps it.

        If the user already clicked Approve/Decline, this is a no-op.
        """
        if self._dismissed:
            return

        if verdict.approved:
            self._safe_dismiss((True, "", None))
            return

        self._flagged = verdict
        if self._verdict_widgets_ready and composed_live(self):
            self._show_flagged(verdict)

    def _show_flagged(self, verdict: JudgeVerdict) -> None:
        """Hide the spinner, show the concern and switch the border to error."""
        judge_area = self.query_one("#approval-judge", VerticalGroup)
        judge_area.display = True
        judge_area.border_title = Text(render_str(widget_localizer(self), _FLAGGED.bind()))
        judge_area.add_class("judge-flagged")
        self.query_one("#approval-judge-loading").display = False
        concern_widget = self.query_one("#approval-concern", Static)
        concern_widget.update(
            Text(mark_hidden_format(sanitize_legacy_block(review_reason(verdict, widget_localizer(self)))))
        )
        concern_widget.display = True
        self.query_one("#approval-reason-section", Collapsible).collapsed = False

    @on(TextArea.Changed, "#approval-reason")
    def _on_reason_changed(self, event: TextArea.Changed) -> None:
        self._refresh_approve_disabled(event.text_area.text)

    def _refresh_approve_disabled(self, raw_reason: str) -> None:
        approve = self.query_one("#approval-yes", Button)
        should_disable = self._preview_blocks_approval or bool(raw_reason)
        approve_had_focus = approve.has_focus
        approve.disabled = should_disable
        if should_disable and approve_had_focus:
            self.query_one("#approval-no", Button).focus()

    @on(Button.Pressed, "#approval-yes")
    def _on_approve(self, event: Button.Pressed) -> None:
        if event.button.disabled:
            return
        modified_args_fn = self._approval_body.modified_args if self._approval_body is not None else None
        modified_args = modified_args_fn() if modified_args_fn is not None else None
        reason = self.query_one("#approval-reason", _ApprovalReasonTextArea).text.strip()
        if not modified_args:
            self.remember_choice = self._selected_reuse_choice()
        self._safe_dismiss((True, reason, modified_args), user_decision=True)

    @on(Button.Pressed, "#approval-no")
    def _on_decline(self, event: Button.Pressed) -> None:
        reason = self.query_one("#approval-reason", _ApprovalReasonTextArea).text.strip()
        self._safe_dismiss((False, reason, None), user_decision=True)

    def action_switch_focus(self) -> None:
        yes = self.query_one("#approval-yes", Button)
        no = self.query_one("#approval-no", Button)
        if yes.has_focus:
            no.focus()
        else:
            yes.focus()

    def action_approve(self) -> None:
        approve = self.query_one("#approval-yes", Button)
        if not approve.disabled:
            approve.press()

    def action_decline(self) -> None:
        self.query_one("#approval-no", Button).press()

    def action_noop(self) -> None:
        """Swallow Esc — user must explicitly approve or decline."""
