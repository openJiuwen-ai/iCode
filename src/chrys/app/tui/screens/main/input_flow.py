# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User submit, injection, retry, and interrupt flow for the main screen.

A prompt shortcut's draft is sent like any message. If it switches the
agent or model, that goes to the engine first as one step
(``SessionOnlySwitch``); if it holds ``!`command``` placeholders, the message
carries its shortcut and the engine runs them while admitting it, saying so
(``PromptCommandsRunning`` / ``PromptCommandsEnded``) and taking a withdraw
(Esc) meanwhile. The composer clears at Enter as for any message; whatever
keeps the message from going out hands the draft back whole, once.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from typing import TYPE_CHECKING
from uuid import uuid4

from chrys.app.tui.screens.main.ports import InputFlowView, InputSubmission, StartWorker
from chrys.app.tui.screens.main.state import DirectSubmit, MainScreenServices, MainScreenState, SubmitKind
from chrys.app.tui.support.gc_freeze import GcAbsorbReason, GcAbsorbRequested
from chrys.app.tui.widgets.chat.replay import contents_text
from chrys.app.tui.widgets.chrome.input_bar import INPUT_CONTINUE, RetainedDraft
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft
from chrys.app.tui.widgets.chrome.status_bar import STATUS_THINKING
from chrys.foundation.events.types import (
    Error,
    InvocationAnswerWithdrawn,
    InvocationContentAbandoned,
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationMessage,
    PromptCommandsEnded,
    PromptCommandsRunning,
    PromptShortcutRef,
    SessionOnlySwitch,
    TurnStarted,
    UnansweredInputDropped,
    UserMessage,
    UserRetry,
)
from chrys.foundation.i18n import msg
from chrys.foundation.text.slash import parse_slash_draft
from chrys.sdk import InputReceipt, TurnInputs
from chrys.service.prompt_shortcuts.shell import shell_commands

if TYPE_CHECKING:
    from chrys.app.tui.screens.main.prompt_card import PendingSwitch
    from chrys.app.tui.screens.main.state import DeferredTurnEvent

_RUNNING_COMMANDS = msg(
    "tui.input.running_commands",
    fallback="Running {count} command… Esc to cancel",
    plural_fallback="Running {count} commands… Esc to cancel",
)


@dataclass(frozen=True)
class _QueuedSubmit:
    """Admission identity survives a turn ending and handing its composer back."""

    injection_id: str
    input: InputSubmission
    place: tuple[int, str]
    owns_draft: bool


class InputFlowController:
    """Own the temporal contracts around user submits and turn rendering."""

    def __init__(
        self,
        *,
        state: MainScreenState,
        services: MainScreenServices,
        view: InputFlowView,
        start_worker: StartWorker,
        handle_agent_message: Callable[[InvocationMessage], Awaitable[None]],
        handle_agent_content: Callable[
            [InvocationContentDelta | InvocationContentFinished | InvocationContentAbandoned], Awaitable[None]
        ],
        handle_error: Callable[[Error], Awaitable[None]],
        handle_turn_event: Callable[[UnansweredInputDropped | TurnStarted], Awaitable[None]],
        handle_answer_withdrawn: Callable[[InvocationAnswerWithdrawn], Awaitable[None]],
        set_agent_running: Callable[[bool], None],
        set_has_messages: Callable[[bool], None],
        clear_workspace_marker: Callable[[], None],
        clear_pending_questions: Callable[[], None],
        commit_profile_switch_marker: Callable[[], None],
        post_gc_message: Callable[[GcAbsorbRequested], object],
        debug: Callable[[str, str], None],
        pending_switch: Callable[[ChatDraft], PendingSwitch | None],
        model_left_out: Callable[[], None],
        show_error_notice: Callable[[Error], None],
    ) -> None:
        self._state = state
        self._services = services
        self._view = view
        self._start_worker = start_worker
        self._handle_agent_message = handle_agent_message
        self._handle_agent_content = handle_agent_content
        self._handle_error = handle_error
        self._handle_turn_event = handle_turn_event
        self._handle_answer_withdrawn = handle_answer_withdrawn
        self._set_agent_running = set_agent_running
        self._set_has_messages = set_has_messages
        self._clear_workspace_marker = clear_workspace_marker
        self._clear_pending_questions = clear_pending_questions
        self._commit_profile_switch_marker = commit_profile_switch_marker
        self._post_gc_message = post_gc_message
        self._debug = debug
        self._pending_switch = pending_switch
        self._model_left_out = model_left_out
        self._show_error_notice = show_error_notice
        self._commands_status = False

    @property
    def _inputs(self) -> TurnInputs:
        return self._services.turn_inputs

    def submit_direct(
        self,
        effective: ChatDraft,
        *,
        valid: Callable[[], bool],
        target_changed: Callable[[bool], None],
        revision: Callable[[], int],
        text: str,
        retry: bool,
    ) -> None:
        """Claim synchronously, before the composer gives up its original draft."""
        if self._state.submit.active or self._state.pending_injection.active:
            self._view.flash_submit_still_sending()
            return
        if retry:
            event = self._begin_retry(text, effective)
            if event is None:
                return
            publish = partial(self._publish_retry, event)
        elif self._state.run.agent_running:
            self._view.expand_prompt_in_input(effective)
            queued = self._begin_injection(text, effective)
            if queued is None:
                return
            publish = partial(self._publish_queued_injection, text, queued)
        else:
            self._begin_claim(text, kind="turn", draft=effective)
            publish = partial(self._send_claimed, text, effective)
        # A running turn locks the expansion in place. Only a departed draft needs a return callback.
        restore = self._view.leave_direct_input() if self._state.submit.kind != "injection" else None
        self._state.submit.direct = DirectSubmit(effective, valid, target_changed, revision, restore)
        self._start_worker(publish)

    def _still_valid(self, *, followup: bool = False) -> bool:
        direct = self._state.submit.direct
        if direct is None:
            return True
        if self._state.transition_busy:
            return False
        if not direct.valid() or (followup and self._pending_switch(direct.effective) is not None):
            self._state.submit.target_changed = True
            return False
        return True

    def submit_user_text(
        self, text: str, draft: ChatDraft | None = None, *, retained: RetainedDraft | None = None
    ) -> None:
        """Submit normal user text as a new turn or mid-run injection; *draft* is the composer's whole draft."""
        if self._state.pending_injection.active:
            if self._view.restore_input_draft(draft if draft is not None else text):
                self._view.flash_submit_still_sending()
            return
        if self._state.run.agent_running:
            queued = self._begin_injection(text, draft, retained=retained)
            if queued is not None:
                self._start_worker(partial(self._publish_queued_injection, text, queued))
            return
        self._start_worker(partial(self.send_user_message, text, draft, retained=retained))

    def request_retry(self, text: str = "", draft: ChatDraft | None = None) -> None:
        """Schedule retry/continue from a sync Textual event handler; *draft* is the composer's whole draft."""
        event = self._begin_retry(text, draft)
        if event is not None:
            self._start_worker(partial(self._publish_retry, event))
            return
        if not text or (self._state.submit.active and self._state.submit.kind == "retry"):
            # A second Continue for the retry in flight does nothing: that retry carries the same note.
            return
        # A turn began after the keypress, or a message is still on its way (a prompt
        # shortcut's admission can take a while): the typed note comes back, as for Enter.
        if self._view.restore_input_draft(draft if draft is not None else text) and self._state.submit.active:
            self._view.flash_submit_still_sending()

    def withdraw_submit(self) -> bool:
        """Esc while a cancellable submit is on its way: withdraw it; False for anything else.

        Owns Esc for that whole time: the first one withdraws (a message not yet
        published is never published; one the engine is admitting is told to
        stop, its commands with it), later ones do nothing.
        """
        submit = self._state.submit
        if not submit.active or submit.message_id is None:
            return False
        if submit.kind == "injection" and self._state.pending_injection.active:
            # During a live queue Esc also hands the composer back immediately.
            # Once a terminal event did that, the admission id still permits withdrawal.
            return self.cancel_pending_injection()
        if not submit.withdrawn:
            submit.withdrawn = True
            if submit.publisher is not None:
                self._start_worker(partial(self._inputs.withdraw, submit.message_id))
        return True

    def _claim_submit(self, text: str, *, kind: SubmitKind, draft: ChatDraft | None = None) -> bool:
        """Make *text* the one submit in flight, or hand it back to the composer.

        Called before the worker's first await, so of two submits scheduled in
        the same tick only the first claims: the one in flight owns the submit
        state, and its cleanup would erase a second one's refusal. A running
        turn's Enter never cleared the composer; a new turn's did, so the text
        coming back says why — until the first submit's own outcome shows.
        """
        if self._state.pending_injection.active or self._state.submit.active:
            if self._view.restore_input_draft(draft if draft is not None else text):
                self._view.flash_submit_still_sending()
            return False
        self._begin_claim(text, kind=kind, draft=draft)
        return True

    def _begin_claim(self, text: str, *, kind: SubmitKind, draft: ChatDraft | None = None) -> None:
        """Claim the submit in flight with what it hands back if it does not go out: *draft*, else plain *text*."""
        # Native shortcuts lose their owner outside the original session and folder.
        generation, cwd = self.place() if draft is not None and draft.owner is not None else (0, "")
        self._state.submit.begin(text, kind=kind, draft=draft, session_generation=generation, cwd=cwd)
        # Direct sends give up the composer before the worker runs. Esc owns that gap too.
        if (
            kind == "turn"
            and draft is not None
            and draft.owner is not None
            and (draft.is_managed_shortcut or shell_commands(text))
        ):
            self._state.submit.message_id = uuid4().hex[:12]

    def place(self) -> tuple[int, str]:
        """The engine's session generation and the working folder, now: where a prompt shortcut's draft is its own."""
        return self._services.session_generation(), self._state.workspace.current_cwd

    def _give_back_draft(self) -> None:
        """Hand the claimed draft back whole, if no refusal handler took it already."""
        draft = self._state.submit.take_draft_for(self.place)
        if draft is not None:
            direct = self._state.submit.direct
            if direct is None or direct.restore is None or isinstance(draft, str):
                self._view.restore_input_draft(draft)
            else:
                restored = direct.restore(draft)
                if self._state.submit.target_changed:
                    direct.target_changed(restored is not None)

    async def _finish_unrendered(self) -> None:
        """The submit opened no turn: stop deferring, show any error held back meanwhile as a notice, and apply a withdrawal."""
        for event in self._state.render_gate.finish(rendered=False):
            if isinstance(event, InvocationAnswerWithdrawn):
                await self._handle_answer_withdrawn(event)
            else:
                self._show_error_notice(event)

    async def _publish_submit(self, event: UserMessage | UserRetry | SessionOnlySwitch) -> InputReceipt:
        self._state.submit.publish_from_current_task()
        return await self._inputs.submit(event)

    async def send_user_message(
        self, text: str, draft: ChatDraft | None = None, *, retained: RetainedDraft | None = None
    ) -> None:
        """Publish and render a normal user message, a prompt shortcut's draft included.

        A draft that switches the agent or model has the engine do that first,
        as one step: the message goes only once it did, and in the same
        session. Shortcut drafts keep their origin. The engine expands any
        native shortcut commands while admitting the message.
        """
        if retained is not None and retained.place != self.place():
            return
        if self._state.transition_busy:
            # A load or foreground transition began after the keypress, before this worker ran: keep the draft.
            self._view.restore_input_draft(draft if draft is not None else text)
            return
        if not self._claim_submit(text, kind="turn", draft=draft):
            return
        self._state.submit.retained = retained
        await self._send_claimed(text, draft)

    async def _send_claimed(self, text: str, draft: ChatDraft | None) -> None:
        submit = self._state.submit
        retained = submit.retained
        ref = _shortcut_ref(draft)
        event = UserMessage(text=text, injection_id=submit.message_id, prompt_shortcut=ref)
        receipt = None
        try:
            if (
                submit.withdrawn
                or not self._still_valid()
                or (submit.direct is not None and self._state.run.agent_running)
            ):
                return
            switch = self._pending_switch(draft) if draft is not None else None
            if switch is not None and (
                not await self._switch_session(switch) or submit.withdrawn or not self._still_valid()
            ):
                return
            self._state.render_gate.begin()
            receipt = await self._publish_submit(event)
        finally:
            self._clear_commands_status()
            if receipt is None or receipt.status != "started":
                self._give_back_draft()
            self._state.submit.clear()
        if receipt is None:
            return
        if receipt.status != "started":
            # The ending run may have queued this text. Its delivery event owns the bubble.
            await self._finish_unrendered()
            self._debug("UserMessage (no turn)", text[:60])
            return
        # The previous turn can end while UserSubmitted is in transit. This
        # fresh turn then owns only the draft retained at the original gesture.
        if retained is not None and draft is not None and retained.place == self.place():
            self._view.clear_submitted_input(InputSubmission(draft, retained.revision))
        await self._open_turn(receipt, ref)
        self._debug("UserMessage", text[:60])

    async def pick_model(self, profile_id: str) -> InputReceipt | None:
        """Share the submit claim with shortcut switches without taking a composer draft."""
        submit = self._state.submit
        if submit.active or self._state.pending_injection.active:
            return None
        event = SessionOnlySwitch(model_profile=profile_id)
        submit.begin("")
        try:
            return await self._publish_submit(event)
        finally:
            submit.clear()

    async def _switch_session(self, switch: PendingSwitch) -> bool:
        """Have the engine switch this session's own agent and model; whether it did, in this same session."""
        generation = self._services.session_generation()
        edit = self._state.runtime.pending_agent_edit
        event = SessionOnlySwitch(agent=switch.agent, model_profile=switch.model_profile)
        receipt = await self._publish_submit(event)
        if receipt.model_left_out:
            self._model_left_out()
        if receipt.status != "switched" or self._services.session_generation() != generation:
            return False
        if switch.agent:
            self._state.runtime.confirm_agent_edit(edit)
        direct = self._state.submit.direct
        if direct is None:
            return True
        # A later switch can supersede an applied one while its handlers are still running.
        remaining = self._pending_switch(direct.effective)
        if remaining is not None and (remaining.agent or not receipt.model_left_out):
            self._state.submit.target_changed = True
            return False
        return True

    async def on_prompt_commands_running(self, event: PromptCommandsRunning) -> None:
        """The engine runs the commands of the message in flight: say so until they end."""
        if event.injection_id is None or event.injection_id != self._state.submit.message_id:
            return
        self._commands_status = True
        self._view.show_status(_RUNNING_COMMANDS.bind(count=event.count))

    async def on_prompt_commands_ended(self, event: PromptCommandsEnded) -> None:
        if event.injection_id is not None and event.injection_id == self._state.submit.message_id:
            self._clear_commands_status()

    def _clear_commands_status(self) -> None:
        if self._commands_status:
            self._commands_status = False
            self._view.clear_status()

    async def _open_turn(self, receipt: InputReceipt, shortcut: PromptShortcutRef | None) -> None:
        """Mount the accepted opener before replaying deferred output."""
        text = receipt.text
        history_text = text
        if shortcut is not None and shortcut.plugin_pin is not None:
            invocation = parse_slash_draft(shortcut.typed_text)
            route = shortcut.plugin_pin.component_ref.qualified_route
            history_text = f"/{route} {invocation.arguments}".rstrip() if invocation is not None else f"/{route}"
        # What the model receives (a prompt shortcut's command output included), as a
        # restored session shows it; the title and the input history keep what was typed.
        contents = list(receipt.contents) if receipt.contents is not None else None
        shown = contents_text(contents) if contents is not None else text
        self._state.run.started_at = receipt.timestamp
        self._view.set_terminal_title_for_user_message(history_text)
        self._set_agent_running(True)
        self._set_has_messages(True)
        self._clear_workspace_marker()
        self._view.add_input_history(history_text, session_id=self._view.current_chat_session_id() or None)
        self._view.set_retry_mode(False)
        self._view.start_run_status(STATUS_THINKING.bind())
        self._commit_profile_switch_marker()

        rendered = False
        try:
            await self._view.render_user_message(shown or text, created_at=receipt.timestamp, contents=contents)
            rendered = True
        finally:
            self._state.render_gate.finish(rendered=rendered)

        await self.flush_deferred_agent_messages()
        self._view.update_toc(live=True)

    async def queue_injection(self, text: str, draft: ChatDraft | None = None) -> None:
        """Queue a user message for mid-run injection without chat display; *draft* is the composer's whole draft."""
        queued = self._begin_injection(text, draft)
        if queued is not None:
            await self._publish_queued_injection(text, queued)

    def _begin_injection(
        self, text: str, draft: ChatDraft | None, *, retained: RetainedDraft | None = None
    ) -> _QueuedSubmit | None:
        """Reserve the draft synchronously before another Enter or action can arrive."""
        if draft is not None and draft.is_managed_shortcut:
            self._view.restore_input_draft(draft)
            return None
        if not self._claim_submit(text, kind="injection", draft=draft):
            return None
        injection_id = uuid4().hex[:12]
        self._state.submit.message_id = injection_id
        self._state.submit.retained = retained
        self._state.pending_injection.begin(injection_id, text)
        try:
            submission = self._view.lock_input_with_text()
            place = self.place()
        except BaseException:
            self._state.pending_injection.clear()
            self._state.submit.clear()
            raise
        owns_draft = (retained is None or submission.revision == retained.revision) and (
            submission.draft.same_identity(draft) if draft is not None else submission.draft.sent_text() == text
        )
        if not owns_draft:
            # UserSubmitted also travels through a message queue. Input typed
            # before it arrived belongs to the user, not to this injection's
            # eventual consumed result. Admission keeps its own cancel id.
            self._state.pending_injection.clear()
            self._view.unlock_input_keep_if_locked()
        return _QueuedSubmit(injection_id, submission, place, owns_draft)

    async def _publish_queued_injection(self, text: str, queued: _QueuedSubmit) -> None:
        injection_id = queued.injection_id
        submit = self._state.submit
        if submit.message_id != injection_id:
            return
        try:
            if submit.withdrawn or self.place() != queued.place or not self._still_valid(followup=True):
                owned = self._state.pending_injection.matches(injection_id)
                if owned:
                    self._state.pending_injection.clear()
                    self._view.unlock_input_keep_if_locked()
                if submit.direct is not None and submit.target_changed:
                    submit.direct.target_changed(
                        owned and queued.owns_draft and submit.direct.revision() == queued.input.revision
                    )
                return
            shortcut = _shortcut_ref(submit.draft)
            receipt = await self._publish_submit(
                UserMessage(text=text, injection_id=injection_id, prompt_shortcut=shortcut)
            )
            if receipt.status in ("refused", "cancelled"):
                if self._state.pending_injection.matches(injection_id):
                    self._state.pending_injection.clear()
                    self._view.unlock_input_keep_if_locked()
                return
        finally:
            withdrawn = submit.withdrawn
            submit.clear()
        if receipt.status == "started":
            # The run ended before the backend admitted this message, so it
            # opened a new turn with it: show that turn as a new turn's Enter
            # would. A terminal event may have handed the composer back while
            # admission awaited; only its unchanged, unwithdrawn draft leaves it.
            owns_input = self._state.pending_injection.matches(injection_id)
            if owns_input:
                self._state.pending_injection.clear()
            if not withdrawn and queued.owns_draft and self.place() == queued.place:
                self._view.clear_submitted_input(queued.input)
            if owns_input:
                self._view.unlock_input_keep_if_locked()
            self._state.render_gate.begin()
            await self._open_turn(receipt, shortcut)
            self._debug("UserMessage (inject → new turn)", text[:60])
            return
        self._debug("UserMessage (inject)", text[:60])
        pending = self._state.pending_injection
        if pending.matches(injection_id) and pending.phase == "steering":
            await self._publish_inject_steer(injection_id)

    def steer_pending_injection(self) -> None:
        """Latch one steering intent; admission must finish before its queue entry can be promoted."""
        pending = self._state.pending_injection
        if not pending.active or pending.phase == "steering":
            return
        injection_id = pending.injection_id
        if injection_id is None:
            return
        pending.phase = "steering"
        self._view.set_injection_steering(True)
        if not self._state.submit.active:
            self._start_worker(partial(self._publish_inject_steer, injection_id))

    async def _publish_inject_steer(self, injection_id: str) -> None:
        pending = self._state.pending_injection
        if not pending.matches(injection_id):
            return
        accepted = False
        try:
            accepted = await self._inputs.steer(injection_id)
            self._debug("UserInjectSteer", f"{injection_id} accepted={accepted}")
        finally:
            if not accepted and pending.matches(injection_id):
                pending.phase = "queued"
                self._view.set_injection_steering(False)

    def cancel_pending_injection(self) -> bool:
        """Withdraw the queued injection and hand the text back for editing.

        Optimistically unlocks the input right away — the backend cancel is
        best-effort, and a too-late (already consumed) outcome arrives as a
        ``consumed=True`` result that no longer touches the input bar.
        """
        pending = self._state.pending_injection
        if not pending.active or pending.phase == "steering":
            return False
        injection_id = pending.injection_id
        submit = self._state.submit
        if submit.active and submit.message_id == injection_id:
            submit.withdrawn = True
        pending.clear()
        self._view.unlock_input_keep_if_locked()
        if injection_id is not None:
            self._start_worker(partial(self._publish_inject_cancel, injection_id))
        return True

    async def _publish_inject_cancel(self, injection_id: str) -> None:
        """Publish the backend cancel for a withdrawn injection."""
        await self._inputs.withdraw(injection_id)
        self._debug("UserInjectCancel", injection_id)

    async def flush_deferred_agent_messages(self) -> None:
        """Render backend events that arrived while the user bubble was mounting, in arrival order."""
        await self._state.render_gate.drain(self._replay_deferred)

    async def _replay_deferred(self, event: DeferredTurnEvent) -> None:
        if isinstance(event, InvocationMessage):
            await self._handle_agent_message(event)
        elif isinstance(event, InvocationContentDelta | InvocationContentFinished | InvocationContentAbandoned):
            await self._handle_agent_content(event)
        elif isinstance(event, InvocationAnswerWithdrawn):
            await self._handle_answer_withdrawn(event)
        elif isinstance(event, Error):
            await self._handle_error(event)
        elif isinstance(event, (UnansweredInputDropped, TurnStarted)):
            await self._handle_turn_event(event)

    async def publish_interrupt(self) -> None:
        """Publish an interrupt and update local UI state after the backend sees it."""
        run = self._state.run
        if not run.agent_running or run.final_reply_received:
            return

        generation = run.generation
        place = self.place()

        def owns_run() -> bool:
            return run.generation == generation and self.place() == place and not run.final_reply_received

        await self._inputs.cancel()
        if not owns_run():
            return
        terminal_request = GcAbsorbRequested(GcAbsorbReason.TURN_TERMINAL, terminal_boundary=True)
        try:
            self._clear_pending_questions()
            self._view.flash_interrupted()
            self._view.clear_ask_user_inline_prompts()
            await self._view.render_interrupted()
        finally:
            if owns_run():
                self._view.clear_terminal_title_result()
                self._set_agent_running(False)
                # Teardown events may have put the old status bar back in run
                # mode. Reassert its flash only while this is still that run.
                self._view.flash_interrupted()
                self._state.pending_injection.clear()
                self._view.unlock_input_keep_if_locked()
        if not owns_run():
            return
        self._post_gc_message(terminal_request)
        self._view.set_retry_mode(True, label=INPUT_CONTINUE.bind())
        self._debug("UserInterrupt", "")

    def _begin_retry(self, text: str, draft: ChatDraft | None = None) -> UserRetry | None:
        """Reserve admission before scheduling, including same-tick clicks."""
        if self._state.run.agent_running or self._state.submit.active or self._state.transition_busy:
            return None
        if draft is not None and draft.is_managed_shortcut:
            return None

        # Guidance shows as a note the retry's TurnStarted names by this id.
        event = UserRetry(
            text=text,
            client_message_id=uuid4().hex[:12] if text else None,
            from_local_shortcut=draft is not None and draft.owner is not None,
        )
        # Capture the card as the user starts the retry, before any replacement
        # can mount; the TurnStarted must not read the transcript later.
        self._view.capture_settled_status()
        self._state.render_gate.begin()
        # A refusal gives back the whole draft, its unfilled fields included, as for Enter.
        self._begin_claim(text, kind="retry", draft=draft)
        self._view.set_retry_pending(True)
        return event

    async def _publish_retry(self, event: UserRetry) -> None:
        text = event.text
        try:
            try:
                if not self._still_valid(followup=True):
                    self._give_back_draft()
                    await self._finish_unrendered()
                    return
                receipt = await self._publish_submit(event)
                if receipt.status != "retry":
                    if text:
                        self._give_back_draft()
                    await self._finish_unrendered()
                    return
                self._state.run.pending_retry_note = (
                    (
                        receipt.client_message_id,
                        self._state.submit.direct or self._state.submit.draft or ChatDraft(text),
                    )
                    if receipt.client_message_id
                    else None
                )
            finally:
                self._state.submit.clear()
            self._view.hide_trailing_status_action()
            self._state.run.started_at = receipt.timestamp
            self._set_agent_running(True)
            await self._view.start_resume_status()
        except BaseException:
            self._state.render_gate.finish(rendered=False)
            raise
        finally:
            self._view.set_retry_pending(False)

        if text:
            rendered = False
            try:
                await self._view.render_user_retry_note(
                    text, created_at=receipt.timestamp, client_message_id=receipt.client_message_id
                )
                rendered = True
            finally:
                self._state.render_gate.finish(rendered=rendered)
            await self.flush_deferred_agent_messages()
            self._view.update_toc()
        else:
            # The backend withdraws the answer it drops to ask for it again (InvocationAnswerWithdrawn).
            await self.flush_deferred_agent_messages()

        self._debug("UserRetry", text[:60] if text else "")


def _shortcut_ref(draft: ChatDraft | None) -> PromptShortcutRef | None:
    """Keep the draft's origin even when there are no commands to expand."""
    owner = draft.owner if draft is not None else None
    if owner is None:
        return None
    if owner.plugin_pin is not None:
        return PromptShortcutRef(
            name=owner.name, path=owner.path, plugin_pin=owner.plugin_pin, typed_text=owner.typed_text
        )
    return PromptShortcutRef(name=owner.name, path=owner.path)
