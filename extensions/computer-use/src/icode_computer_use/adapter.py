# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Thin ``chrys.extensions`` binding: 7 strongly-typed desktop tools + 1 context routed through ONE gate.

This is the ONLY module importing ``chrys``. Every tool validates its arguments, then calls ``_gate``,
which runs owner policy, app/input policy, singleton desktop registry + lease, egress rendering bounded
by ``max_tokens``, and the single ``ComputerError`` -> ``ToolError`` mapping.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated

from chrys.extensions import Extension, ToolContext, ToolError, TurnContext

from . import protocol as p
from .egress import (
    render_action_outcome,
    render_app_list,
    render_clipboard_outcome,
    render_observe_outcome,
    render_turn_context,
    sanitize_error,
)
from .policy import (
    TOOL_SPECS,
    ComputerConfig,
    Owner,
    check_app_allowed,
    check_steps_policy,
    resolve_owner,
)
from .runtime import DriverFactory, registry
from .screenshots import save_screenshot

extension = Extension()


def configure_driver_factory(factory: DriverFactory, config: ComputerConfig | None = None) -> None:
    registry.configure(factory=factory, config=config)


def reset_runtime_for_testing() -> None:
    from .runtime import _default_driver_factory

    registry.terminate_all_sync()
    registry.configure(factory=_default_driver_factory, config=ComputerConfig.from_env())


@contextmanager
def _tool_errors() -> Generator[None]:
    """Single place a ``ComputerError`` becomes a sanitized ``ToolError`` the model reads."""
    try:
        yield
    except p.ComputerError as exc:
        raise ToolError(sanitize_error(exc.message), code=exc.code) from exc


def _owner(ctx: ToolContext) -> Owner:
    return resolve_owner(ctx.session_id, ctx.invocation_type, ctx.invocation_id, registry.config)


def _tool[F: Callable[..., Awaitable[str]]](name: str) -> Callable[[F], F]:
    spec = TOOL_SPECS[name]
    return extension.tool(name=name, requires_approval=spec.requires_approval, max_result_tokens=spec.max_tokens)


async def _gate[T](
    ctx: ToolContext,
    name: str,
    op: Callable[[p.ComputerDriver], Awaitable[T]],
    render: Callable[[T, int], str],
    *,
    release_inputs_after: bool = False,
) -> str:
    spec = TOOL_SPECS[name]
    with _tool_errors():
        owner = _owner(ctx)

        async def _run(driver: p.ComputerDriver) -> str:
            return render(await op(driver), spec.max_tokens)

        return await registry.run(
            owner,
            _run,
            lazy_start=spec.lazy_start,
            release_inputs_after=release_inputs_after,
        )


@extension.context(name="computer_state")
async def computer_state(ctx: TurnContext) -> str | None:
    try:
        owner = _owner(ctx)
    except p.ComputerError:
        return None
    return render_turn_context(registry.peek_state(owner.key))


@_tool("computer_list_apps")
async def computer_list_apps(ctx: ToolContext) -> str:
    """List running desktop applications and visible top-level windows with pid, window_id, bounds, and elevation flags."""
    return await _gate(ctx, "computer_list_apps", lambda d: d.list_apps(), render_app_list)


@_tool("computer_observe")
async def computer_observe(
    ctx: ToolContext,
    mode: Annotated[
        p.ObserveMode,
        "'both' (default) for screenshot + UI tree, 'ui_tree' (use when view_image is unavailable), or 'screenshot'",
    ] = "both",
    app_id: Annotated[str, "Optional app_id or process name to scope the UI tree snapshot"] = "",
    window_id: Annotated[str, "Optional window_id from computer_list_apps to scope observation"] = "",
    max_depth: Annotated[int, "Maximum semantic UI accessibility tree depth (1-24)"] = p.DEFAULT_MAX_DEPTH,
    max_elements: Annotated[
        int, "Maximum interactive UI elements returned in [VIEW] (10-300)"
    ] = p.DEFAULT_MAX_ELEMENTS,
    max_chars: Annotated[int, "Maximum output characters (400-12000)"] = p.DEFAULT_VIEW_CHARS,
) -> str:
    """Observe the desktop: capture a compact UI accessibility tree ([VIEW] refs with screen coords) and/or a saved screenshot.

    Reuse [VIEW] already returned by computer_app/computer_act when sufficient; only capture screenshots when view_image is available (never call read_file on PNG files).
    """
    with _tool_errors():
        request = p.validate_observe_request(mode, app_id, window_id, max_depth, max_elements, max_chars)
        if request.app_id:
            check_app_allowed(request.app_id, registry.config)

    session_dir = ctx.session_data_dir

    async def _observe(driver: p.ComputerDriver) -> tuple[p.ObserveOutcome, Path | None, str]:
        outcome = await driver.observe(request)
        if outcome.screenshot is None:
            return outcome, None, ""
        directory = session_dir / "screenshots" if session_dir is not None else ctx.data_dir / "screenshots"
        keep = registry.config.screenshot_keep
        saved = await save_screenshot(directory, outcome.screenshot, keep=keep)
        rel = f"screenshots/{saved.name}" if session_dir is not None else ""
        return outcome, saved, rel

    def _render(result: tuple[p.ObserveOutcome, Path | None, str], max_tokens: int) -> str:
        outcome, saved, rel = result
        return render_observe_outcome(outcome, max_tokens, screenshot_path=saved, session_rel_path=rel)

    return await _gate(ctx, "computer_observe", _observe, _render)


@_tool("computer_act")
async def computer_act(
    ctx: ToolContext,
    steps: Annotated[
        list[p.ActionStep],
        "1-8 ordered desktop steps. Prefer UI refs from [VIEW] (e.g. ref='e12') over raw (x, y) coordinates. "
        "Supported op: click, double_click, right_click, move, drag, scroll, type, key, press, hotkey, wait, wait_text, focus. "
        "'focus' automatically restores minimized windows; 'wait_text' polls the window UI tree for substring text (up to timeout_ms). "
        "Stops immediately on human_takeover, elevated_target, occluded, dialog_opened, or step_failed without losing earlier progress.",
    ],
) -> str:
    """Execute 1-8 desktop actions in a micro-batch (e.g. click + type + press Return + wait) with HID takeover detection, UIPI checks, automatic key release, and refreshed [VIEW]."""
    with _tool_errors():
        validated = p.validate_steps(steps)
        check_steps_policy(validated, registry.config)
    block_sys = registry.config.block_system_input
    return await _gate(
        ctx,
        "computer_act",
        lambda d: d.act(validated, block_system_input=block_sys),
        render_action_outcome,
        release_inputs_after=True,
    )


@_tool("computer_app")
async def computer_app(
    ctx: ToolContext,
    action: Annotated[p.AppAction, "Window/app action: open, focus, close, minimize, maximize, or restore"],
    app_id: Annotated[str, "Application identifier or executable name (e.g. 'notepad')"] = "",
    window_id: Annotated[str, "Window id from computer_list_apps or [STATE]"] = "",
    app_name: Annotated[str, "Optional display name or command when action='open'"] = "",
) -> str:
    """Open, focus, minimize, maximize, restore, or close a desktop application window."""
    with _tool_errors():
        if action not in {"open", "focus", "close", "minimize", "maximize", "restore"}:
            raise p.ComputerError("bad_request", f"Invalid app action {action!r}.")
        clean_app = app_id.strip()
        clean_win = window_id.strip()
        clean_name = app_name.strip()
        if action == "open" and not (clean_app or clean_name):
            raise p.ComputerError("bad_request", "app_id or app_name is required when action='open'.")
        if action != "open" and not (clean_app or clean_win or clean_name):
            raise p.ComputerError("bad_request", f"app_id, window_id, or app_name is required for action={action!r}.")
        check_app_allowed(clean_app or clean_name, registry.config)
    return await _gate(
        ctx,
        "computer_app",
        lambda d: d.app(action=action, app_id=clean_app, window_id=clean_win, app_name=clean_name),
        render_action_outcome,
    )


@_tool("computer_clipboard")
async def computer_clipboard(
    ctx: ToolContext,
    action: Annotated[p.ClipboardAction, "'read' to inspect clipboard text, or 'write' to set clipboard text"],
    text: Annotated[str, "Text to write to the clipboard when action='write'"] = "",
) -> str:
    """Explicitly read or write the desktop text clipboard."""
    with _tool_errors():
        if action not in {"read", "write"}:
            raise p.ComputerError("bad_request", f"Invalid clipboard action {action!r}; use 'read' or 'write'.")
        if action == "write" and len(text) > p.MAX_CLIPBOARD_CHARS:
            raise p.ComputerError("bad_request", f"Clipboard write text exceeds {p.MAX_CLIPBOARD_CHARS} characters.")
    return await _gate(
        ctx,
        "computer_clipboard",
        lambda d: d.clipboard(action=action, text=text),
        render_clipboard_outcome,
    )


@_tool("computer_wait")
async def computer_wait(
    ctx: ToolContext,
    until: Annotated[p.WaitUntil, "Wait condition: 'delay', 'window', or 'text'"] = "delay",
    app_id: Annotated[str, "Target app_id when until='window'"] = "",
    window_id: Annotated[str, "Target window_id when until='window'"] = "",
    text: Annotated[str, "Substring to wait for in UI tree when until='text'"] = "",
    timeout_ms: Annotated[int, "Wait timeout in milliseconds (100-15000)"] = p.DEFAULT_WAIT_TIMEOUT_MS,
) -> str:
    """Wait for a bounded delay, window appearance, or UI text, then return refreshed [STATE] + [VIEW]."""
    with _tool_errors():
        request = p.validate_wait_request(until, app_id, window_id, text, timeout_ms)
        if request.app_id:
            check_app_allowed(request.app_id, registry.config)
    return await _gate(ctx, "computer_wait", lambda d: d.wait(request), render_action_outcome)


@_tool("computer_close")
async def computer_close(ctx: ToolContext) -> str:
    """Release held inputs, drop the desktop lease, and close the current caller's native desktop helper."""
    with _tool_errors():
        closed = await registry.close(_owner(ctx).key)
    return "Desktop helper closed." if closed else "No running desktop helper to close."
