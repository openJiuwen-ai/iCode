# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""CDP JSON-RPC client over one browser-endpoint WebSocket.

Guarantees:
- A closed socket fails fast: every in-flight future receives :class:`CDPConnectionClosed`.
- Stateful events (target attach/detach, navigation, dialogs) run sequentially in arrival order.
- Unexpected disconnects invoke ``on_disconnect`` at most once on the event-loop thread; explicit
  ``aclose()`` never triggers ``on_disconnect``.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import Awaitable, Callable
from typing import Any

from ..protocol import BrowserError
from .websocket import CDPConnectionClosed, FrameTooLarge, WSClient

logger = logging.getLogger(__name__)

CDP_TIMEOUT = 15.0
WS_PING_INTERVAL = 20.0
MAX_TIMEOUTS_BEFORE_RECYCLE = 3

EventHandler = Callable[[dict[str, Any], str | None], Awaitable[None]]

# Ordered events run in arrival order; handlers that do CDP I/O (e.g. target attach)
# claim state synchronously here and finish I/O in a background task to avoid HOL blocking.
_ORDERED_EVENT_METHODS = frozenset(
    {
        "Target.attachedToTarget",
        "Target.detachedFromTarget",
        "Target.targetInfoChanged",
        "Page.navigatedWithinDocument",
        "Page.domContentEventFired",
        "Page.loadEventFired",
        "Page.lifecycleEvent",
        "Page.javascriptDialogOpening",
        "Page.javascriptDialogClosed",
        "DOM.documentUpdated",
        "Inspector.detached",
    }
)


class CDPTimeout(BrowserError):
    """Raised when one CDP JSON-RPC command does not answer within its timeout."""

    def __init__(self, method: str, timeout: float) -> None:
        self.method = method
        self.timeout = timeout
        super().__init__("timeout", f"CDP command {method} timed out after {timeout:g}s.")


class CDPClient:
    """Async JSON-RPC client multiplexed over one browser WebSocket."""

    def __init__(self, ws: WSClient, *, on_disconnect: Callable[[], None] | None = None) -> None:
        self._ws = ws
        self._on_disconnect = on_disconnect
        self._disconnect_notified = False
        self._next_id = 1
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._handlers: dict[str, list[EventHandler]] = {}
        self._event_tasks: set[asyncio.Task[None]] = set()
        self._ordered_queue: asyncio.Queue[tuple[EventHandler, dict[str, Any], str | None]] = asyncio.Queue()
        self._event_worker_task: asyncio.Task[None] | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._keepalive_task: asyncio.Task[None] | None = None
        self._close_lock = asyncio.Lock()
        self._shutdown_task: asyncio.Task[None] | None = None
        self._closed = False
        self._browser_timeouts = 0

    @classmethod
    async def connect(
        cls,
        ws_url: str,
        *,
        open_timeout: float = 10.0,
        on_disconnect: Callable[[], None] | None = None,
    ) -> CDPClient:
        ws = await WSClient.connect(ws_url, open_timeout=open_timeout)
        client = cls(ws, on_disconnect=on_disconnect)
        client._start()
        return client

    def _start(self) -> None:
        self._reader_task = asyncio.create_task(self._reader(), name="cdp-reader")
        self._keepalive_task = asyncio.create_task(self._keepalive(), name="cdp-keepalive")
        self._event_worker_task = asyncio.create_task(self._event_worker(), name="cdp-events")

    @property
    def closed(self) -> bool:
        return self._closed

    async def aclose(self) -> None:
        """Close the connection cleanly without firing ``on_disconnect``; idempotent."""
        await self._shutdown(None, unexpected=False)

    async def _shutdown(self, reason: CDPConnectionClosed | None, *, unexpected: bool) -> None:
        notify = False
        async with self._close_lock:
            if self._shutdown_task is None:
                self._closed = True
                if unexpected and not self._disconnect_notified and self._on_disconnect is not None:
                    self._disconnect_notified = True
                    notify = True
                self._shutdown_task = asyncio.create_task(
                    self._run_shutdown(
                        reason or CDPConnectionClosed("CDP connection closed."),
                        caller=asyncio.current_task(),
                    ),
                    name="cdp-shutdown",
                )
            task = self._shutdown_task
        if notify and self._on_disconnect is not None:
            try:
                self._on_disconnect()
            except Exception:
                logger.exception("on_disconnect callback raised")
        if asyncio.current_task() is task:
            return
        await asyncio.shield(task)

    async def _run_shutdown(self, reason: CDPConnectionClosed, *, caller: asyncio.Task[Any] | None) -> None:
        await self._fail_all(reason)
        skip = {asyncio.current_task(), caller}
        tasks_to_stop: list[asyncio.Task[None]] = []
        for task in (self._reader_task, self._keepalive_task, self._event_worker_task):
            if task is not None and task not in skip:
                task.cancel()
                tasks_to_stop.append(task)
        for task in list(self._event_tasks):
            if task not in skip:
                task.cancel()
                tasks_to_stop.append(task)
        self._event_tasks.clear()
        with contextlib.suppress(Exception):
            await self._ws.aclose()
        if tasks_to_stop:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(asyncio.gather(*tasks_to_stop, return_exceptions=True), timeout=2.0)

    async def _fail_all(self, exc: CDPConnectionClosed) -> None:
        pending = list(self._pending.values())
        self._pending.clear()
        for future in pending:
            if not future.done():
                future.set_exception(exc)

    async def send(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        session_id: str | None = None,
        timeout: float = CDP_TIMEOUT,
        on_before_wire: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        if self._closed:
            raise CDPConnectionClosed("CDP connection is closed.")
        loop = asyncio.get_running_loop()
        msg_id = self._next_id
        self._next_id += 1
        future: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[msg_id] = future

        payload: dict[str, Any] = {"id": msg_id, "method": method, "params": params or {}}
        if session_id is not None:
            payload["sessionId"] = session_id
        if on_before_wire is not None:
            on_before_wire()
        try:
            await self._ws.send(json.dumps(payload, ensure_ascii=False))
        except CDPConnectionClosed as exc:
            self._pending.pop(msg_id, None)
            await self._shutdown(exc, unexpected=True)
            raise
        except BrowserError:
            self._pending.pop(msg_id, None)
            raise
        except asyncio.CancelledError:
            self._pending.pop(msg_id, None)
            raise
        except Exception as exc:
            self._pending.pop(msg_id, None)
            err = CDPConnectionClosed(f"CDP send failed: {exc}")
            await self._shutdown(err, unexpected=True)
            raise err from exc

        try:
            result = await asyncio.wait_for(future, timeout)
        except asyncio.CancelledError:
            self._pending.pop(msg_id, None)
            raise
        except TimeoutError:
            self._pending.pop(msg_id, None)
            if session_id is None:
                self._browser_timeouts += 1
                if self._browser_timeouts >= MAX_TIMEOUTS_BEFORE_RECYCLE:
                    logger.warning("Closing CDP after %d consecutive browser-level timeouts", self._browser_timeouts)
                    await self._shutdown(CDPConnectionClosed("Repeated browser-level CDP timeouts."), unexpected=True)
            raise CDPTimeout(method, timeout) from None

        if session_id is None:
            self._browser_timeouts = 0
        return result

    def on(self, method: str, handler: EventHandler) -> None:
        self._handlers.setdefault(method, []).append(handler)

    def off(self, method: str, handler: EventHandler) -> None:
        handlers = self._handlers.get(method)
        if not handlers:
            return
        with contextlib.suppress(ValueError):
            handlers.remove(handler)
        if not handlers:
            self._handlers.pop(method, None)

    def _dispatch_response(self, message: dict[str, Any]) -> None:
        msg_id = message.get("id")
        if not isinstance(msg_id, int) or isinstance(msg_id, bool):
            return
        future = self._pending.pop(msg_id, None)
        if future is None or future.done():
            return
        error = message.get("error")
        if error is not None:
            future.set_exception(_error_from_cdp(error))
            return
        result = message.get("result")
        future.set_result(result if isinstance(result, dict) else {})

    def _dispatch_event(self, message: dict[str, Any]) -> None:
        method = message.get("method")
        if not isinstance(method, str):
            return
        handlers = self._handlers.get(method)
        if not handlers:
            return
        params = message.get("params")
        if not isinstance(params, dict):
            params = {}
        session_id = message.get("sessionId")
        sid = session_id if isinstance(session_id, str) else None
        # A frame's start, commit, cancellation and removal form one stream.
        # Splitting it across tasks can resurrect a load after its final event.
        if method.startswith("Page.frame") or method in _ORDERED_EVENT_METHODS:
            for handler in list(handlers):
                self._ordered_queue.put_nowait((handler, params, sid))
            return
        for handler in list(handlers):
            task = asyncio.create_task(self._run_handler(handler, params, sid))
            self._event_tasks.add(task)
            task.add_done_callback(self._event_tasks.discard)

    async def _event_worker(self) -> None:
        while not self._closed:
            handler, params, sid = await self._ordered_queue.get()
            if self._closed:
                return
            await self._run_handler(handler, params, sid)

    async def _run_handler(self, handler: EventHandler, params: dict[str, Any], sid: str | None) -> None:
        try:
            await handler(params, sid)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("CDP event handler failed")

    async def _reader(self) -> None:
        try:
            while True:
                try:
                    raw = await self._ws.recv()
                except asyncio.CancelledError:
                    raise
                except FrameTooLarge as exc:
                    logger.warning("Oversized CDP frame drained (id=%s, size=%d)", exc.request_id, exc.size)
                    if exc.request_id is not None:
                        future = self._pending.pop(exc.request_id, None)
                        if future is not None and not future.done():
                            future.set_exception(exc)
                    continue
                except Exception as exc:  # noqa: BLE001 — any read failure is a disconnect
                    logger.debug("CDP reader error: %r", exc)
                    raw = None
                if raw is None:
                    await self._shutdown(CDPConnectionClosed("CDP connection lost."), unexpected=True)
                    return
                try:
                    message = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                if "id" in message:
                    self._dispatch_response(message)
                elif isinstance(message.get("method"), str):
                    self._dispatch_event(message)
        finally:
            if not self._closed:
                await self._shutdown(CDPConnectionClosed("CDP reader exited."), unexpected=True)

    async def _keepalive(self) -> None:
        while not self._closed:
            await asyncio.sleep(WS_PING_INTERVAL)
            if self._closed:
                return
            self._ws.pong_event.clear()
            try:
                await self._ws.ping()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 — failed ping means dead socket
                logger.debug("CDP keepalive ping failed: %r", exc)
                await self._shutdown(CDPConnectionClosed("CDP keepalive ping failed."), unexpected=True)
                return
            await asyncio.sleep(WS_PING_INTERVAL)
            if self._closed:
                return
            if not self._ws.pong_event.is_set():
                logger.warning("CDP connection half-open (no pong or data); closing")
                await self._shutdown(CDPConnectionClosed("CDP keepalive timed out."), unexpected=True)
                return


def _error_from_cdp(error: Any) -> BrowserError:
    if isinstance(error, dict):
        code = error.get("code")
        message = str(error.get("message") or error)
        return BrowserError("unavailable", f"CDP error {code}: {message}")
    return BrowserError("unavailable", f"CDP error: {error}")
