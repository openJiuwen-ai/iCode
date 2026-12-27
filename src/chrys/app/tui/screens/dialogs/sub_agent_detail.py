# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One live or recorded subagent transcript, shared by the card, sidebar and approval dialogs."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Literal

from rich.text import Text
from textual import on
from textual.widgets import Button, Static, TabbedContent

from chrys.app.tui.i18n import render_str, widget_locale_controller, widget_localizer
from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
from chrys.app.tui.screens.dialogs.tool_view import _COPY_HINT, ToolDetailModal, _shorten
from chrys.app.tui.widgets import DialogButtonRow, DialogButtonSpec
from chrys.app.tui.widgets.chat.agent_transcript_surface import AgentTranscriptSurface
from chrys.app.tui.widgets.chat.renderers.sleep import SleepSkipClicked
from chrys.app.tui.widgets.chat.tool_view_builders import build_code_view
from chrys.app.tui.widgets.sidebar.background_tasks import one_line
from chrys.app.tui.widgets.task_summary import TaskSummaryData
from chrys.foundation.errors.display import with_display_hint
from chrys.foundation.i18n import msg

if TYPE_CHECKING:
    from chrys.app.tui.widgets.chat.delegations import Delegation
    from chrys.service.session.sub_agent_transcript import PersistedSubAgentTranscript

type Action = Literal["stop", "retry", "skip_sleep"]
type SubmitAction = Callable[[str, Action, str], Awaitable[None]]

_RETRY = msg("tui.sub_agent_detail.retry", fallback="Retry")
_STOP = msg("tui.sub_agent_detail.stop", fallback="Stop")
_STOP_TITLE = msg("tui.sub_agent_detail.stop_title", fallback="Stop subagent?")
_STOP_TASK = msg("tui.sub_agent_detail.stop_task", fallback="Stop {alias} · {id}?")
_IMPACT = msg("tui.sub_agent_detail.impact", fallback="Stopping this task keeps any changes already made.")
_APPROVE = msg("tui.sub_agent_detail.approve", fallback="Handle approval on the main screen")
_RETURN = msg("tui.sub_agent_detail.return", fallback="Close details to return to approval")
_MISSING = msg("tui.sub_agent_detail.missing", fallback="Details unavailable")
_RUN_ID = msg("tui.sub_agent_detail.run_id", fallback="Run ID")
_FOLLOWS = msg("tui.sub_agent_detail.follow_up", fallback="Follow-up to")


class SubAgentDetail(ToolDetailModal):
    """The transcript owns its scroll position. Changes update only the surrounding controls."""

    DEFAULT_CSS = """
    SubAgentDetail #sub-agent-hint {
        height: auto;
        width: 100%;
        text-align: center;
        color: $text-muted;
    }
    """

    run: Delegation
    _on_action: SubmitAction
    _from_approval: bool
    _confirmation: ConfirmDialog | None = None
    _submitted: Action | None = None
    _ticket: str = ""

    @property
    def run_id(self) -> str:
        return self.run.run_id

    @classmethod
    def from_run(
        cls,
        run: Delegation,
        *,
        loader: Callable[[str], Awaitable[PersistedSubAgentTranscript | None]],
        from_approval: bool,
        on_action: SubmitAction,
    ) -> SubAgentDetail:
        async def replay() -> PersistedSubAgentTranscript | None:
            return await loader(run.log_file)

        output = AgentTranscriptSurface(
            run.journal,
            profile_name=run.alias,
            fallback_final_text=run.card_text,
            expand_live_tools=run.active,
            persisted_replay_loader=replay if not run.active and run.log_file else None,
        )
        modal = cls(title="", input_widgets=[], output_widgets=[output], initial_tab="output", copy_enabled=False)
        modal.run = run
        modal._from_approval = from_approval
        modal._on_action = on_action
        locale = widget_localizer(modal)
        fields = [f"{render_str(locale, _RUN_ID.bind())}  {run.run_id}"]
        if run.follow_up_of:
            fields.append(f"{render_str(locale, _FOLLOWS.bind())}  {run.follow_up_of}")
        modal._raw_input = "\n".join(fields) + "\n\n" + run.prompt
        modal._input_widgets = [build_code_view("text", modal._raw_input)]
        modal._footer_widgets = [
            Static(id="sub-agent-hint"),
            DialogButtonRow(
                DialogButtonSpec(Text(render_str(locale, _RETRY.bind())), id="sub-agent-retry"),
                DialogButtonSpec(Text(render_str(locale, _STOP.bind())), id="sub-agent-stop", variant="error"),
                id="sub-agent-buttons",
            ),
        ]
        return modal

    def on_mount(self) -> None:
        self.update_run(self.run)

    def update_run(self, run: Delegation) -> None:
        if run.run_id != self.run_id or run.session_id != self.run.session_id:
            return
        self.run = run
        stale_ticket = bool(self._ticket) and self._ticket != run.pause_event_id
        if stale_ticket:
            self._submitted = None
        if self._confirmation and (stale_ticket or not self._can_stop()):
            self._confirmation.dismiss_when_topmost(False)
        if not self._composed_live:
            return

        locale = widget_localizer(self)
        title = f"{one_line(run.alias)} · {run.short_id} · {render_str(locale, run.label)}"
        self.query_one("#tool-view-container").border_title = Text(_shorten(title))
        hint = self.query_one("#sub-agent-hint", Static)
        notice = ""
        if run.state == "pending":
            notice = render_str(locale, (_RETURN if self._from_approval else _APPROVE).bind())
        elif run.status == "paused" and run.pause_display is not None:
            notice = with_display_hint(
                render_str(locale, run.pause_display),
                render_str(locale, run.pause_hint) if run.pause_hint is not None else None,
                render=lambda reference: render_str(locale, reference),
            )
        elif not run.active and not run.card_text:
            notice = render_str(locale, _MISSING.bind())
        if notice:
            hint.update(Text(notice))
        hint.display = bool(notice)
        self.query_one("#sub-agent-buttons").display = run.active
        retry = self.query_one("#sub-agent-retry", Button)
        retry.display = run.status == "paused"
        retry.disabled = self._submitted is not None or not run.pause_event_id
        self.query_one("#sub-agent-stop", Button).disabled = not self._can_stop()
        self._raw_output = run.card_text if not run.active else ""
        self._sync_copy()

    @on(TabbedContent.TabActivated, "#tool-view-tabs")
    def _sync_copy(self) -> None:
        output = self.query_one("#tool-view-tabs", TabbedContent).active == "tool-view-output"
        self._copy_enabled = bool(self._raw_output if output else self._raw_input)
        title = render_str(widget_localizer(self), _COPY_HINT.bind()) if self._copy_enabled else None
        self.query_one("#tool-view-container").border_subtitle = title

    def action_copy(self) -> None:
        # A key may arrive before the tab-change notification.
        self._sync_copy()
        super().action_copy()

    def _can_stop(self) -> bool:
        return self.run.status in {"running", "paused"} and self._submitted is None

    async def on_sleep_skip_clicked(self, event: SleepSkipClicked) -> None:
        event.stop()
        if self.run.status == "running" and self._submitted is None:
            await self._on_action(self.run_id, "skip_sleep", event.call_id)

    @on(Button.Pressed, "#sub-agent-retry")
    async def _retry(self, event: Button.Pressed) -> None:
        event.stop()
        if not self._can_stop() or self.run.status != "paused" or not self.run.pause_event_id:
            return
        self._ticket = self.run.pause_event_id
        await self._submit("retry")

    @on(Button.Pressed, "#sub-agent-stop")
    def _stop(self, event: Button.Pressed) -> None:
        event.stop()
        if not self._can_stop() or self._confirmation:
            return
        run = self.run
        self._ticket = run.pause_event_id if run.status == "paused" else ""
        self._confirmation = ConfirmDialog(
            title=_STOP_TITLE.bind(),
            message=_STOP_TASK.bind(alias=one_line(run.alias), id=run.short_id),
            tasks=(TaskSummaryData(run.summary),),
            impact=(_IMPACT.bind(),),
            confirm_label=_STOP.bind(),
            confirm_variant="error",
            locale_controller=widget_locale_controller(self),
        )
        self.app.push_screen(self._confirmation, self._stop_if_confirmed)

    async def _stop_if_confirmed(self, confirmed: bool | None) -> None:
        self._confirmation = None
        if confirmed and self._can_stop() and (not self._ticket or self._ticket == self.run.pause_event_id):
            await self._submit("stop")

    async def _submit(self, action: Action) -> None:
        self._submitted = action
        self.update_run(self.run)
        await self._on_action(self.run_id, action, self._ticket)
