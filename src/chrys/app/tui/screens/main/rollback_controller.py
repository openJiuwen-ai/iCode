# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Rollback modal and rollback-result handling for the main screen."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from chrys.app.tui.i18n import render_str
from chrys.app.tui.screens.diff.rollback_modal import (
    ROLLBACK_TITLE,
    RollbackChoice,
    RollbackLoadCancelled,
)
from chrys.app.tui.screens.main.state import MainScreenServices
from chrys.app.tui.support.gc_freeze import GcReclaimReason, GcReclaimRequested
from chrys.foundation.events.types import Error, RollbackResult, SessionTransitionResult, UserRollback, Warning
from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.platform import safe_getcwd
from chrys.foundation.util.async_tasks import await_task_quiescence
from chrys.sdk import RollbackChanged, RollbackPicker, RollbackReadState, SessionRollbacks
from chrys.service.mutations.types import rollback_file_result_messages

if TYPE_CHECKING:
    from chrys.app.tui.i18n import LocaleController
    from chrys.app.tui.screens.main.ports import RollbackView

logger = logging.getLogger(__name__)
ROLLBACK_WAIT_SECONDS = 10.0

_AGENT_RUNNING = msg(
    "tui.rollback.agent_running",
    fallback="Cannot discard while the agent is running.",
)
_TURN_FINISHING = msg(
    "tui.rollback.turn_finishing",
    fallback="The last turn is still finishing; try again in a moment.",
)
_ALREADY_IN_PROGRESS = msg(
    "tui.rollback.already_in_progress",
    fallback="A discard is already in progress.",
)
_UNAVAILABLE = msg("tui.rollback.unavailable", fallback="Discard is not available.")
_TARGET_NONNEGATIVE = msg(
    "tui.rollback.target_nonnegative",
    fallback="The target turn must be zero or greater.",
)
_TURN_COUNT_POSITIVE = msg(
    "tui.rollback.turn_count_positive",
    fallback="The number of turns to discard must be positive.",
)
_USAGE = msg(
    "tui.rollback.usage",
    fallback="Usage: /rollback, /rollback N, or /rollback to N.",
)
_PICKER_CONVERSATION_CHANGED = msg(
    "tui.rollback.picker_conversation_changed",
    fallback="Discard picker cancelled because the conversation changed.",
)
_PICKER_RUNTIME_CHANGED = msg(
    "tui.rollback.picker_runtime_changed",
    fallback="Discard picker cancelled because the workspace or runtime changed.",
)
_ACTIVE_SESSION_CHANGED = msg(
    "tui.rollback.active_session_changed",
    fallback="Discard cancelled because the active session changed.",
)
_ROLLED_BACK_SESSION_START = msg(
    "tui.rollback.result.session_start",
    fallback="Discarded all turns.",
)
_ROLLED_BACK_TURN = msg(
    "tui.rollback.result.turn",
    fallback="Discarded turn {turn} and later turns.",
)
_ROLLED_BACK_SINGLE_TURN = msg(
    "tui.rollback.result.single_turn",
    fallback="Discarded turn {turn}.",
)
_CONFIRM_LATEST_TURN = msg(
    "tui.rollback.confirm.latest_turn",
    fallback="Discard turn {turn}? It is the latest turn and has no files to restore. A discarded turn cannot be recovered.",
)
_FILES_REVERTED = msg(
    "tui.rollback.result.files_reverted",
    fallback="{count} file reverted",
    plural_fallback="{count} files reverted",
)
_WARNINGS_COUNT = msg(
    "tui.rollback.result.warnings_count",
    fallback="{count} warning",
    plural_fallback="{count} warnings",
)
_TARGET_SESSION_START = msg("tui.rollback.debug_target.session_start", fallback="Session start")
_TARGET_TURN = msg("tui.rollback.debug_target.turn", fallback="Turn {turn}")


@dataclass(frozen=True, slots=True)
class _RollbackRequestOwner:
    """Session identity that owns one deferred rollback request."""

    session_id: str | None
    session_generation: int


@dataclass(frozen=True, slots=True)
class _RollbackCommand:
    """Parsed TUI rollback selector."""

    target_turn: int | None = None
    relative_turns: int | None = None


class RollbackController:
    """Coordinate rollback modal actions and rollback result presentation."""

    def __init__(
        self,
        *,
        services: MainScreenServices,
        view: RollbackView,
        workspace_cwd: Callable[[], str],
        is_agent_busy: Callable[[], bool],
        current_session_id: Callable[[], str],
        session_generation: Callable[[], int],
        turn_lifecycle_task: Callable[[], asyncio.Task[None] | None],
        profile_name: Callable[[], str],
        reset_welcome_workspace_marker: Callable[[str], None],
        set_has_messages: Callable[[bool], None],
        post_gc_message: Callable[[GcReclaimRequested], object],
        debug: Callable[[str, str], None],
        invalidate_file_index: Callable[[], None],
        refresh_diff_preview: Callable[[], None] = lambda: None,
        locale_controller: LocaleController | None = None,
        confirm_stopping_background_tasks: Callable[[int], Awaitable[bool]] | None = None,
        is_agent_running: Callable[[], bool] | None = None,
        finish_transition: Callable[[SessionTransitionResult], Awaitable[None]] | None = None,
        try_claim_transition: Callable[[], contextlib.AbstractContextManager[object] | None] | None = None,
    ) -> None:
        self._finish_transition = finish_transition
        self._try_claim_transition = try_claim_transition
        self._refresh_diff_preview = refresh_diff_preview
        self._services = services
        self._view = view
        self._workspace_cwd = workspace_cwd
        self._is_agent_busy = is_agent_busy
        self._is_agent_running = is_agent_running or is_agent_busy
        self._entry_pending: object | None = None
        self._target_refresh_sequence = 0
        self._current_session_id = current_session_id
        self._session_generation = session_generation
        self._turn_lifecycle_task = turn_lifecycle_task
        self._profile_name = profile_name
        self._reset_welcome_workspace_marker = reset_welcome_workspace_marker
        self._set_has_messages = set_has_messages
        self._post_gc_message = post_gc_message
        self._debug = debug
        self._invalidate_file_index = invalidate_file_index
        self._locale_controller = locale_controller
        self._confirm_stopping_background_tasks = confirm_stopping_background_tasks
        """Whether the user lets the background commands that the turns after a turn started stop."""

    def _render_message(self, reference: MessageRef) -> str:
        controller = self._locale_controller
        return format_message(reference) if controller is None else render_str(controller.localizer, reference)

    def show_rollback(self, arg: str = "") -> None:
        """Open the rollback modal or dispatch a direct rollback shortcut."""
        if self._is_agent_running():
            self._view.notify(
                _AGENT_RUNNING.bind(),
                title=ROLLBACK_TITLE.bind(),
                severity="warning",
                timeout=3,
            )
            return

        read_model = self._services.rollback_picker()
        if read_model is None:
            self._view.notify(_UNAVAILABLE.bind(), title=ROLLBACK_TITLE.bind(), severity="warning", timeout=3)
            return

        # Open the loading shell immediately. The modal owns attribution
        # refresh and preview construction after its first painted frame.
        self._open_rollback_ui(read_model, arg)

    def rollback_from_message(
        self,
        target_turn: int | None,
        *,
        on_complete: Callable[[], None],
    ) -> Awaitable[None]:
        """Capture one click before yielding, then choose its normal rollback path."""
        read_model = self._services.rollback_picker()
        owner = self._request_owner()
        lifecycle_task = self._turn_lifecycle_task()
        revision = read_model.conversation_revision if read_model is not None else None
        target = target_turn if target_turn is not None else (read_model.current_turn_number - 1 if read_model else 0)
        already_pending = self._entry_pending is not None
        request = object()
        if not already_pending:
            self._entry_pending = request
        completed = False

        def _finish() -> None:
            nonlocal completed
            if completed:
                return
            completed = True
            if self._entry_pending is request:
                self._entry_pending = None
            on_complete()

        async def _prepare() -> None:
            handed_off = False
            try:
                if already_pending:
                    self._view.notify(
                        _ALREADY_IN_PROGRESS.bind(), title=ROLLBACK_TITLE.bind(), severity="warning", timeout=3
                    )
                    return
                if read_model is None or revision is None:
                    self._view.notify(_UNAVAILABLE.bind(), title=ROLLBACK_TITLE.bind(), severity="warning", timeout=3)
                    return
                if self._is_agent_running():
                    self._cancel_if_agent_busy()
                    return
                state = await self._load_picker_state(read_model, owner, lifecycle_task, revision)
                if state is None or target not in state.available_turns:
                    self._view.notify(_UNAVAILABLE.bind(), title=ROLLBACK_TITLE.bind(), severity="warning", timeout=3)
                    return
                if state.load_preview is None:
                    raise RollbackLoadCancelled
                # Older turns always use the picker. Let it paint before reading any files.
                first_preview = await state.load_preview(target) if target == state.current_turn - 1 else None
                plan = first_preview[1] if first_preview else None
                needs_picker = plan is not None and (
                    plan.blocked_by_missing_backup
                    or plan.entries
                    or plan.recovery_snapshots
                    or plan.exclusions
                    or plan.warnings
                )
                if first_preview is not None and not needs_picker:
                    command = _RollbackCommand(
                        target_turn=target_turn, relative_turns=1 if target_turn is None else None
                    )

                    async def _perform() -> None:
                        try:
                            await self._publish_direct_rollback(
                                command,
                                owner,
                                target,
                                read_model,
                                lifecycle_task,
                                revision,
                                preview_id=read_model.preview_id,
                            )
                        finally:
                            _finish()

                    # Both entries are one click from discarding a turn for good: even a turn
                    # with no files to restore asks first. It names only what the plan holds:
                    # a turn whose change detection was cut short may have changed files.
                    def _confirmed(confirmed: bool) -> None:
                        if confirmed:
                            self._view.open_rollback_progress_modal(_perform)
                        else:
                            _finish()

                    self._view.open_confirm_dialog(
                        title=ROLLBACK_TITLE.bind(),
                        message=_CONFIRM_LATEST_TURN.bind(turn=target + 1),
                        confirm_label=ROLLBACK_TITLE.bind(),
                        confirm_variant="error",
                        on_result=_confirmed,
                    )
                else:
                    load = state.load_preview

                    async def load_preview(turn: int):
                        nonlocal first_preview
                        initial, first_preview = first_preview, None
                        if initial is not None and turn == target:
                            return initial
                        return await load(turn)

                    self._open_picker(
                        read_model,
                        owner,
                        lifecycle_task,
                        revision,
                        initial_selection=target,
                        on_complete=_finish,
                        preloaded_state=replace(state, load_preview=load_preview),
                    )
                handed_off = True
            except RollbackLoadCancelled:
                pass
            except Exception:
                logger.exception("Unable to prepare rollback entry")
                self._view.notify(_UNAVAILABLE.bind(), title=ROLLBACK_TITLE.bind(), severity="warning", timeout=3)
            finally:
                if not handed_off:
                    _finish()

        return _prepare()

    def reset_pending(self) -> None:
        """Release a request whose session is being cleared or replaced."""
        self._entry_pending = None

    async def refresh_rollback_targets(self) -> None:
        """Refresh retained links off-loop and discard stale session projections."""
        self._target_refresh_sequence += 1
        sequence = self._target_refresh_sequence
        try:
            read_model = self._services.rollback_picker()
            if read_model is None:
                return
            owner = self._request_owner()
            targets = await read_model.targets()
            if self._request_owner() == owner and self._target_refresh_sequence == sequence:
                self._view.set_rollback_targets(set(targets))
        except Exception:
            logger.warning("Unable to refresh rollback targets", exc_info=True)

    def _open_rollback_ui(self, read_model: RollbackPicker, arg: str) -> None:
        """Push the modal before resolving session-sized rollback state."""
        command = self._parse_command(arg)
        if command is None:
            return
        request_owner = self._request_owner()
        captured_lifecycle_task = self._turn_lifecycle_task()
        expected_revision = read_model.conversation_revision
        if command.target_turn is not None or command.relative_turns is not None:
            target_turn = (
                command.target_turn
                if command.target_turn is not None
                else read_model.current_turn_number - (command.relative_turns or 0)
            )
            self._view.open_rollback_progress_modal(
                lambda: self._publish_direct_rollback(
                    command,
                    request_owner,
                    target_turn,
                    read_model,
                    captured_lifecycle_task,
                    expected_revision,
                )
            )
            return

        self._open_picker(read_model, request_owner, captured_lifecycle_task, expected_revision)

    def _open_picker(
        self,
        read_model: RollbackPicker,
        request_owner: _RollbackRequestOwner,
        captured_lifecycle_task: asyncio.Task[None] | None,
        expected_revision: int,
        *,
        initial_selection: int | None = None,
        on_complete: Callable[[], None] = lambda: None,
        preloaded_state: RollbackReadState | None = None,
    ) -> None:
        """Open the existing picker with the revision captured at the gesture."""
        cwd = self._workspace_cwd()
        projected: RollbackReadState | None = None

        async def _load_state() -> RollbackReadState | None:
            nonlocal projected
            state = preloaded_state
            if state is None:
                state = await self._load_picker_state(
                    read_model,
                    request_owner,
                    captured_lifecycle_task,
                    expected_revision,
                )
            elif not await self._wait_for_lifecycle(
                read_model,
                request_owner,
                captured_lifecycle_task,
                expected_revision,
            ):
                raise RollbackLoadCancelled
            projected = state
            return state

        def _on_dismiss(choice: RollbackChoice | None) -> None:
            if choice is None:
                on_complete()
                return
            if projected is None or not read_model.preview_id or not request_owner.session_id:
                self._notify_picker_conversation_changed()
                on_complete()
                return
            target_turn, revert_changes, selected_paths = choice[:3]
            event = SessionRollbacks.confirmation(
                request_owner.session_id,
                read_model.preview_id,
                target_turn,
                revert_changes=revert_changes,
                selected_paths=selected_paths,
                recovery_only=choice[3] if len(choice) == 4 else (),
                state=projected,
            )

            async def _publish_confirmed_rollback() -> None:
                try:
                    if not await self._may_stop_background_tasks(target_turn):
                        return
                    if not await self._wait_for_lifecycle(
                        read_model,
                        request_owner,
                        captured_lifecycle_task,
                        expected_revision,
                    ):
                        return
                    await self._publish(event)
                finally:
                    on_complete()

            self._view.open_rollback_progress_modal(_publish_confirmed_rollback)

        self._view.open_rollback_modal(
            cwd=cwd,
            load_state=_load_state,
            on_result=_on_dismiss,
            initial_selection=initial_selection,
        )

    def _parse_command(self, arg: str) -> _RollbackCommand | None:
        """Parse relative ``N`` and absolute ``to N`` rollback selectors."""
        tokens = arg.split()
        if not tokens:
            return _RollbackCommand(target_turn=None)

        absolute = tokens[0].lower() == "to"
        number_index = 1 if absolute else 0
        expected_tokens = 2 if absolute else 1
        if len(tokens) != expected_tokens:
            self._notify_invalid_command()
            return None
        try:
            value = int(tokens[number_index])
        except ValueError:
            self._notify_invalid_command()
            return None

        if absolute:
            if value < 0:
                self._view.notify(
                    _TARGET_NONNEGATIVE.bind(),
                    title=ROLLBACK_TITLE.bind(),
                    severity="warning",
                    timeout=3,
                )
                return None
            return _RollbackCommand(target_turn=value)
        if value <= 0:
            self._view.notify(
                _TURN_COUNT_POSITIVE.bind(),
                title=ROLLBACK_TITLE.bind(),
                severity="warning",
                timeout=3,
            )
            return None
        return _RollbackCommand(relative_turns=value)

    def _notify_invalid_command(self) -> None:
        self._view.notify(
            _USAGE.bind(),
            title=ROLLBACK_TITLE.bind(),
            severity="warning",
            timeout=4,
        )

    async def _publish_direct_rollback(
        self,
        command: _RollbackCommand,
        request_owner: _RollbackRequestOwner,
        target_turn: int,
        read_model: RollbackPicker,
        captured_lifecycle_task: asyncio.Task[None] | None,
        expected_revision: int,
        *,
        preview_id: str | None = None,
    ) -> None:
        """Dispatch a direct selector so the backend can fence and validate it."""
        if not await self._may_stop_background_tasks(target_turn):
            return
        if not await self._wait_for_lifecycle(read_model, request_owner, captured_lifecycle_task, expected_revision):
            return
        await self._publish(
            UserRollback(
                preview_id=preview_id,
                target_turn=command.target_turn or 0,
                relative_turns=command.relative_turns,
                expected_conversation_revision=expected_revision,
                revert_changes=True,
                session_id=request_owner.session_id,
            )
        )

    async def _publish(self, command: UserRollback) -> None:
        claim = self._try_claim_transition() if self._try_claim_transition is not None else contextlib.nullcontext()
        if claim is None:
            self._view.notify(
                _AGENT_RUNNING.bind(),
                title=ROLLBACK_TITLE.bind(),
                severity="warning",
                timeout=3,
            )
            return
        with claim:
            owner = self._request_owner()
            try:
                await self._services.transitions.apply(command)
            finally:
                result = command.result
                if result is not None and (result.committed or owner == self._request_owner()):
                    try:
                        if result.rollback is not None and result.rollback.reached_target:
                            await self.on_result(result.rollback, error=result.error)
                            result = replace(result, error=None)
                    finally:
                        if self._finish_transition is not None:
                            await self._finish_transition(result)
                        elif result.error is not None:
                            error = result.error
                            self._view.notify(
                                error.display_message or error.message,
                                title=ROLLBACK_TITLE.bind(),
                                severity="warning",
                                timeout=8,
                            )

    async def _may_stop_background_tasks(self, target_turn: int) -> bool:
        confirm = self._confirm_stopping_background_tasks
        return confirm is None or await confirm(target_turn)

    async def _wait_for_lifecycle(
        self,
        read_model: RollbackPicker,
        request_owner: _RollbackRequestOwner,
        task: asyncio.Task[None] | None,
        expected_revision: int,
    ) -> bool:
        """Bound preflight only; timing out never cancels the turn's final save."""
        try:
            async with asyncio.timeout(ROLLBACK_WAIT_SECONDS):
                await await_task_quiescence(task)
                if self._cancel_if_session_changed(request_owner):
                    return False
                if read_model.conversation_revision != expected_revision:
                    self._notify_picker_conversation_changed()
                    return False
                return not self._cancel_if_agent_busy()
        except TimeoutError:
            self._view.notify(_TURN_FINISHING.bind(), title=ROLLBACK_TITLE.bind(), severity="warning", timeout=3)
            return False

    async def _load_picker_state(
        self,
        read_model: RollbackPicker,
        request_owner: _RollbackRequestOwner,
        captured_lifecycle_task: asyncio.Task[None] | None,
        expected_revision: int,
    ) -> RollbackReadState | None:
        """Project picker state only after the opening turn is durably quiescent."""
        if not await self._wait_for_lifecycle(read_model, request_owner, captured_lifecycle_task, expected_revision):
            raise RollbackLoadCancelled

        def check_current() -> None:
            if self._cancel_if_session_changed(request_owner) or self._cancel_if_agent_busy():
                raise RollbackLoadCancelled
            task = self._turn_lifecycle_task()
            # Cleanup can clear the captured task after its final save.
            if task is not None and not task.done():
                self._notify_picker_conversation_changed()
                raise RollbackLoadCancelled

        def changed(error: RollbackChanged) -> None:
            if not self._cancel_if_session_changed(request_owner):
                if error.runtime:
                    self._notify_picker_runtime_changed()
                else:
                    self._notify_picker_conversation_changed()

        try:
            state = await read_model.open(
                request_owner.session_id, request_owner.session_generation, expected_revision, check_current
            )
        except RollbackChanged as error:
            changed(error)
            raise RollbackLoadCancelled from error
        if state is None or state.load_preview is None:
            return None
        load = state.load_preview

        async def preview(target: int):
            try:
                return await load(target)
            except RollbackChanged as error:
                changed(error)
                raise RollbackLoadCancelled from error

        return replace(state, load_preview=preview)

    def _notify_picker_conversation_changed(self) -> None:
        """Explain why an in-flight picker projection was discarded."""
        self._view.notify(
            _PICKER_CONVERSATION_CHANGED.bind(),
            title=ROLLBACK_TITLE.bind(),
            severity="warning",
            timeout=3,
        )

    def _notify_picker_runtime_changed(self) -> None:
        """Explain why a picker from an older build/workspace was discarded."""
        self._view.notify(
            _PICKER_RUNTIME_CHANGED.bind(),
            title=ROLLBACK_TITLE.bind(),
            severity="warning",
            timeout=3,
        )

    def _request_owner(self) -> _RollbackRequestOwner:
        """Capture the active session without yielding between identity fields."""
        return _RollbackRequestOwner(
            session_id=self._current_session_id() or None,
            session_generation=self._session_generation(),
        )

    def _cancel_if_session_changed(self, request_owner: _RollbackRequestOwner) -> bool:
        """Cancel a deferred request that no longer belongs to the active session."""
        current_owner = self._request_owner()
        if current_owner.session_generation == request_owner.session_generation and (
            request_owner.session_id is None or current_owner.session_id == request_owner.session_id
        ):
            return False
        self._view.notify(
            _ACTIVE_SESSION_CHANGED.bind(),
            title=ROLLBACK_TITLE.bind(),
            severity="warning",
            timeout=3,
        )
        return True

    def _cancel_if_agent_busy(self) -> bool:
        """Recheck the preflight busy guard immediately before dispatch."""
        if not self._is_agent_busy():
            return False
        self._view.notify(
            _AGENT_RUNNING.bind(),
            title=ROLLBACK_TITLE.bind(),
            severity="warning",
            timeout=3,
        )
        return True

    async def on_result(self, event: RollbackResult, *, error: Error | Warning | None = None) -> None:
        """Surface rollback outcomes, refresh welcome state, and restore rolled-back input."""
        # A rollback restores files outside any turn, so no turn end marks the
        # resident ``@`` snapshot stale for it.
        self._invalidate_file_index()
        self._refresh_diff_preview()
        is_welcome = event.target_turn == 0
        if is_welcome:
            cwd = self._workspace_cwd() or safe_getcwd()
            self._set_has_messages(False)
            self._reset_welcome_workspace_marker(cwd)
            await self._view.restore_welcome_rollback(
                session_id=event.session_id,
                profile=self._profile_name(),
                cwd=cwd,
            )
            self._post_gc_message(GcReclaimRequested(GcReclaimReason.ROLLBACK_WELCOME, prompt=True))
        if event.rolled_back_user_text:
            restored = self._view.restore_input_text(event.rolled_back_user_text)
            self._view.focus_input(cursor_at_end=restored is not None)

        target_desc = self._render_message(
            _TARGET_SESSION_START.bind() if is_welcome else _TARGET_TURN.bind(turn=event.target_turn)
        )
        headline = (
            _ROLLED_BACK_SESSION_START.bind()
            if is_welcome
            else (_ROLLED_BACK_SINGLE_TURN if event.discarded_turn_count == 1 else _ROLLED_BACK_TURN).bind(
                turn=event.target_turn + 1
            )
        )
        lines = [self._render_message(headline)]
        lines.extend(
            self._render_message(line)
            for line in rollback_file_result_messages(event, self._workspace_cwd() or safe_getcwd())
        )
        if error is not None:
            lines.append(self._render_message(error.display_message) if error.display_message else error.message)
            if error.display_hint is not None:
                hint = self._render_message(error.display_hint)
                if hint not in "\n".join(lines):
                    lines.append(hint)
        failed_count = sum(not result.ok for result in event.restore_results)
        notice = "\n".join(lines)
        has_recovery = bool(event.recovery_path) or any(row.recovery_path for row in event.restore_results)
        if (
            error is not None
            or (has_recovery and failed_count)
            or any(row.recovery_error for row in event.restore_results)
        ):
            await self._view.add_error_notice(notice)
        elif has_recovery:
            await self._view.add_system(notice)
        severity = (
            "error"
            if error is not None
            else ("warning" if failed_count or event.exclusions or event.warnings else "information")
        )
        self._view.notify(notice, title=ROLLBACK_TITLE.bind(), severity=severity, timeout=8 if error else 4)

        detail = target_desc
        if event.restore_results:
            detail += ", " + format_message(_FILES_REVERTED.bind(count=event.files_reverted))
            if failed_count:
                detail += f", {failed_count} failed"
        if event.exclusions:
            detail += f", {len(event.exclusions)} excluded"
        if event.warnings:
            detail += ", " + format_message(_WARNINGS_COUNT.bind(count=len(event.warnings)))
        self._debug("RollbackResult", detail)
