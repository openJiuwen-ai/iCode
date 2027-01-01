# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Text-only remote terminal. The ACP peer owns profiles, files, and execution."""

from __future__ import annotations

import asyncio
import json
from contextlib import suppress
from typing import TYPE_CHECKING, Any, ClassVar, Literal

from acp import RequestError, schema
from rich.text import Text
from textual import events, on
from textual.app import App, ComposeResult
from textual.containers import Vertical, VerticalScroll
from textual.screen import ModalScreen
from textual.widgets import OptionList, Static

from chrys.app.acp.remote import RemoteSession, SelectionCancelled, SessionChoice
from chrys.app.tui.binding_display import CANCEL_BINDING, QUIT_BINDING, localized_binding
from chrys.app.tui.i18n import LocaleController, render_str, widget_localizer
from chrys.app.tui.screens.dialogs.ask_user import AskUserDialog
from chrys.app.tui.screens.dialogs.base import BaseDialog, ask_dialog
from chrys.app.tui.theme import TuiVariableDefaultsMixin
from chrys.app.tui.util.file_diff import FILE_DIFF_USAGE, prepare_file_diff
from chrys.app.tui.util.formatting import elide_end
from chrys.app.tui.util.time_ago import last_interaction_display
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chrome.sandbox_indicator import sandbox_label
from chrys.app.tui.widgets.option_menu import MenuOption, MenuOptionList, OptionMenu
from chrys.app.tui.widgets.page_navigator import NEXT_PAGE, PREVIOUS_PAGE
from chrys.app.tui.widgets.text_area import EnhancedTextArea
from chrys.foundation.i18n import msg
from chrys.foundation.i18n.formatting import sanitize_legacy_scalar, sanitize_terminal_block
from chrys.foundation.models.history_markers import EXECUTION_FAILED_MESSAGE
from chrys.foundation.tool_result_metadata import TOOL_FAILED_METADATA_KEY
from chrys.foundation.util.time import parse_created_at

if TYPE_CHECKING:
    from collections.abc import Awaitable

    from chrys.foundation.models.ask_user import AskUserAnswer, AskUserQuestion

_CONNECTING = msg("tui.remote.connecting", fallback="Connecting to remote agent…")
_DISCONNECTED = msg(
    "tui.remote.disconnected", fallback="Disconnected. Messages will not be resent. Press Ctrl+Q to exit."
)
_HINT = msg("tui.remote.hint", fallback="Message or /help · Ctrl+C to cancel · Ctrl+Q to exit")
_REPLAY_UNKNOWN = msg("tui.remote.replay_unknown", fallback="The outcome of the last saved turn is unknown.")
_REMOTE = msg("tui.remote.title", fallback="Remote")
_RESUME = msg("tui.remote.resume", fallback="Resume a remote chat")
_EMPTY = msg("tui.remote.empty", fallback="No saved chats in this workspace. Press Esc to exit.")
_BUSY = msg("tui.remote.busy", fallback="Running")
_DUPLICATE_MODELS = msg("tui.remote.duplicate_models", fallback="The remote host returned duplicate model IDs.")
_UNKNOWN = msg("tui.remote.unknown", fallback="Unknown command. Use /help or type // to send a leading slash.")


def _split_argument(text: str) -> tuple[str, str]:
    """Consume one separator, keeping indentation and line breaks in the body."""
    text = text.lstrip()
    for index, char in enumerate(text):
        if char.isspace():
            rest = text[index + 1 :]
            return text[:index], "" if rest.isspace() else rest
    return text, ""


def _text_content(call: schema.ToolCallUpdate | schema.ToolCall) -> str:
    return "\n".join(
        item.content.text
        for item in call.content or ()
        if isinstance(item, schema.ContentToolCallContent) and isinstance(item.content, schema.TextContentBlock)
    )


class _Composer(EnhancedTextArea):
    """Keep paste and Shift+Enter multiline, without the local attachment pipeline."""

    async def _on_key(self, event: events.Key) -> None:
        if event.key == "enter":
            event.stop()
            event.prevent_default()
            # Capture and clear this draft before the next queued key edits it.
            await self.app.run_action("submit")
        elif event.key == "ctrl+c" and await self.app.run_action("stop"):
            event.stop()
            event.prevent_default()


class _Permission(BaseDialog[str]):
    """Present the peer's options verbatim. Escape never selects an option."""

    BINDINGS: ClassVar[list] = [localized_binding("escape", "dismiss", CANCEL_BINDING, show=False, priority=True)]
    DEFAULT_CSS = """
    _Permission { align: center middle; background: $background 50%; }
    _Permission > Vertical { width: 90%; height: 80%; border: round $accent; padding: 1; background: $surface; }
    _Permission OptionList { height: auto; max-height: 50%; }
    """

    def __init__(self, call: schema.ToolCallUpdate, options: list[schema.PermissionOption]) -> None:
        super().__init__(dismiss_on_backdrop=False)
        self.call = call
        self.options = options

    def compose(self) -> ComposeResult:
        call = self.call
        meta = (call.field_meta or {}).get("chrys", {})
        tool = meta.get("toolName") or call.kind
        reason = call.raw_output if isinstance(call.raw_output, str) else ""
        details = [call.title or call.tool_call_id, tool, reason, _text_content(call)]
        if call.raw_input:
            details.append(json.dumps(call.raw_input, ensure_ascii=False, indent=2))
        with Vertical():
            with VerticalScroll():
                yield Static(Text(sanitize_terminal_block("\n".join(filter(None, details)))))
            yield OptionList(*(Text(sanitize_legacy_scalar(o.name)) for o in self.options))

    def on_mount(self) -> None:
        choices = self.query_one(OptionList)
        choices.highlighted = next((i for i, o in enumerate(self.options) if o.kind == "reject_once"), None)
        choices.focus()

    @on(OptionList.OptionSelected)
    def selected(self, event: OptionList.OptionSelected) -> None:
        self.dismiss(self.options[event.option_index].option_id)


class _SessionPicker(BaseDialog[SessionChoice]):
    DEFAULT_CSS = """
    _SessionPicker { align: center middle; }
    _SessionPicker OptionMenu { width: 80; }
    """
    BINDINGS: ClassVar[list] = [localized_binding("escape", "dismiss", CANCEL_BINDING, show=False, priority=True)]

    def __init__(self, sessions: list[schema.SessionInfo], *, previous: bool, more: bool) -> None:
        super().__init__()
        self.sessions = sessions
        self.previous = previous
        self.more = more

    def compose(self) -> ComposeResult:
        localizer = widget_localizer(self)
        with OptionMenu() as menu:
            menu.border_title = Text(render_str(localizer, _RESUME.bind()))
            items = []
            for row in self.sessions:
                title = elide_end(sanitize_legacy_scalar(row.title or ""), 72)
                updated = parse_created_at(row.updated_at)
                stamp = last_interaction_display(updated) if updated else ""
                identity = sanitize_legacy_scalar(row.session_id)
                detail = " · ".join(filter(None, (stamp, identity)))
                items.append(MenuOption(title or identity, detail if title else stamp))
            if self.more:
                items.append(MenuOption(render_str(localizer, NEXT_PAGE.bind()), id="next"))
            if self.previous:
                items.append(MenuOption(render_str(localizer, PREVIOUS_PAGE.bind()), id="previous"))
            if items:
                choices = MenuOptionList(items)
                choices.highlighted = 0
                yield choices
            else:
                yield Static(Text(render_str(localizer, _EMPTY.bind())))

    @on(OptionList.OptionSelected)
    def selected(self, event: OptionList.OptionSelected) -> None:
        if event.option.id in ("previous", "next"):
            self.dismiss(event.option.id)
        else:
            self.dismiss(self.sessions[event.option_index])


class RemoteApp(TuiVariableDefaultsMixin, App[int]):
    """One terminal, one connection. Session operations never run on the UI message pump."""

    BINDINGS: ClassVar[list] = [
        localized_binding("ctrl+q", "quit", QUIT_BINDING, show=False, priority=True),
        localized_binding("ctrl+c", "stop", CANCEL_BINDING, show=False, priority=True),
        localized_binding("escape", "stop", CANCEL_BINDING, show=False),
    ]
    CSS = """
    #remote-status { height: auto; color: $accent; padding: 0 1; }
    ChatPanel { height: 1fr; }
    #remote-input { height: auto; min-height: 3; max-height: 30%; border: round $accent; }
    """

    def __init__(self, command: list[str], cwd: str, session_id: str | None = None, *, resume: bool = False) -> None:
        super().__init__()
        self.command = command
        self.remote = RemoteSession(self, cwd, session_id, resume=resume)
        self.locale_controller = LocaleController()
        self.chat = ChatPanel(locale_controller=self.locale_controller)
        self.status = Static(id="remote-status", markup=False)
        self.entry = _Composer(id="remote-input", disabled=True)
        self._connection: asyncio.Task[None] | None = None
        self._disconnect: asyncio.Event | None = None
        self._phase: Literal["idle", "pending", "command", "running", "not_started"] = "idle"
        self._mode = ""
        self._replay_turn_id: str | None = None
        self._dialogs: dict[str | None, asyncio.Future[Any]] = {}
        self._modal = asyncio.Lock()
        self._tools: dict[str, str] = {}
        self._stopping: asyncio.Task[None] | None = None
        self._retry_note = ""
        self._turn_warnings: set[str] = set()

    def compose(self) -> ComposeResult:
        yield self.status
        yield self.chat
        yield self.entry

    async def on_mount(self) -> None:
        self.chat.set_rollback_targets(set())
        await self.chat.dismiss_welcome_for_content()
        self.status.update(render_str(widget_localizer(self), _CONNECTING.bind()))
        self.entry.placeholder = render_str(widget_localizer(self), _HINT.bind())
        self._connection = asyncio.create_task(self._connect())

    async def on_unmount(self) -> None:
        if self._connection is not None:
            self._connection.cancel()
            with suppress(asyncio.CancelledError):
                await self._connection

    async def pick_session(
        self, sessions: list[schema.SessionInfo], *, previous: bool, more: bool
    ) -> SessionChoice | None:
        return await ask_dialog(self.push_screen, _SessionPicker(sessions, previous=previous, more=more))

    async def _connect(self) -> None:
        try:
            async with self.remote.connect(self.command) as disconnected:
                if self.remote.modes:
                    self._mode = self.remote.modes.current_mode_id
                await self._finish_replay()
                if not disconnected.is_set():
                    self._disconnect = disconnected
                    self._refresh_status()
                    self.entry.disabled = False
                    self.entry.focus()
                    await disconnected.wait()
                self._disconnected()
        except SelectionCancelled:
            self.exit(0)
            return
        except Exception as exc:
            self._disconnected()
            await self._error(exc)
        if self.remote.stderr_tail:
            await self.chat.add_error_notice(sanitize_terminal_block(self.remote.stderr_tail))

    async def _finish_replay(self) -> None:
        """The host filters chrome out of replay chunks. Restore only their own trailing status."""
        if self.remote.turn_started:
            return
        tail = self.remote.replay_tail
        if tail is not None and self._replay_turn_id and self._replay_turn_id == tail.get("turnId"):
            detail = tail.get("reason")
            reason = sanitize_terminal_block(detail) if isinstance(detail, str) else ""
            if tail.get("status") == "failed":
                await self.chat.add_error(
                    reason or render_str(widget_localizer(self), EXECUTION_FAILED_MESSAGE.bind()), action_label=None
                )
                return
            if tail.get("status") == "interrupted":
                by_user = tail.get("source") == "user"
                await self.chat.add_interrupted(
                    None if by_user else reason or None, source="user" if by_user else "", show_action=False
                )
                return
            if tail.get("status") == "unmarked":
                await self.chat.add_agent_message("")
                return
        await self.chat.add_agent_message("")
        if self.chat.toc_items or self.chat.mounted_agent_messages():
            await self.chat.add_system(render_str(widget_localizer(self), _REPLAY_UNKNOWN.bind()))

    def _disconnected(self) -> None:
        self._disconnect = None
        self._withdraw_all()
        self.entry.disabled = True
        disconnected = render_str(widget_localizer(self), _DISCONNECTED.bind())
        self.status.update(sanitize_legacy_scalar(f"{disconnected} {self.remote.session_id}"))

    def _refresh_status(self) -> None:
        if self._online:
            localizer = widget_localizer(self)
            fields = [render_str(localizer, _REMOTE.bind()), self.remote.cwd, self.remote.session_id, self._mode]
            if self.remote.models:
                fields.append(self.remote.models.current_model_id)
            if label := sandbox_label(self.remote.extensions.sandbox):
                fields.insert(1, render_str(localizer, label.bind()))
            if self._busy:
                fields.append(render_str(localizer, _BUSY.bind()))
            self.status.update(sanitize_legacy_scalar(" · ".join(filter(None, fields))))

    async def _error(self, exc: Exception, *, notice_only: bool = False) -> None:
        text = sanitize_terminal_block(str(exc) or type(exc).__name__)
        if notice_only:
            # Error cards replace the last turn's retry status, even for a failed command.
            await self.chat.add_system(text)
        else:
            await self.chat.add_error(text, action_label=None)

    @property
    def _online(self) -> bool:
        return self._disconnect is not None and not self._disconnect.is_set()

    @property
    def _busy(self) -> bool:
        return self._phase != "idle"

    def check_action(self, action: str, parameters: tuple[object, ...]) -> bool | None:
        if action == "stop":
            return self._online and self._phase in {"pending", "running"}
        return super().check_action(action, parameters)

    def action_submit(self) -> None:
        text = self.entry.text
        if self._busy or not self._online or not text.strip():
            return
        self.entry.clear()
        if text.strip() == "/quit":
            self.exit()
            return
        self._phase = "pending"
        self._refresh_status()
        self.run_worker(self._execute(text))

    def _not_started(self) -> bool:
        # EOF can precede the UI disconnect handler. Only unsent work is safe to restore.
        return self._phase == "not_started" or (self._phase == "pending" and not self._online)

    async def _execute(self, text: str) -> None:
        try:
            if self._not_started():
                return
            await self._dispatch(text)
        except Exception as exc:
            try:
                await self.remote.drain()
            except ConnectionError:
                # The connection owner reports disconnects, including display overload.
                return
            await self._error(exc, notice_only=self._phase == "command")
        finally:
            if self._stopping is not None:
                self._stopping.cancel()
                self._stopping = None
            self._retry_note = ""
            self._turn_warnings.clear()
            self._tools.clear()
            # Older peers only report expired questions inside workflows.
            if not self.remote.extensions.input_withdrawal:
                self._withdraw_all()
            if self._not_started() and not self.entry.text:
                self.entry.load_text(text)
            self._phase = "idle"
            self._refresh_status()

    async def _dispatch(self, text: str) -> None:
        ext = self.remote.extensions
        stripped = text.lstrip()
        if not stripped.startswith("/") or stripped.startswith(("//", "/*")):
            prompt = text.removeprefix("/") if text.startswith("//") else text
            async with self.chat.pending_prompt(sanitize_terminal_block(prompt), cancelled=self._not_started):
                if self._not_started():
                    return
                self._phase = "running"
                await self._finish_turn(self.remote.prompt(prompt), text)
            return

        command, arg = _split_argument(stripped)
        # Only turns and workflow runs support remote cancellation.
        self._phase = "running" if command in {"/retry", "/workflow"} else "command"
        models = self.remote.models
        if command == "/help":
            commands = ["/help", "/quit"]
            if self.remote.modes:
                commands.append("/approval [mode]")
            if models and models.available_models:
                commands.append("/model")
            if "session/diff" in ext.methods:
                if ext.diff_metadata:
                    commands.append("/diff")
                commands.append(FILE_DIFF_USAGE)
            if "session/retry" in ext.methods:
                commands.append("/retry [text]")
            if "workflows/list" in ext.methods:
                commands.append("/workflows")
            if "workflows/run" in ext.methods:
                commands.append("/workflow ID [input]")
            await self.chat.add_system(" · ".join(commands))
        elif command == "/model" and not arg and models and models.available_models:
            from chrys.app.tui.screens.models.picker import ModelsScreen

            rows = [
                (m.model_id, m.name if m.name == m.model_id else f"{m.name} ({m.model_id})")
                for m in models.available_models
            ]
            if len({model_id for model_id, _ in rows}) != len(rows):
                await self.chat.add_system(render_str(widget_localizer(self), _DUPLICATE_MODELS.bind()))
                return
            selected = await self._show(None, ModelsScreen(rows, models.current_model_id))
            if selected and self._online:
                await self.remote.set_model(selected)
        elif command == "/approval" and self.remote.modes:
            if arg:
                receipt = await ext.set_mode(arg.strip())
                if receipt:
                    self._mode = receipt.mode
            else:
                await self.chat.add_system(
                    " · ".join(sanitize_legacy_scalar(m.id) for m in self.remote.modes.available_modes)
                )
        elif command == "/diff" and "session/diff" in ext.methods:
            summary = not arg and ext.diff_metadata
            load = ext.diff_summary if summary else prepare_file_diff(arg, ext.diff_entries)
            if load is None:
                await self.chat.add_system(FILE_DIFF_USAGE)
                return

            from chrys.app.tui.screens.diff import DiffScreen

            self.push_screen(
                DiffScreen(
                    {},
                    cwd=sanitize_legacy_scalar(self.remote.cwd),
                    session_id=self.remote.session_id,
                    subtitle_parts=(render_str(widget_localizer(self), _REMOTE.bind()),),
                    load_data=load,
                    load_entry=ext.diff_detail if summary else None,
                    locale_controller=self.locale_controller,
                )
            )
        elif command == "/workflows":
            workflows, skipped = await ext.list_workflows()
            rows = [f"{w.id}  {w.title}" for w in workflows] + [s.reason for s in skipped]
            await self.chat.add_system(sanitize_terminal_block("\n".join(rows) or "—"))
        elif command == "/workflow":
            workflow, value = _split_argument(arg)
            result = await self.remote.run_workflow(workflow, value)
            lines = [result["outcome"], result.get("reason"), result.get("error")]
            lines.extend(item["text"] for item in result["outputs"])
            await self.chat.add_system(sanitize_terminal_block("\n".join(filter(None, lines))))
        elif command == "/retry":
            self._retry_note = arg
            await self._finish_turn(self.remote.retry(arg or None), text)
        else:
            await self.chat.add_system(render_str(widget_localizer(self), _UNKNOWN.bind()))

    async def _finish_turn(self, request: Awaitable[str | None], draft: str) -> None:
        try:
            reason = await request
        except RequestError as exc:
            if not await self.remote.rejected_before_start(exc):
                raise
            self._phase = "not_started"
            # The rejection belongs to the draft, not to the previous retryable turn.
            await self.chat.add_system(sanitize_terminal_block(str(exc)))
            return
        try:
            await self.remote.drain()
        finally:
            # A confirmed refusal still owns the draft if the peer closes mid-render.
            if reason is None:
                self._phase = "not_started"
            elif reason == "refusal" and not self.entry.text:
                self.entry.load_text(draft)
        if reason == "cancelled":
            await self.chat.add_interrupted(show_action=False)
        elif reason is not None and (reason != "refusal" or self.chat.failed_turn_status() is None):
            # A streamed answer replaces the retry status. A warning alone must leave it intact.
            await self.chat.add_agent_message("")

    async def action_quit(self) -> None:
        self.exit(0 if self._online or isinstance(self.screen, _SessionPicker) else 1)

    def action_stop(self) -> None:
        if self._phase == "pending":
            self._phase = "not_started"
        elif self._phase == "running" and self._stopping is None:
            self._stopping = asyncio.create_task(self._cancel())

    async def _cancel(self) -> None:
        try:
            async with asyncio.timeout(5):
                await self.remote.cancel()
            self._withdraw_all()
        except Exception as exc:
            # A failed cancellation leaves the turn running.
            await self._error(exc, notice_only=True)
        finally:
            self._stopping = None

    async def update_session(self, update: object) -> None:
        if isinstance(update, schema.CurrentModeUpdate):
            self._mode = update.current_mode_id
            self._refresh_status()
        elif isinstance(update, schema.UserMessageChunk | schema.AgentMessageChunk | schema.AgentThoughtChunk):
            meta = (update.field_meta or {}).get("chrys")
            if not isinstance(meta, dict):
                meta = {}
            if isinstance(update.content, schema.TextContentBlock):
                text = sanitize_terminal_block(update.content.text)
            elif isinstance(update, schema.UserMessageChunk) and isinstance(update.content, schema.ImageContentBlock):
                # Replay sends text first. Only an image-only opener needs a placeholder
                # to own its history item, retry target and terminal status.
                if not meta.get("turnId") or meta["turnId"] == self._replay_turn_id:
                    return
                text = f"[{sanitize_legacy_scalar(update.content.mime_type)}]"
            else:
                return
            if isinstance(update, schema.UserMessageChunk):
                turn_id = meta.get("turnId")
                injection = turn_id is not None and turn_id == self._replay_turn_id
                if not injection:
                    await self.chat.add_agent_message("")
                self._replay_turn_id = turn_id
                await self.chat.add_user_message(text, is_injection=injection, item_id=meta.get("itemId"))
            elif isinstance(update, schema.AgentThoughtChunk):
                await self.chat.add_thinking_delta(update.message_id or "thought", "reasoning", text)
            else:
                # An extension warning can also reach standard clients as a refusal chunk.
                if isinstance(meta, dict) and meta.get("refusedInput") in ("retry_note", "prompt"):
                    if meta.get("code") not in self._turn_warnings:
                        await self.chat.add_system(text)
                    return
                await self.chat.add_answer_delta(update.message_id or "answer", text)
        elif isinstance(update, schema.ToolCallStart):
            title = sanitize_legacy_scalar(update.title)
            self._tools[update.tool_call_id] = title
            await self.chat.add_tool_start(update.tool_call_id, title, update.kind or "other")
        elif isinstance(update, schema.ToolCallProgress):
            await self._tool_progress(update)

    async def _tool_progress(self, update: schema.ToolCallProgress) -> None:
        call_id = update.tool_call_id
        meta = (update.field_meta or {}).get("chrys")
        if not isinstance(meta, dict):
            meta = {}
        run_id = meta.get("runId")
        if update.status not in {"completed", "failed"}:
            if meta.get("reportUnsent") is True and isinstance(run_id, str) and run_id:
                self.chat.mark_report_unsent(call_id, run_id)
            return
        self._withdraw(call_id)
        name = self._tools.pop(call_id, None)
        if name is None:
            return
        metadata = None
        canonical_status: str = update.status
        if isinstance(run_id, str) and run_id:
            status = str(meta.get("status") or update.status)
            if status in {"cancelled", "unknown"}:
                canonical_status = "interrupted"
            metadata = {
                "sub_agent_invocation_id": run_id,
                "remote_delegation_status": status,
                "cancel_source": meta.get("cancelSource", ""),
                "report_unsent": meta.get("reportUnsent") is True,
                TOOL_FAILED_METADATA_KEY: update.status == "failed",
            }
        await self.chat.add_tool_result(
            call_id,
            name,
            sanitize_terminal_block(_text_content(update)),
            metadata=metadata,
            canonical_status=canonical_status,
        )

    async def notice(self, method: str, params: dict[str, Any]) -> None:
        if method == "chrys/runtime_update":
            runtime = params["runtime"]
            self._refresh_status()
            if name := runtime.get("displayName") or runtime.get("agentProfile"):
                self.chat.profile_name = sanitize_legacy_scalar(name)
        elif method == "chrys/turn_started":
            if not params["isRetry"]:
                self.chat.apply_turn_started(params["turnNumber"], opening_item_id=params.get("openingItemId"))
            elif self._retry_note:
                await self.chat.add_user_message(
                    sanitize_terminal_block(self._retry_note), is_injection=True, item_id=params.get("openingItemId")
                )
        elif method == "chrys/user_messages_dropped":
            await self.chat.apply_fresh_turn_cleanup(
                retired_previous_turn=params["retiredTurnId"] is not None,
                removed_item_ids=tuple(params["itemIds"]),
                require_item_match=True,
            )
        elif method == "chrys/messages_retracted":
            await self.chat.withdraw_answer(tuple(params["messageIds"]))
        elif method == "chrys/input_withdrawn":
            self._withdraw(params["requestId"])
        elif method == "chrys/workflow_event":
            kind = params["kind"]
            if kind == "input_withdrawn":
                self._withdraw(params["requestId"])
            elif kind == "node":
                await self.chat.add_system(sanitize_legacy_scalar(f"{params['nodeId']} · {params['state']}"))
            elif kind == "notice":
                await self.chat.add_system(sanitize_terminal_block(params["message"]))
        elif method == "chrys/warning":
            if self._phase == "running" and (code := params.get("code")):
                self._turn_warnings.add(code)
            await self.chat.add_system(sanitize_terminal_block(params.get("message") or params.get("code", method)))

    async def _show[T](self, key: str | None, dialog: ModalScreen[T]) -> T | None:
        # Register before waiting so a queued question can expire behind another dialog.
        future = asyncio.get_running_loop().create_future()
        self._dialogs[key] = future
        try:
            async with self._modal:
                if future.done():
                    return None

                def complete(result: T | None) -> None:
                    if not future.done():
                        future.set_result(result)

                await self.push_screen(dialog, complete)
                try:
                    return await future
                finally:
                    # Textual clears the screen stack before unmount cancels pending RPCs.
                    if self.is_running and dialog in self.screen_stack:
                        if isinstance(dialog, AskUserDialog):
                            dialog.dismiss_due_to_timeout()
                        elif isinstance(dialog, BaseDialog):
                            dialog.dismiss_when_topmost()
        finally:
            self._dialogs.pop(key, None)

    def _withdraw(self, key: str | None) -> None:
        future = self._dialogs.get(key)
        if future is not None and not future.done():
            future.set_result(None)

    def _withdraw_all(self) -> None:
        for key in self._dialogs:
            self._withdraw(key)

    async def approve(self, call: schema.ToolCallUpdate, options: list[schema.PermissionOption]) -> str | None:
        return await self._show(call.tool_call_id, _Permission(call, options))

    async def ask(
        self, request_id: str, questions: tuple[AskUserQuestion, ...], caller: str
    ) -> tuple[AskUserAnswer, ...] | None:
        result = await self._show(request_id, AskUserDialog(request_id, questions, caller, allow_inline=False))
        return result[1] if isinstance(result, tuple) else None
