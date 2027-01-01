# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One frontend session over a trusted ACP stdio command."""

from __future__ import annotations

import asyncio
import json
import os
from contextlib import asynccontextmanager, contextmanager, suppress
from typing import TYPE_CHECKING, Any, Literal, Protocol, cast

from acp import PROTOCOL_VERSION, Client, RequestError, default_environment, schema, text_block
from acp.client.connection import ClientSideConnection
from acp.core import DEFAULT_STDIO_BUFFER_LIMIT_BYTES
from acp.task import DefaultMessageDispatcher, InMemoryMessageQueue, MessageSender, RpcTaskKind

from chrys.app.acp.client import SessionExtensions
from chrys.app.acp.transport import ConnectionMessageStore
from chrys.app.workspace_commands import parse_workspace_command
from chrys.foundation.models.ask_user import validate_request_input_params
from chrys.foundation.platform.process import managed_subprocess
from chrys.foundation.util.session_ids import same_session_id
from chrys.service.acp_client.protocol import supports_protocol_version
from chrys.service.acp_client.spawn import StderrCapture

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Generator

    from acp.task import MessageQueue, MessageStateStore, NotificationRunner, RequestRunner, RpcTask, TaskSupervisor

    from chrys.foundation.models.ask_user import AskUserAnswer, AskUserQuestion


type SessionChoice = schema.SessionInfo | Literal["previous", "next"]


class SelectionCancelled(Exception):
    """The user left the picker before opening a session."""


class RemoteView(Protocol):
    """Rendering and user decisions only. The host owns execution and policy."""

    async def update_session(self, update: object) -> None: ...
    async def notice(self, method: str, params: dict[str, Any]) -> None: ...
    async def pick_session(
        self, sessions: list[schema.SessionInfo], *, previous: bool, more: bool
    ) -> SessionChoice | None: ...
    async def approve(self, call: schema.ToolCallUpdate, options: list[schema.PermissionOption]) -> str | None: ...
    async def ask(
        self, request_id: str, questions: tuple[AskUserQuestion, ...], caller: str
    ) -> tuple[AskUserAnswer, ...] | None: ...


class _ConnectionState(ConnectionMessageStore):
    """ACP reports EOF here even when there are no in-flight requests."""

    def __init__(self) -> None:
        super().__init__()
        self.disconnected = asyncio.Event()
        self.closed = asyncio.Event()
        self.failure = ""
        self.received = self.rendered = self.reply_boundary = 0
        self.progress = asyncio.Event()
        self._eof_timeout: asyncio.TimerHandle | None = None
        self._command: tuple[int, str] | None = None

    def fail(self, reason: str) -> None:
        if not self.failure:
            self.failure = reason
            self.reject_all_outgoing(ConnectionError(reason))

    @contextmanager
    def rendering(self) -> Generator[None]:
        # The ACP SDK suppresses notification exceptions. A dropped update
        # invalidates the transcript, so close rather than report success.
        try:
            yield
        except Exception as exc:
            self.fail(f"Remote display failed: {exc}. Check host history before retrying.")

    def register_outgoing(self, request_id: int, method: str) -> asyncio.Future[Any]:
        # The terminal runs one foreground command. Its cancellation can overlap it.
        if method != "_workflows/cancel":
            self._command = (request_id, method)
        return super().register_outgoing(request_id, method)

    def _finish_command(self, request_id: int | None = None) -> None:
        if self._command is not None and (request_id is None or self._command[0] == request_id):
            self.reply_boundary = self.received
            self._command = None

    def resolve_outgoing(self, request_id: int, result: Any) -> None:
        if self._command == (request_id, "initialize") and not supports_protocol_version(result):
            self.reject_outgoing(request_id, ValueError("The ACP agent returned an unsupported protocol version."))
            return
        self._finish_command(request_id)
        super().resolve_outgoing(request_id, result)

    def reject_outgoing(self, request_id: int, error: Any) -> None:
        self._finish_command(request_id)
        super().reject_outgoing(request_id, error)

    def reject_all_outgoing(self, error: Any) -> None:
        # Stop input immediately, even while the display drains the last notifications.
        self.disconnected.set()
        # If the command never got a reply, render its updates before reporting the disconnect.
        self._finish_command()
        super().reject_all_outgoing(error)
        # EOF also owns background updates received after the last reply.
        if not self.failure and not self.closed.is_set() and self.rendered < self.received:
            self._eof_timeout = asyncio.get_running_loop().call_later(
                1, self.fail, "Connection closed before remote updates were displayed. Check host history."
            )
        else:
            self.close()

    def close(self) -> None:
        if self._eof_timeout is not None:
            self._eof_timeout.cancel()
            self._eof_timeout = None
        self.closed.set()
        self.progress.set()

    def displayed(self) -> None:
        self.rendered += 1
        self.progress.set()
        if self._eof_timeout is not None and self.rendered >= self.received:
            self.close()

    async def drain(self) -> None:
        target = self.reply_boundary
        while self.rendered < target and not self.closed.is_set():
            self.progress.clear()
            await self.progress.wait()
        if self.failure or self.rendered < target:
            raise ConnectionError(self.failure or "Connection closed before remote updates were displayed.")


class _RemoteSender(MessageSender):
    async def close(self) -> None:
        # Let ACP finish stopping its handlers even if the last write broke the pipe.
        with suppress(ConnectionError):
            await super().close()


# Leave room for history bursts, while bounding even very small text deltas.
_MAX_PENDING = 4096


class _RemoteInbox(InMemoryMessageQueue):
    """Serialize display updates without parking an SDK task per token."""

    def __init__(self, state: _ConnectionState) -> None:
        super().__init__()
        self.state = state
        self.display: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.replaying = False
        self.pending_bytes = 0
        self.sizes: dict[int, int] = {}

    async def publish(self, task: RpcTask) -> None:
        if self.state.closed.is_set():
            return
        message = task.message
        size = len(json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode())
        while len(self.sizes) >= _MAX_PENDING or self.pending_bytes + size > DEFAULT_STDIO_BUFFER_LIMIT_BYTES:
            # A saved transcript can be larger than the buffer. Only session/load
            # can pause the reader: live turns need it for cancellation and replies.
            if not self.replaying or self.state.rendered == self.state.received:
                self.state.fail("Remote updates exceeded the display buffer. Check host history before retrying.")
                return
            self.state.progress.clear()
            await self.state.progress.wait()
            if self.state.closed.is_set():
                return
        self.sizes[id(message)] = size
        self.pending_bytes += size
        if task.kind is RpcTaskKind.REQUEST or self._control(message):
            await super().publish(task)
            # ACP 0.10.1 marks work done on dispatch, before the user answers.
            # Schedule the dialog before a following terminal update can dismiss it.
            await super().join()
        else:
            self.state.received += 1
            self.display.put_nowait(message)

    @staticmethod
    def _control(message: dict[str, Any]) -> bool:
        method = message["method"]
        return method in ("_chrys/input_withdrawn", "_chrys/session_restored") or (
            method == "_chrys/workflow_event" and message["params"].get("kind") in ("accepted", "input_withdrawn")
        )

    def dispatcher(
        self,
        queue: MessageQueue,
        supervisor: TaskSupervisor,
        store: MessageStateStore,
        request: RequestRunner,
        notify: NotificationRunner,
    ) -> DefaultMessageDispatcher:
        def tracked(runner: RequestRunner) -> RequestRunner:
            async def run(message: dict[str, Any]) -> Any:
                try:
                    return await runner(message)
                finally:
                    self.pending_bytes -= self.sizes.pop(id(message))

            return run

        deliver = tracked(notify)

        async def render() -> None:
            try:
                while not self.state.failure:
                    await deliver(await self.display.get())
                    self.display.task_done()
                    self.state.displayed()
                    if self.state.rendered % 64 == 0:
                        await asyncio.sleep(0)  # A burst of simple deltas may never yield.
            finally:
                if not self.state.closed.is_set():
                    self.state.fail("Remote display stopped. Check host history before retrying.")

        supervisor.create(render(), name="remote.display")
        return DefaultMessageDispatcher(
            queue=queue,
            supervisor=supervisor,
            store=store,
            request_runner=tracked(request),
            notification_runner=deliver,
        )


class RemoteSession:
    """Bind a single new or restored session. No reconnect or replay of writes."""

    def __init__(self, view: RemoteView, cwd: str, session_id: str | None = None, *, resume: bool = False) -> None:
        self.view = view
        self.cwd = cwd
        self.session_id = session_id or ""
        self.resume = resume
        self._agent: ClientSideConnection
        self.extensions: SessionExtensions
        self.modes: schema.SessionModeState | None = None
        self.models: schema.SessionModelState | None = None
        self.replay_tail: dict[str, Any] | None = None
        self._run_id: str | None = None
        self.turn_started = False
        self._state = _ConnectionState()
        self._queue = _RemoteInbox(self._state)
        self.stderr_tail = ""

    @asynccontextmanager
    async def _stdio(self, command: list[str]) -> AsyncGenerator[ClientSideConnection]:
        env = default_environment()
        if "SSH_AUTH_SOCK" in os.environ:
            env["SSH_AUTH_SOCK"] = os.environ["SSH_AUTH_SOCK"]
        async with managed_subprocess(
            *command,
            env=env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=DEFAULT_STDIO_BUFFER_LIMIT_BYTES,
        ) as process:
            writer = cast(asyncio.StreamWriter, process.stdin)
            agent = ClientSideConnection(
                cast(Client, self),
                writer,
                process.stdout,
                queue=self._queue,
                state_store=self._state,
                dispatcher_factory=self._queue.dispatcher,
                sender_factory=_RemoteSender,
            )
            diagnostics = StderrCapture(cast(asyncio.StreamReader, process.stderr))
            diagnostics.start()
            try:
                yield agent
            finally:
                self._state.close()
                # session/close already had its grace period. Bound the SDK's join
                # of a sender stuck in drain, then discard any remaining pipe data.
                try:
                    async with asyncio.timeout(1):
                        await agent.close()
                except TimeoutError:
                    pass
                finally:
                    if not writer.is_closing():
                        writer.transport.abort()
                    await diagnostics.stop()
                    self.stderr_tail = diagnostics.tail.strip()
                    self._queue.display.shutdown(immediate=True)
                    self._queue.sizes.clear()
                    self._queue.pending_bytes = 0

    async def _choose_session(self) -> str:
        # Cursors belong to the host. Keep only the route back, not copies of past pages.
        cursors: list[str | None] = [None]
        while True:
            page = await self._agent.list_sessions(cwd=self.cwd, cursor=cursors[-1])
            choice = await self.view.pick_session(
                page.sessions, previous=len(cursors) > 1, more=page.next_cursor is not None
            )
            if choice is None:
                raise SelectionCancelled
            if choice == "previous":
                cursors.pop()
            elif choice == "next":
                cursors.append(page.next_cursor)
            else:
                if not choice.session_id:
                    raise ValueError("The selected session has no ID.")
                return choice.session_id

    async def _resume_session_id(self) -> str:
        # Between pages there is no in-flight RPC for EOF to interrupt.
        picker = asyncio.create_task(self._choose_session())
        disconnected = asyncio.create_task(self._state.disconnected.wait())
        try:
            await asyncio.wait((picker, disconnected), return_when=asyncio.FIRST_COMPLETED)
            if self._state.disconnected.is_set():
                # A session/list error may arrive in the same read as EOF.
                if picker.done() and isinstance(error := picker.exception(), RequestError):
                    raise error
                raise ConnectionError("Disconnected while choosing a remote session.")
            return picker.result()
        finally:
            picker.cancel()
            disconnected.cancel()
            await asyncio.gather(picker, disconnected, return_exceptions=True)

    @asynccontextmanager
    async def connect(self, command: list[str]) -> AsyncGenerator[asyncio.Event]:
        async with self._stdio(command) as agent:
            self._agent = agent
            # Bound the initial handshake without timing out a long history replay.
            async with asyncio.timeout(30):
                hello = await agent.initialize(
                    protocol_version=PROTOCOL_VERSION,
                    client_capabilities=schema.ClientCapabilities(
                        field_meta={"chrys": {"modeResult": True, "humanOnlyPermission": True}}
                    ),
                )
            tail = None
            if self.session_id or self.resume:
                if not hello.agent_capabilities or not hello.agent_capabilities.load_session:
                    raise NotImplementedError("The peer does not support session/load.")
                if not self.session_id:
                    capabilities = hello.agent_capabilities.session_capabilities
                    if capabilities is None or capabilities.list is None:
                        raise NotImplementedError("The peer does not support session/list.")
                    self.session_id = await self._resume_session_id()
                self._queue.replaying = True
                loaded = await agent.load_session(session_id=self.session_id, cwd=self.cwd, mcp_servers=[])
                self.modes = loaded.modes if loaded else None
                self.models = loaded.models if loaded else None
                meta = (loaded.field_meta or {}).get("chrys") if loaded else None
                tail = meta.get("lastTurn") if isinstance(meta, dict) else None
            else:
                created = await agent.new_session(cwd=self.cwd, mcp_servers=[])
                self.session_id = created.session_id
                self.modes = created.modes
                self.models = created.models
            try:
                await self.drain()
                self._queue.replaying = False
                if (
                    not self.turn_started
                    and isinstance(tail, dict)
                    and same_session_id(tail.get("sessionId"), self.session_id)
                ):
                    self.replay_tail = tail
                self.extensions = SessionExtensions(agent, hello, self.session_id)
                yield self._state.disconnected
                if self._state.disconnected.is_set():
                    await self._state.closed.wait()
                if self._state.failure:
                    raise ConnectionError(self._state.failure)
            finally:
                if not self._state.disconnected.is_set():
                    with suppress(Exception):
                        async with asyncio.timeout(2):
                            await agent.close_session(session_id=self.session_id)

    async def drain(self) -> None:
        await self._state.drain()

    async def set_model(self, model_id: str) -> None:
        """Set an explicit session override without changing the host default."""
        before = self.models
        await self._agent.set_session_model(model_id=model_id, session_id=self.session_id)
        await self.drain()
        # Standard ACP peers can acknowledge without sending a Chrys runtime snapshot.
        if before is not None and self.models is before:
            self.models = before.model_copy(update={"current_model_id": model_id})

    async def prompt(self, text: str) -> str | None:
        """Return the stop reason, or None when the host never opened a turn."""
        # ACP reserves single-block workspace commands. Multiple blocks are literal
        # input, and the host discards the empty block before calling the model.
        self.turn_started = False
        result = await self._agent.prompt(
            session_id=self.session_id,
            prompt=[text_block(text), text_block("")] if parse_workspace_command(text) else [text_block(text)],
        )
        return await self._turn_result(result.stop_reason, result.field_meta)

    async def retry(self, text: str | None = None) -> str | None:
        self.turn_started = False
        result = await self.extensions.retry(text)
        return await self._turn_result(result["stopReason"], result.get("_meta"))

    async def rejected_before_start(self, error: RequestError) -> bool:
        return await self._before_start(error.data, rpc_error=True)

    async def _turn_result(self, reason: str, metadata: dict[str, Any] | None) -> str | None:
        if reason in ("cancelled", "refusal") and await self._before_start((metadata or {}).get("chrys")):
            return None
        return reason

    async def _before_start(self, meta: object, *, rpc_error: bool = False) -> bool:
        """A plain ACP peer can omit turn identity even after execution started."""
        if not self.extensions.turn_started or not isinstance(meta, dict):
            return False
        if meta.get("turnId") is not None or meta.get("turnNumber") is not None:
            return False
        if "turnId" not in meta:
            # Older iCode hosts omit a null id. A structured refusal or cancellation
            # carries session usage. For RPC errors only trust known admission codes.
            if rpc_error:
                if meta.get("code") != "working_dir_missing":
                    return False
            elif not isinstance(meta.get("sessionUsage"), dict):
                return False
        # Read earlier turn notifications first. The connection owner reports any
        # display failure, but it cannot undo an already confirmed rejection.
        with suppress(ConnectionError):
            await self.drain()
        return not self.turn_started

    async def run_workflow(self, workflow_id: str, text: str) -> dict[str, Any]:
        try:
            return await self.extensions.run_workflow(workflow_id, input_text=text)
        finally:
            await self.drain()
            self._run_id = None

    async def cancel(self) -> None:
        if self._run_id:
            await self.extensions.cancel_workflow(self._run_id)
        else:
            await self._agent.cancel(session_id=self.session_id)

    async def session_update(self, session_id: str, update: object, **kwargs: Any) -> None:
        # The dedicated process can only create one session. Its startup updates can precede new.
        if not self.session_id or same_session_id(self.session_id, session_id):
            if not self._queue.replaying and isinstance(
                update, schema.AgentMessageChunk | schema.AgentThoughtChunk | schema.ToolCallStart
            ):
                meta = (update.field_meta or {}).get("chrys")
                if not isinstance(meta, dict) or meta.get("refusedInput") not in ("prompt", "retry_note"):
                    self.turn_started = True
            with self._state.rendering():
                await self.view.update_session(update)

    async def ext_notification(self, method: str, params: dict[str, Any]) -> None:
        session_id = params.get("sessionId")
        if self.session_id and session_id:
            if not same_session_id(session_id, self.session_id):
                return
            if method == "chrys/session_restored":
                # Load accepts UUID aliases, but active sessions use the stored ID.
                self.session_id = session_id
        if method == "chrys/turn_started":
            self.turn_started = True
            self.replay_tail = None
        if method == "chrys/workflow_event" and params.get("kind") == "accepted":
            self._run_id = params["runId"]
        with self._state.rendering():
            if method == "chrys/runtime_update" and self.models is not None:
                model_id = params["runtime"].get("modelProfileId")
                if isinstance(model_id, str):
                    self.models = self.models.model_copy(update={"current_model_id": model_id})
            await self.view.notice(method, params)

    async def request_permission(
        self, options: list[schema.PermissionOption], session_id: str, tool_call: schema.ToolCallUpdate, **kwargs: Any
    ) -> schema.RequestPermissionResponse:
        if self.session_id and same_session_id(self.session_id, session_id):
            choice = await self.view.approve(tool_call, options)
            if choice is not None:
                return schema.RequestPermissionResponse(
                    outcome=schema.AllowedOutcome(outcome="selected", option_id=choice)
                )
        return schema.RequestPermissionResponse(outcome=schema.DeniedOutcome(outcome="cancelled"))

    async def ext_method(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method != "chrys/request_input":
            raise RequestError.method_not_found(method)
        questions = validate_request_input_params(params)
        if self.session_id and same_session_id(self.session_id, params["sessionId"]):
            answers = await self.view.ask(params["requestId"], questions, params.get("callerName") or "")
            if answers is not None:
                return {"answers": [{"values": list(a.values), "note": a.note} for a in answers], "cancelled": False}
        return {"cancelled": True}
