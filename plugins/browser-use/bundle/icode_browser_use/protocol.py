# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Browser Use v0.3 core protocol types (controlled read/write + receipt contract)."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

ErrorCode = Literal[
    "invalid_input",
    "policy_denied",
    "permission_denied",
    "not_found",
    "ambiguous",
    "stale_node",
    "doc_changed",
    "unavailable",
    "timeout",
    "cancelled",
    "protocol_error",
    "sandbox_error",
    "script_error",
    "call_limit_exceeded",
    "frame_too_large",
    "chrome_error",
    "dialog_open",
    "write_halted",
    "unsupported_capability",
]

DispatchState = Literal["not_sent", "acknowledged", "unknown"]
ReadbackState = Literal["matched", "mismatched", "unavailable"]
RunStatus = Literal["ok", "error", "interrupted"]


class BrowserError(Exception):
    """Structured error carrying a stable machine code."""

    def __init__(self, code: ErrorCode | str, message: str, *, cleanup_warning: str = "") -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.cleanup_warning = cleanup_warning


@dataclass(frozen=True, slots=True)
class TabSummary:
    tab_id: str
    url: str
    title: str
    active: bool = False
    doc_epoch: int = 1


@dataclass(frozen=True, slots=True)
class SnapshotItem:
    tag: str
    id: str = ""
    classes: tuple[str, ...] = ()
    role: str = ""
    name: str = ""
    data_attrs: dict[str, str] = field(default_factory=dict)
    text: str = ""
    disabled: bool = False
    checked: bool | None = None


@dataclass(frozen=True, slots=True)
class SnapshotResult:
    url: str
    title: str
    complete: bool
    has_frames: bool
    has_shadow_roots: bool
    items: tuple[SnapshotItem, ...]


@dataclass(frozen=True, slots=True)
class ActionRecord:
    seq: int
    op: str
    dispatch: DispatchState
    readback: ReadbackState = "unavailable"
    run_id: str = ""
    tab_id: str = ""
    phase: str = ""
    reason: str = ""
    instance_gen: int = 0


@dataclass(frozen=True, slots=True)
class ScreenshotOutcome:
    path: str
    data: bytes
    width: int
    height: int
    mime_type: str = "image/png"


@dataclass(frozen=True, slots=True)
class RunReceipt:
    run: str
    tab: str
    status: RunStatus
    stop_reason: str
    actions: tuple[ActionRecord, ...]
    script_result: Any
    partial: bool
    calls_used: int
    next: str
    screenshots: tuple[ScreenshotOutcome, ...] = ()


@dataclass(frozen=True, slots=True)
class BrowserStateCache:
    """Read-only cache projected into ``browser_state`` (never triggers CDP)."""

    open_tabs: tuple[TabSummary, ...] = ()
    pending_dialog: str | None = None
    unknown_actions: tuple[ActionRecord, ...] = ()
    cleanup_warning: str = ""
    running: bool = False
    close_unconfirmed: bool = False
    browser_open: bool = False


class BrowserDriver(Protocol):
    """Browser Use v0.3 driver contract implemented by ``ChromeDriver`` and test fakes."""

    @property
    def is_open(self) -> bool: ...

    @property
    def is_tainted(self) -> bool: ...

    @property
    def exit_confirmed(self) -> bool: ...

    def peek_state(self) -> BrowserStateCache: ...

    async def start(self) -> None: ...

    async def open_tab(self, url: str, *, tab_id: str | None = None) -> TabSummary: ...

    async def list_tabs(self) -> list[TabSummary]: ...

    async def tab_info(self, tab_id: str) -> TabSummary: ...

    async def read_tab_title(self, tab_id: str) -> str: ...

    async def snapshot(self, tab_id: str, *, limit: int = 80, root_css: str | None = None) -> dict[str, Any]: ...

    async def eval_dom_op(
        self,
        tab_id: str,
        *,
        run_id: str,
        doc_epoch: int,
        op: str,
        payload: dict[str, Any],
    ) -> dict[str, Any]: ...

    async def screenshot(self, tab_id: str) -> ScreenshotOutcome: ...

    async def wait_for(
        self,
        tab_id: str,
        *,
        css: str,
        state: str = "visible",
        timeout_s: float = 5.0,
        expected_doc_epoch: int | None = None,
    ) -> bool: ...

    async def get_dialog(self, tab_id: str) -> dict[str, Any] | None: ...

    async def click_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]: ...

    async def fill_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, text: str, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]: ...

    async def select_node_value(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, value: str, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]: ...

    async def press_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, key: str, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]: ...

    async def scroll_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]: ...

    async def respond_dialog(
        self, tab_id: str, *, accept: bool, prompt_text: str | None, seq: int, run_id: str
    ) -> tuple[ActionRecord, dict[str, Any]]: ...

    async def close_tab(self, tab_id: str, *, seq: int, run_id: str) -> tuple[ActionRecord, dict[str, Any]]: ...

    async def release_input_if_pressed(self) -> bool: ...

    def record_unknown_action(self, record: ActionRecord) -> None: ...

    def bind_owner_ledger(
        self,
        on_unknown: Callable[[ActionRecord], None],
        instance_gen: int,
    ) -> None: ...

    async def close(self, *, deadline: float | None = None) -> None: ...

    def terminate_sync(self) -> None: ...
