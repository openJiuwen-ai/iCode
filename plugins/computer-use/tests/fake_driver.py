# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Deterministic in-memory ``FakeDriver`` implementing ``ComputerDriver`` for contract & lifecycle tests."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Sequence
from dataclasses import replace

from icode_computer_use.protocol import (
    ActionOutcome,
    AppAction,
    AppListOutcome,
    Bounds,
    ClipboardAction,
    ClipboardOutcome,
    ComputerError,
    DesktopState,
    DisplayInfo,
    NormalizedStep,
    ObserveOutcome,
    ObserveRequest,
    ScreenshotOutcome,
    ShutdownReport,
    StepReport,
    UiElement,
    WaitRequest,
    WindowInfo,
)

# Minimal valid 1x1 PNG bytes for deterministic screenshot tests.
MINI_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00"
    b"\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc`\x00\x00\x00\x02\x00\x01H\xaf\xa4q\x00\x00\x00\x00IEND\xaeB`\x82"
)


class FakeDriver:
    def __init__(
        self,
        *,
        start_delay: float = 0.0,
        close_delay: float = 0.0,
        fail_close: bool = False,
        refuse_terminate: bool = False,
        simulate_takeover_on_step: int | None = None,
        simulate_elevated_window: bool = False,
        simulate_occluded_ref: str = "",
    ) -> None:
        self._start_delay = start_delay
        self._close_delay = close_delay
        self._fail_close = fail_close
        self._refuse_terminate = refuse_terminate
        self._takeover_step = simulate_takeover_on_step
        self._elevated = simulate_elevated_window
        self._occluded_ref = simulate_occluded_ref

        self._open = False
        self._forced = False
        self._on_disconnect: Callable[[], None] | None = None
        self._inflight: set[asyncio.Task[object]] = set()
        self.clipboard_text = "initial clipboard"
        self.release_calls = 0
        self.close_calls = 0
        self.terminate_calls = 0
        self.act_calls: list[tuple[tuple[NormalizedStep, ...], bool]] = []
        self.act_require_full_refresh: list[bool] = []

        self._win = WindowInfo(
            window_id="w:1001",
            app_id="demo_app",
            pid=4242,
            title="Demo App",
            process_name="demo_app.exe",
            process_create_time=999999,
            bounds=Bounds(100, 100, 800, 600),
            is_active=True,
            is_elevated=simulate_elevated_window,
        )
        self._elements: list[UiElement] = [
            UiElement(
                ref="e1",
                role="edit",
                name="Name Input",
                value="",
                bounds=Bounds(140, 160, 200, 28),
                window_id="w:1001",
                patterns=("value",),
            ),
            UiElement(
                ref="e2",
                role="button",
                name="Submit",
                bounds=Bounds(140, 210, 100, 32),
                window_id="w:1001",
                patterns=("invoke",),
            ),
        ]
        self._state = DesktopState(
            platform="windows",
            capabilities=("continuous_capture",),
            display=DisplayInfo(1920, 1080, 1.0, 0, 0, 1920, 1080),
            active_window=self._win,
            windows=(self._win,),
            elements=tuple(self._elements),
            permission_ok=True,
        )

    @property
    def is_open(self) -> bool:
        return self._open

    @property
    def is_connected(self) -> bool:
        return self._open

    def peek_state(self) -> DesktopState | None:
        return self._state if self._open else None

    def peek_shutdown(self) -> ShutdownReport:
        return ShutdownReport(forced=self._forced)

    def trigger_disconnect(self) -> None:
        self._open = False
        for task in list(self._inflight):
            task.cancel()
        if self._on_disconnect is not None:
            cb = self._on_disconnect
            self._on_disconnect = None
            cb()

    async def _track[T](self, coro: asyncio.Future[T] | object) -> T:
        task = asyncio.ensure_future(coro)  # type: ignore[arg-type]
        self._inflight.add(task)
        try:
            return await task
        finally:
            self._inflight.discard(task)

    async def start(self, *, on_disconnect: Callable[[], None] | None = None) -> None:
        self._on_disconnect = on_disconnect
        self._forced = False
        if self._start_delay > 0:
            await self._track(asyncio.sleep(self._start_delay))
        self._open = True

    def _require_open(self) -> None:
        if not self._open:
            raise ComputerError("unavailable", "FakeDriver is closed.")

    async def list_apps(self) -> AppListOutcome:
        self._require_open()
        return AppListOutcome(state=self._state, windows=self._state.windows)

    async def observe(self, request: ObserveRequest) -> ObserveOutcome:
        self._require_open()
        shot = (
            ScreenshotOutcome(data=MINI_PNG, mime_type="image/png", width=1, height=1, scale_factor=1.0)
            if request.mode != "ui_tree"
            else None
        )
        return ObserveOutcome(state=self._state, mode=request.mode, screenshot=shot, max_chars=request.max_chars)

    async def act(
        self,
        steps: Sequence[NormalizedStep],
        *,
        block_system_input: bool = False,
        track_refs: tuple[str, ...] = (),
        require_full_refresh: bool = False,
    ) -> ActionOutcome:
        self._require_open()
        self.act_calls.append((tuple(steps), block_system_input))
        self.act_require_full_refresh.append(require_full_refresh)
        reports: list[StepReport] = []
        stop_reason = ""
        warning = ""
        for idx, step in enumerate(steps, 1):
            if self._takeover_step == idx:
                reports.append(
                    StepReport(
                        idx, step.op, "stopped", detail="Human mouse movement detected", error_code="human_takeover"
                    )
                )
                stop_reason = "human_takeover"
                warning = "Yielded desktop control to user."
                break
            if self._elevated:
                reports.append(
                    StepReport(idx, step.op, "error", detail="Window is elevated", error_code="elevated_target")
                )
                stop_reason = "elevated_target"
                break
            if step.ref and step.ref == self._occluded_ref:
                reports.append(
                    StepReport(idx, step.op, "error", target=step.ref, detail="Target occluded", error_code="occluded")
                )
                stop_reason = "occluded"
                break
            if step.op == "wait":
                await self._track(asyncio.sleep(step.timeout_ms / 1000.0))
            if step.op == "wait_text":
                needle = step.text.lower()
                found = any(needle in e.name.lower() or needle in e.value.lower() for e in self._elements)
                if not found:
                    reports.append(
                        StepReport(
                            idx,
                            step.op,
                            "error",
                            target=step.text,
                            detail=f"Text {step.text!r} not found within {step.timeout_ms}ms",
                            error_code="timeout",
                        )
                    )
                    stop_reason = "step_failed"
                    break
            if step.ref and step.ref not in {e.ref for e in self._elements}:
                reports.append(
                    StepReport(idx, step.op, "error", target=step.ref, detail="Unknown ref", error_code="stale_ref")
                )
                stop_reason = "step_failed"
                break
            if step.op == "type" and step.ref == "e1":
                self._elements[0] = replace(self._elements[0], value=step.text, changed=True)
                self._state = replace(self._state, elements=tuple(self._elements))
            reports.append(StepReport(idx, step.op, "ok", target=step.ref or step.key))
        return ActionOutcome(
            state=self._state,
            steps=tuple(reports),
            stop_reason=stop_reason,  # type: ignore[arg-type]
            warning=warning,
            total_steps=len(steps),
        )

    async def app(
        self,
        *,
        action: AppAction,
        app_id: str = "",
        window_id: str = "",
        app_name: str = "",
    ) -> ActionOutcome:
        self._require_open()
        if self._elevated and action != "open":
            raise ComputerError("elevated_target", "Window is elevated.")
        return ActionOutcome(state=self._state, warning=f"app:{action}:{app_id or window_id or app_name}")

    async def clipboard(self, *, action: ClipboardAction, text: str = "") -> ClipboardOutcome:
        self._require_open()
        if action == "write":
            self.clipboard_text = text
            return ClipboardOutcome(action="write", text=text)
        return ClipboardOutcome(action="read", text=self.clipboard_text)

    async def wait(self, request: WaitRequest) -> ActionOutcome:
        self._require_open()
        await self._track(asyncio.sleep(min(request.timeout_ms, 50) / 1000.0))
        return ActionOutcome(state=self._state)

    async def release_held_inputs(self) -> None:
        self.release_calls += 1

    async def close(self) -> None:
        self.close_calls += 1
        self.release_calls += 1
        for task in list(self._inflight):
            task.cancel()
        if self._close_delay > 0:
            await asyncio.sleep(self._close_delay)
        if self._fail_close:
            raise RuntimeError("Simulated graceful close failure")
        self._open = False

    def finalize_exit(self) -> None: ...

    def terminate_sync(self) -> None:
        self.terminate_calls += 1
        for task in list(self._inflight):
            task.cancel()
        if self._open and not self._refuse_terminate:
            self._open = False
            self._forced = True
