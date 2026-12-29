# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One frontend session over a trusted ACP stdio command."""

from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager, suppress
from typing import TYPE_CHECKING, Any, Protocol, cast

from acp import PROTOCOL_VERSION, Client, RequestError, default_environment, schema, text_block
from acp.client.connection import ClientSideConnection
from acp.core import DEFAULT_STDIO_BUFFER_LIMIT_BYTES
from acp.task.queue import InMemoryMessageQueue
from acp.task.state import InMemoryMessageStateStore

from chrys.app.acp.client import SessionExtensions
from chrys.app.workspace_commands import parse_workspace_command
from chrys.foundation.models.ask_user import validate_request_input_params
from chrys.foundation.platform.process import managed_subprocess
from chrys.foundation.util.session_ids import same_session_id
from chrys.service.acp_client.protocol import supports_protocol_version
from chrys.service.acp_client.spawn import StderrCapture

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from chrys.foundation.models.ask_user import AskUserAnswer, AskUserQuestion


class RemoteView(Protocol):
    """Rendering and user decisions only. The host owns execution and policy."""

    async def update_session(self, update: object) -> None: ...
    async def notice(self, method: str, params: dict[str, Any]) -> None: ...
    async def approve(self, call: schema.ToolCallUpdate, options: list[schema.PermissionOption]) -> str | None: ...
    async def ask(
        self, request_id: str, questions: tuple[AskUserQuestion, ...], caller: str
    ) -> tuple[AskUserAnswer, ...] | None: ...


class _ConnectionState(InMemoryMessageStateStore):
    """ACP reports EOF here even when there are no in-flight requests."""

    def __init__(self) -> None:
        super().__init__()
        self.closed = asyncio.Event()
        self._initialize_id: int | None = None

    def register_outgoing(self, request_id: int, method: str) -> asyncio.Future[Any]:
        if method == "initialize":
            self._initialize_id = request_id
        future = super().register_outgoing(request_id, method)
        # A write cancelled in drain never reaches the SDK's await of this reply.
        future.add_done_callback(lambda reply: None if reply.cancelled() else reply.exception())
        return future

    def resolve_outgoing(self, request_id: int, result: Any) -> None:
        if request_id == self._initialize_id and not supports_protocol_version(result):
            self.reject_outgoing(request_id, ValueError("The ACP agent returned an unsupported protocol version."))
            return
        super().resolve_outgoing(request_id, result)

    def reject_all_outgoing(self, error: Any) -> None:
        super().reject_all_outgoing(error)
        self.closed.set()


class RemoteSession:
    """Bind a single new or restored session. No reconnect or replay of writes."""

    def __init__(self, view: RemoteView, cwd: str, session_id: str | None = None) -> None:
        self.view = view
        self.cwd = cwd
        self.session_id = session_id or ""
        self._agent: ClientSideConnection
        self.extensions: SessionExtensions
        self.modes: schema.SessionModeState | None = None
        self._run_id: str | None = None
        self._state = _ConnectionState()
        self._queue = InMemoryMessageQueue()
        self._render = asyncio.Lock()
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
                cast(Client, self), writer, process.stdout, queue=self._queue, state_store=self._state
            )
            diagnostics = StderrCapture(cast(asyncio.StreamReader, process.stderr))
            diagnostics.start()
            try:
                yield agent
            finally:
                # session/close already had its grace period. Bound the SDK's join
                # of a sender stuck in drain, then discard any remaining pipe data.
                try:
                    with suppress(TimeoutError, ConnectionError):
                        async with asyncio.timeout(1):
                            await agent.close()
                finally:
                    if not writer.is_closing():
                        writer.transport.abort()
                    await diagnostics.stop()
                    self.stderr_tail = diagnostics.tail.strip()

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
            if self.session_id:
                if not hello.agent_capabilities or not hello.agent_capabilities.load_session:
                    raise NotImplementedError("The peer does not support session/load.")
                loaded = await agent.load_session(session_id=self.session_id, cwd=self.cwd, mcp_servers=[])
                self.modes = loaded.modes if loaded else None
            else:
                created = await agent.new_session(cwd=self.cwd, mcp_servers=[])
                self.session_id = created.session_id
                self.modes = created.modes
            try:
                await self.drain()
                self.extensions = SessionExtensions(agent, hello, self.session_id)
                yield self._state.closed
            finally:
                if not self._state.closed.is_set():
                    with suppress(Exception):
                        async with asyncio.timeout(2):
                            await agent.close_session(session_id=self.session_id)

    async def drain(self) -> None:
        """The ACP dispatcher schedules updates as tasks but resolves responses inline."""
        await self._queue.join()
        await asyncio.sleep(0)
        async with self._render:
            pass

    async def prompt(self, text: str) -> str | None:
        """Return the stop reason, or None for a cancellation before any turn opened."""
        # ACP reserves single-block workspace commands. Multiple blocks are literal
        # input, and the host discards the empty block before calling the model.
        result = await self._agent.prompt(
            session_id=self.session_id,
            prompt=[text_block(text), text_block("")] if parse_workspace_command(text) else [text_block(text)],
        )
        # Plain ACP peers can omit turn identity even after execution started.
        if result.stop_reason == "cancelled" and self.extensions.turn_started:
            meta = (result.field_meta or {}).get("chrys")
            if isinstance(meta, dict) and not meta.get("turnId"):
                return None
        return result.stop_reason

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
            async with self._render:
                await self.view.update_session(update)

    async def ext_notification(self, method: str, params: dict[str, Any]) -> None:
        session_id = params.get("sessionId")
        if self.session_id and session_id:
            if not same_session_id(session_id, self.session_id):
                return
            if method == "chrys/session_restored":
                # Load accepts UUID aliases, but active sessions use the stored ID.
                self.session_id = session_id
        if method == "chrys/workflow_event" and params.get("kind") == "accepted":
            self._run_id = params["runId"]
        async with self._render:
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
