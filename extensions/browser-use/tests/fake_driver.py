# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""In-memory ``BrowserDriver`` reference double shared by the contract and conformance tests."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Sequence
from typing import Any

from icode_browser_use.policy import OwnerKey
from icode_browser_use.protocol import (
    ActionOutcome,
    BrowserError,
    GotoAction,
    NormalizedStep,
    PageState,
    QueryOutcome,
    QueryRequest,
    ReadOutcome,
    ReadRequest,
    ScreenshotOutcome,
    StepReport,
    TabAction,
    TabInfo,
    ViewBaseline,
    ViewElement,
)


class FakeDriver:
    """Behaves like a real driver where the Port contract says so: ``close()`` fails pending calls promptly,
    step failures after dispatch become ``StepReport``s, and a death is pushed through ``on_disconnect``.
    Gates and error slots let tests hold or fail individual calls."""

    def __init__(self, key: OwnerKey = ("fake", "session", "")) -> None:
        self.key = key
        self._open = False
        self._loop: asyncio.AbstractEventLoop | None = None
        self._closed = asyncio.Event()
        self.state = PageState(url="about:blank", title="")
        self.calls: list[tuple[str, Any]] = []
        self.in_flight = 0
        self.max_in_flight = 0
        self.act_delay = 0.0
        self.act_started = asyncio.Event()
        self.act_gate: asyncio.Event | None = None
        self.start_started = asyncio.Event()
        self.start_gate: asyncio.Event | None = None
        self.start_error: Exception | None = None
        self.partial_acquired = False
        self.close_started = asyncio.Event()
        self.close_gate: asyncio.Event | None = None
        self.close_errors: list[Exception] = []
        self.on_disconnect: Callable[[], None] | None = None
        self.next_error: Exception | None = None
        self.terminated_sync = 0
        self.closed_async = 0
        self.started_async = 0
        self.next_outcome: ActionOutcome | None = None
        self.next_read: ReadOutcome | None = None
        self.next_query: QueryOutcome | None = None

    @property
    def is_open(self) -> bool:
        return self._open

    def peek_state(self) -> PageState | None:
        return self.state if self._open else None

    async def _hold(self, gate: asyncio.Event | None) -> None:
        """Wait on *gate* like a pending CDP call: a concurrent ``close()`` makes it fail promptly."""
        if gate is None:
            return
        waiter = asyncio.ensure_future(gate.wait())
        closer = asyncio.ensure_future(self._closed.wait())
        try:
            await asyncio.wait({waiter, closer}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            waiter.cancel()
            closer.cancel()
        if not gate.is_set():
            raise BrowserError("unavailable", "Browser closed during the operation.")

    async def start(self, *, on_disconnect: Callable[[], None] | None = None) -> None:
        self._loop = asyncio.get_running_loop()
        self.started_async += 1
        self.on_disconnect = on_disconnect
        self.partial_acquired = True
        self.start_started.set()
        await self._hold(self.start_gate)
        if self.start_error is not None:
            err = self.start_error
            self.start_error = None
            raise err
        if not self._closed.is_set():
            self._open = True

    def trigger_disconnect(self) -> None:
        self._open = False
        self._closed.set()
        if self.on_disconnect is not None:
            self.on_disconnect()

    async def _enter(self) -> None:
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        if self.next_error is not None:
            err = self.next_error
            self.next_error = None
            raise err

    def _page_text(self) -> str:
        return " ".join([self.state.title, *self.state.headings, *(el.name for el in self.state.elements)])

    async def goto(self, *, url: str = "", action: GotoAction = "goto") -> ActionOutcome:
        await self._enter()
        try:
            self.calls.append(("goto", (action, url)))
            if action == "goto":
                self.state = PageState(
                    url=url,
                    title="Demo Page",
                    tabs=(TabInfo("t1", "Demo Page", url, active=True),),
                    elements=(
                        ViewElement("e1", "textbox", "Email", region="Sign In"),
                        ViewElement("e2", "button", "Continue", region="Sign In"),
                    ),
                    baseline=ViewBaseline(),
                    headings=("Sign In",),
                )
            return self.next_outcome or ActionOutcome(state=self.state)
        finally:
            self.in_flight -= 1

    async def act(self, steps: Sequence[NormalizedStep]) -> ActionOutcome:
        await self._enter()
        try:
            self.calls.append(("act", tuple(steps)))
            self.act_started.set()
            await self._hold(self.act_gate)
            if self.act_delay > 0:
                await asyncio.sleep(self.act_delay)
            if self.next_outcome is not None:
                out = self.next_outcome
                self.next_outcome = None
                self.state = out.state
                return out
            reports: list[StepReport] = []
            for index, step in enumerate(steps, 1):
                if step.op == "wait" and step.until == "text" and step.value not in self._page_text():
                    try:
                        await asyncio.wait_for(self._closed.wait(), step.timeout_ms / 1000)
                    except TimeoutError:
                        reports.append(StepReport(index, step.op, "error", step.value, "timeout"))
                        return ActionOutcome(state=self.state, steps=tuple(reports), stop_reason="step_failed")
                    raise BrowserError("unavailable", "Browser closed during the operation.")
                reports.append(StepReport(index, step.op, "ok", step.ref or step.selector))
            return ActionOutcome(state=self.state, steps=tuple(reports))
        finally:
            self.in_flight -= 1

    async def read(self, request: ReadRequest) -> ReadOutcome:
        await self._enter()
        try:
            self.calls.append(("read", request))
            if self.next_read is not None:
                out = self.next_read
                self.next_read = None
                return out
            if request.mode == "text":
                return ReadOutcome(
                    state=self.state,
                    mode="text",
                    text="Visible body text",
                    total_chars=17,
                    offset=request.offset,
                    max_chars=request.max_chars,
                )
            return ReadOutcome(state=self.state, mode="snapshot", max_chars=request.max_chars)
        finally:
            self.in_flight -= 1

    async def query(self, request: QueryRequest) -> QueryOutcome:
        await self._enter()
        try:
            self.calls.append(("query", request))
            if self.next_query is not None:
                out = self.next_query
                self.next_query = None
                return out
            return QueryOutcome(
                url=self.state.url,
                selector=request.selector,
                total_matched=1,
                offset=request.offset,
                items=({"index": 0, "title": "Item A", "url": "https://user:pass@shop.test/p?token=abc&id=7"},),
            )
        finally:
            self.in_flight -= 1

    async def tabs(self, *, action: TabAction, tab_id: str = "", url: str = "") -> ActionOutcome:
        await self._enter()
        try:
            self.calls.append(("tabs", (action, tab_id, url)))
            if action == "new" and url:
                self.state = PageState(
                    url=url,
                    title="New Tab",
                    tabs=(*self.state.tabs, TabInfo(f"t{len(self.state.tabs) + 1}", "New Tab", url, active=True)),
                )
            return self.next_outcome or ActionOutcome(state=self.state)
        finally:
            self.in_flight -= 1

    async def dialog(self, *, accept: bool, prompt_text: str = "") -> ActionOutcome:
        await self._enter()
        try:
            self.calls.append(("dialog", (accept, prompt_text)))
            return self.next_outcome or ActionOutcome(state=self.state)
        finally:
            self.in_flight -= 1

    async def screenshot(self, *, ref: str = "", full_page: bool = False) -> ScreenshotOutcome:
        await self._enter()
        try:
            self.calls.append(("screenshot", (ref, full_page)))
            return ScreenshotOutcome(data=b"\x89PNG\r\n\x1a\nfake", mime_type="image/png", width=800, height=600)
        finally:
            self.in_flight -= 1

    async def close(self) -> None:
        self.closed_async += 1
        self._closed.set()
        self.close_started.set()
        if self.close_gate is not None:
            await self.close_gate.wait()
        if self.close_errors:
            raise self.close_errors.pop(0)
        self._open = False
        self.partial_acquired = False

    def terminate_sync(self) -> None:
        self.terminated_sync += 1
        if not self._closed.is_set():
            loop = self._loop
            if loop is None or loop.is_closed():
                self._closed.set()
            else:
                try:
                    running = asyncio.get_running_loop()
                except RuntimeError:
                    running = None
                if running is loop:
                    self._closed.set()
                else:
                    loop.call_soon_threadsafe(self._closed.set)
        self._open = False
        self.partial_acquired = False
