# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Thin ``chrys.extensions`` binding: 7 strongly-typed desktop tools + 1 context routed through ONE gate.

This is the ONLY module importing ``chrys``. Every tool validates its arguments, then calls ``_gate``,
which runs owner policy, app/input policy, singleton desktop registry + lease, egress rendering bounded
by ``max_tokens``, and the single ``ComputerError`` -> ``ToolError`` mapping.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Awaitable, Callable, Generator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Annotated

from chrys.extensions import Extension, ImageData, ToolContext, ToolError, ToolOutput, TurnContext

from . import protocol as p
from .egress import (
    TAKEOVER_HINT,
    render_action_outcome,
    render_app_list,
    render_clipboard_outcome,
    render_observe_outcome,
    render_screenshot,
    render_timing,
    render_turn_context,
    sanitize_error,
)
from .policy import (
    TOOL_SPECS,
    ComputerConfig,
    Owner,
    OwnerKey,
    check_app_allowed,
    check_steps_policy,
    resolve_owner,
)
from .runtime import DriverFactory, registry
from .screenshots import save_screenshot
from .shutdown import OperationTimeoutError
from .stages import prepare_actions
from .verification import validate_expectations, verify_outcome

extension = Extension()
_UNKNOWN_EFFECTS_PREFIX = "Effects may be unknown. Inspect before continuing. Never replay. "


class _DesktopRuntime:
    """The host owns this conversation's lifetime. The registry owns process exit and lease release."""

    def __init__(self) -> None:
        self.owners: set[OwnerKey] = set()

    async def aclose(self) -> None:
        first_err: Exception | None = None
        while self.owners:
            try:
                await registry.close(self.owners.pop(), caller_visible=False)
            except Exception as exc:  # noqa: BLE001
                if first_err is None:
                    first_err = exc
        if first_err is not None:
            raise first_err


@extension.runtime
async def desktop_runtime(ctx: ToolContext) -> _DesktopRuntime:
    return _DesktopRuntime()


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
        if exc.code == "human_takeover":
            message = TAKEOVER_HINT
        else:
            message = exc.message
            if exc.cleanup_warning and message.endswith(exc.cleanup_warning):
                message = message[: -len(exc.cleanup_warning)].rstrip()
        raise ToolError(sanitize_error(message, warning=exc.cleanup_warning), code=exc.code) from exc


def _owner(ctx: ToolContext) -> Owner:
    helper = str(ctx.inputs.get("helper") or "")
    if ctx.binding_id is not None and (not Path(helper).is_absolute() or Path(helper).suffix.lower() != ".exe"):
        raise p.ComputerError("unavailable", "Bind the absolute path to the trusted Windows helper executable.")
    return resolve_owner(
        ctx.session_id,
        ctx.invocation_type,
        ctx.invocation_id,
        registry.config,
        binding_id=ctx.binding_id,
        helper_path=helper,
    )


def _inline(ctx: ToolContext, shot: p.ScreenshotOutcome | None) -> ImageData | None:
    # Keep the saved path usable if the image exceeds the host attachment limits.
    if (
        ctx.settings.get("inline_screenshots") is True
        and "vision" in ctx.model_capabilities
        and shot is not None
        and 0 < len(shot.data) <= 8 * 1024 * 1024
        and shot.width * shot.height <= 80_000_000
    ):
        return ImageData(shot.data, shot.mime_type)
    return None


def _tool[F: Callable[..., Awaitable[str | ToolOutput]]](name: str) -> Callable[[F], F]:
    spec = TOOL_SPECS[name]
    return extension.tool(name=name, requires_approval=spec.requires_approval, max_result_tokens=spec.max_tokens)


async def _gate[T](
    ctx: ToolContext,
    name: str,
    op: Callable[[p.ComputerDriver], Awaitable[T]],
    render: Callable[[T, int], str],
    *,
    release_inputs_after: bool = False,
    sends_input: bool = False,
) -> str:
    spec = TOOL_SPECS[name]
    with _tool_errors():
        owner = _owner(ctx)
        if isinstance(ctx.runtime, _DesktopRuntime):
            ctx.runtime.owners.add(owner.key)
        started = time.monotonic()

        async def _run(driver: p.ComputerDriver) -> tuple[T, float]:
            first = registry.invocation_start(owner.key, ctx.invocation_id, started)
            result = await op(driver)
            if isinstance(result, p.ActionOutcome) and result.yielded_control:
                registry.yield_input(owner.key, ctx.invocation_id)
            return result, first

        try:
            result, first = await registry.run(
                owner,
                _run,
                lazy_start=spec.lazy_start,
                release_inputs_after=release_inputs_after,
                requires_control=sends_input or name == "computer_wait",
                invocation_id=ctx.invocation_id,
            )
        except p.ComputerError as exc:
            if sends_input and exc.code in {"timeout", "unavailable"}:
                if isinstance(exc, OperationTimeoutError):
                    raise OperationTimeoutError(
                        _UNKNOWN_EFFECTS_PREFIX + exc.message,
                        cleanup_warning=exc.cleanup_warning,
                        outcome=exc.outcome,
                    ) from exc
                raise p.ComputerError(
                    exc.code,
                    _UNKNOWN_EFFECTS_PREFIX + exc.message,
                    cleanup_warning=exc.cleanup_warning,
                ) from exc
            raise
        if isinstance(result, p.ActionOutcome) and (failed := result.preflight_failure) and failed.error_code:
            detail = f"{failed.op} rejected. {failed.detail} Observe before retrying."
            warnings = [w for w in dict.fromkeys((result.warning, result.cleanup_warning)) if w and w not in detail]
            reserved = " ".join(warnings)
            if reserved:
                detail = f"{detail} {reserved}"
            raise p.ComputerError(failed.error_code, detail, cleanup_warning=reserved)
        if name == "computer_clipboard":
            return render(result, spec.max_tokens)
        text = render(result, spec.max_tokens - 40)
        now = time.monotonic()
        return render_timing(
            text, round((now - started) * 1000), round((now - first) * 1000), time.strftime("%Y-%m-%dT%H:%M:%S%z")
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


_NO_REGION: list[int] = []


@_tool("computer_observe")
async def computer_observe(
    ctx: ToolContext,
    mode: Annotated[
        p.ObserveMode,
        "'both' (default) for screenshot + UI tree, 'ui_tree' (prefer for native forms), or 'screenshot'",
    ] = "both",
    app_id: Annotated[str, "Optional app_id or process name to scope the UI tree snapshot"] = "",
    window_id: Annotated[str, "Optional window_id from computer_list_apps to scope observation"] = "",
    max_depth: Annotated[int, "Maximum semantic UI accessibility tree depth (1-24)"] = p.DEFAULT_MAX_DEPTH,
    max_elements: Annotated[
        int, "Maximum interactive UI elements returned in [VIEW] (10-300)"
    ] = p.DEFAULT_MAX_ELEMENTS,
    max_chars: Annotated[
        int, "Maximum characters for the UI tree (400-12000), excluding state and screenshot details"
    ] = p.DEFAULT_VIEW_CHARS,
    region: Annotated[
        list[int], "Optional [left,top,width,height] in original window pixels. Requires window_id. Returns a 2x crop."
    ] = _NO_REGION,
) -> str | ToolOutput:
    """Observe the desktop: capture a compact UI accessibility tree ([VIEW] refs with screen coords) and/or a saved screenshot.

    For accessible forms prefer ui_tree. The latest [VIEW] and verified checks usually suffice without a screenshot.
    Reuse [VIEW] already returned by computer_app/computer_act when sufficient; only capture screenshots when inline images or view_image are available (never call read_file on PNG files).
    """
    with _tool_errors():
        request = p.validate_observe_request(mode, app_id, window_id, max_depth, max_elements, max_chars, region)
        if request.app_id:
            check_app_allowed(request.app_id, registry.config)

    image = None

    def render(result: _Observation, budget: int) -> str:
        nonlocal image
        image = _inline(ctx, result[0].screenshot)
        return _render_observation(result, budget)

    text = await _gate(ctx, "computer_observe", lambda d: _observe(ctx, d, request), render)
    return ToolOutput(text, (image,)) if image else text


type _Observation = tuple[p.ObserveOutcome, Path | None, str]


async def _observe(ctx: ToolContext, driver: p.ComputerDriver, request: p.ObserveRequest) -> _Observation:
    outcome = await driver.observe(request)
    if outcome.screenshot is None:
        return outcome, None, ""
    started = time.monotonic()
    try:
        session_dir = ctx.session_data_dir
        directory = (session_dir if session_dir is not None else ctx.data_dir) / "screenshots"
        saved = await save_screenshot(directory, outcome.screenshot, keep=registry.config.screenshot_keep)
    except OSError as exc:
        raise p.ComputerError("unavailable", f"Failed to save screenshot: {exc}") from exc
    logging.getLogger(__name__).debug("CUA screenshot save_ms=%.1f", (time.monotonic() - started) * 1000)
    return outcome, saved, f"screenshots/{saved.name}" if session_dir is not None else ""


def _render_observation(result: _Observation, max_tokens: int) -> str:
    outcome, saved, rel = result
    return render_observe_outcome(outcome, max_tokens, screenshot_path=saved, session_rel_path=rel)


async def _action_tool(
    ctx: ToolContext, name: str, op: Callable[[p.ComputerDriver], Awaitable[p.ActionOutcome]], screenshot: bool
) -> str | ToolOutput:
    """Capture inside the same owner lock, without replaying input if the follow-up fails."""
    captured: tuple[p.ObserveOutcome, Path, str] | None = None
    attachment = None
    dispatched: p.ActionOutcome | None = None
    unavailable = "Follow-up screenshot unavailable. Inspect the target. Do not replay."

    async def _run(driver: p.ComputerDriver) -> p.ActionOutcome:
        nonlocal captured, dispatched, attachment
        result = await op(driver)
        if not screenshot or not result.batch_complete or result.warning:
            return result
        window_id = result.state.target_window_id
        if not window_id:
            return replace(
                result, capture_warning="No verified window for follow-up capture. Inspect before continuing."
            )
        if "continuous_capture" not in result.state.capabilities:
            return replace(
                result,
                capture_warning="Automatic screenshot not requested from this helper. Upgrade the helper or use "
                "computer_observe separately. Do not replay the action.",
            )
        # Retain confirmed dispatch even if the registry has to terminate a hung capture.
        dispatched = replace(result, state=p.DesktopState(), capture_warning=unavailable)
        try:
            observation, saved, rel = await _observe(
                ctx, driver, p.ObserveRequest("screenshot", window_id=window_id, follow_up=True)
            )
            if saved is None or observation.state.target_window_id != window_id:
                raise p.ComputerError("unavailable", "No matching window screenshot.")
            attachment = _inline(ctx, observation.screenshot)
            captured = (observation, saved, rel)
            return replace(result, state=observation.state)
        except p.ComputerError as exc:
            if exc.code == "human_takeover":
                return replace(dispatched, capture_takeover=True, capture_warning="")
            return dispatched
        except OSError:
            return dispatched

    def _render(result: p.ActionOutcome, budget: int) -> str:
        image = ""
        if captured is not None:
            observation, saved, rel = captured
            if result.cleanup_warning:
                observation = replace(observation, state=replace(observation.state, frame=None))
            image = render_screenshot(observation, saved, rel)
        return render_action_outcome(result, budget, screenshot=image)

    try:
        text = await _gate(
            ctx,
            name,
            _run,
            _render,
            release_inputs_after=name == "computer_act",
            sends_input=True,
        )
        return ToolOutput(text, (attachment,)) if attachment else text
    except ToolError as exc:
        if exc.code != "timeout" or dispatched is None:
            raise
        cause = exc.__cause__
        if isinstance(cause, OperationTimeoutError):
            cleanup = cause.outcome.followup_timeout_warning(tracks_held_inputs=name == "computer_act")
        else:
            detail = str(exc).removeprefix(_UNKNOWN_EFFECTS_PREFIX).strip()
            lead = (
                "Follow-up screenshot timed out; held-input release unconfirmed."
                if name == "computer_act"
                else "Follow-up screenshot timed out."
            )
            cleanup = f"{lead} {detail}".strip() if detail else lead
        return render_action_outcome(replace(dispatched, cleanup_warning=cleanup), TOOL_SPECS[name].max_tokens)


_NO_CHECKS: list[p.Expectation] = []


@_tool("computer_act")
async def computer_act(
    ctx: ToolContext,
    steps: Annotated[
        list[p.ActionStep],
        "1-8 ordered desktop steps. Prefer UI refs from [VIEW] (e.g. ref='e12') over raw (x, y) coordinates. "
        "Pass view_id only for refs. Use type(ref,text,clear=true) directly for editable controls "
        "(omitting clear appends on ValuePattern; HID fallback depends on cursor/selection). "
        "Use set_checked(ref,checked=true/false) when caps includes set_checked. "
        "Supported op: set_checked, click, double_click, right_click, move, drag, scroll, type, key, press, hotkey, wait, wait_text, focus. "
        "Drag is for in-window content only (not moving/resizing windows by title bar or border; use computer_app for window state). "
        "Use timeout_ms for wait and wait_text. Reserve amount for scroll. Prefer wait_text with match_role='text' "
        "for status labels when supported. Focus restores minimized windows. "
        "Stops immediately on human_takeover, elevated_target, occluded, dialog_opened, or step_failed without losing earlier progress.",
    ],
    checkpoint: Annotated[
        str,
        "Optional exact new status label to await after one unprotected click. Pass view_id. "
        "Stop there to inspect the result, or append up to six known assignments (type clear=true, set_checked). "
        "Writes are auto-verified unless you supply all checks. For a field created by the click, use new_role "
        "(edit or checkbox) instead of ref, optionally new_name. Submit separately.",
    ] = "",
    require: Annotated[
        list[p.Expectation],
        "Live preconditions for one named click. Pass view_id. Use role and value or checked. If disambiguating by ref, use the CURRENT view, never copy old refs.",
    ] = _NO_CHECKS,
    expect: Annotated[
        list[p.Expectation],
        "Check fields by role and value or checked. Use original ref for duplicate fields with ref_check. After partial completion write only missing fields, verify all. "
        "Avoid dynamic names. For a fresh receipt use only role=text and new_text substring, no ref or name.",
    ] = _NO_CHECKS,
    view_id: Annotated[
        str,
        "Optional view_id from STATE shared by all refs in this batch (requires a current UI tree view; pass view_id to detect stale snapshots).",
    ] = "",
    screenshot: Annotated[
        bool, "After a completed batch, save a fresh window screenshot for view_image. Replaces UI refs."
    ] = False,
    frame_id: Annotated[
        str,
        "Use the latest window frame_id for image pixels, one pointer action per frame. Otherwise use screen pixels. "
        "Raw typing and all keystrokes need a fresh frame_id each, one step per call. Check a new screenshot before Enter (screenshot=true with continuous_capture, otherwise computer_observe).",
    ] = "",
) -> str | ToolOutput:
    """Execute 1-8 actions on current refs. UIA needs no focus click. Inspect the returned [VIEW] before retrying partial work. Protected actions require a separate click with live checks. Stop on human_takeover."""
    with _tool_errors():
        validate_expectations(require)
        validate_expectations(expect)
        has_check_refs = any("ref" in c for c in require) or any("ref" in c for c in expect)
        validated = p.validate_steps(steps, view_id=view_id, allow_view_id=has_check_refs)
        check_steps_policy(validated, registry.config)

    async def _act(driver: p.ComputerDriver) -> p.ActionOutcome:
        before = driver.peek_state()
        if expect and (before is None or not before.target_window_id or not before.elements):
            raise p.ComputerError("bad_request", "Observe the target tree before requesting postconditions.")
        plan = prepare_actions(
            validated, before, registry.config, require, expect, checkpoint, frame_id, view_id=view_id
        )
        block_hid = registry.config.block_system_input or bool(checkpoint)
        if plan.checks or checkpoint:
            result = await driver.act(
                plan.steps, track_refs=plan.track_refs, block_system_input=block_hid, require_full_refresh=True
            )
        else:
            result = await driver.act(plan.steps, track_refs=plan.track_refs, block_system_input=block_hid)
        return verify_outcome(plan.checks, before, result)

    return await _action_tool(ctx, "computer_act", _act, screenshot)


@_tool("computer_app")
async def computer_app(
    ctx: ToolContext,
    action: Annotated[p.AppAction, "Window/app action: open, focus, close, minimize, maximize, or restore"],
    app_id: Annotated[str, "Application identifier or executable name (e.g. 'notepad')"] = "",
    window_id: Annotated[str, "Window id from computer_list_apps or [STATE]"] = "",
    app_name: Annotated[str, "Optional display name or command when action='open'"] = "",
    screenshot: Annotated[
        bool, "Save a fresh screenshot of the resulting window for view_image. Replaces UI refs."
    ] = False,
) -> str | ToolOutput:
    """Open, focus, minimize, maximize, restore, or close a window. If focus fails, stop and ask the user to bring it forward. Never force focus via shell. Close sends WM_CLOSE and returns live windows—inspect [STATE]/[VIEW] for save dialogs or tray behavior."""
    with _tool_errors():
        if action not in {"open", "focus", "close", "minimize", "maximize", "restore"}:
            raise p.ComputerError("bad_request", f"Invalid app action {action!r}.")
        clean_app = app_id.strip()
        clean_win = p.normalize_window_id(window_id)
        clean_name = app_name.strip()
        if action == "open" and not (clean_app or clean_name):
            raise p.ComputerError("bad_request", "app_id or app_name is required when action='open'.")
        if action != "open" and not (clean_app or clean_win or clean_name):
            raise p.ComputerError("bad_request", f"app_id, window_id, or app_name is required for action={action!r}.")
        if clean_app:
            check_app_allowed(clean_app, registry.config)
        if clean_name:
            check_app_allowed(clean_name, registry.config)
    return await _action_tool(
        ctx,
        "computer_app",
        lambda d: d.app(action=action, app_id=clean_app, window_id=clean_win, app_name=clean_name),
        screenshot,
    )


@_tool("computer_clipboard")
async def computer_clipboard(
    ctx: ToolContext,
    action: Annotated[p.ClipboardAction, "'read' to inspect clipboard text, or 'write' to set clipboard text"],
    text: Annotated[str, "Text to write to the clipboard when action='write'"] = "",
) -> str:
    """Explicitly read or write the desktop text clipboard (text only; max 32,000 chars on write)."""
    with _tool_errors():
        if action not in {"read", "write"}:
            raise p.ComputerError("bad_request", f"Invalid clipboard action {action!r}; use 'read' or 'write'.")
        if action == "write" and "\0" in text:
            raise p.ComputerError("bad_request", "Clipboard text cannot contain NUL.")
        if action == "write" and len(text) > p.MAX_CLIPBOARD_CHARS:
            raise p.ComputerError("bad_request", f"Clipboard write text exceeds {p.MAX_CLIPBOARD_CHARS} characters.")
    return await _gate(
        ctx,
        "computer_clipboard",
        lambda d: d.clipboard(action=action, text=text),
        render_clipboard_outcome,
        sends_input=action == "write",
    )


@_tool("computer_wait")
async def computer_wait(
    ctx: ToolContext,
    until: Annotated[p.WaitUntil, "Wait condition: 'delay', 'window', or 'text'"] = "delay",
    app_id: Annotated[str, "Target app_id when until='window' or 'text'"] = "",
    window_id: Annotated[str, "Target window_id when until='window' or 'text'"] = "",
    text: Annotated[str, "Substring to wait for in UI tree when until='text'"] = "",
    timeout_ms: Annotated[int, "Wait timeout in milliseconds (100-15000)"] = p.DEFAULT_WAIT_TIMEOUT_MS,
    match_role: Annotated[str, "Optional role from VIEW for text matches, e.g. text for status labels."] = "",
) -> str:
    """Wait for a bounded delay, window appearance, or UI text, then return refreshed [STATE] + [VIEW]."""
    with _tool_errors():
        request = p.validate_wait_request(until, app_id, window_id, text, timeout_ms, match_role)
        if request.app_id:
            check_app_allowed(request.app_id, registry.config)
    return await _gate(ctx, "computer_wait", lambda d: d.wait(request), render_action_outcome)


@_tool("computer_close")
async def computer_close(ctx: ToolContext) -> str:
    """Release held inputs, drop the desktop lease, and close the current caller's native desktop helper."""
    with _tool_errors():
        closed = await registry.close(_owner(ctx).key)
    return "Desktop helper closed." if closed else "No running desktop helper to close."
