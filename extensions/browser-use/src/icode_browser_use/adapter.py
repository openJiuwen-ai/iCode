# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Minimal ``chrys.extensions`` adapter (the ONLY module importing ``chrys``; <= 220 lines)."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Annotated

from chrys.extensions import Extension, ToolContext, ToolError, TurnContext

from .egress import render_action_outcome, render_query_outcome, render_read_outcome, render_turn_context
from .protocol import (
    DEFAULT_QUERY_CHARS,
    DEFAULT_VIEW_CHARS,
    ActionOutcome,
    ActionStep,
    BrowserDriver,
    BrowserError,
    GotoAction,
    ReadMode,
    TabAction,
    normalize_ref,
    validate_query_request,
    validate_read_request,
    validate_steps,
)
from .runtime import DriverFactory, OwnerKey, registry

extension = Extension()


def owner_key(ctx: ToolContext) -> OwnerKey:
    """Single-process isolation key: turns share per caller; sub-agents/workflows isolate per invocation."""
    inv_type = ctx.invocation_type or "turn"
    if inv_type == "turn":
        return (ctx.session_id, "turn", ctx.caller_name or ctx.agent_name)
    return (ctx.session_id, inv_type, ctx.invocation_id or ctx.caller_name or ctx.agent_name)


def configure_driver_factory(factory: DriverFactory) -> None:
    registry.configure_factory(factory)


def reset_runtime_for_testing() -> None:
    registry.terminate_all_sync()


def _guard[T](fn: Callable[[], T]) -> T:
    try:
        return fn()
    except BrowserError as exc:
        raise ToolError(exc.message, code=exc.code) from exc


async def _call[T](ctx: ToolContext, fn: Callable[[BrowserDriver], Awaitable[T]], *, lazy_start: bool = False) -> T:
    try:
        return await registry.run(owner_key(ctx), fn, lazy_start=lazy_start)
    except BrowserError as exc:
        raise ToolError(exc.message, code=exc.code) from exc


async def _act_call(
    ctx: ToolContext, fn: Callable[[BrowserDriver], Awaitable[ActionOutcome]], *, lazy_start: bool = False
) -> str:
    async def _run(drv: BrowserDriver) -> str:
        return render_action_outcome(await fn(drv))

    return await _call(ctx, _run, lazy_start=lazy_start)


@extension.context(name="browser_state")
async def browser_state(ctx: TurnContext) -> str | None:
    """Provide compact active-browser status only while a browser is open."""
    return render_turn_context(registry.peek_state(owner_key(ctx)))


@extension.tool(requires_approval=True, max_result_tokens=4000)
async def browser_goto(
    ctx: ToolContext,
    url: Annotated[str, "HTTP(S) URL for action='goto'; omit for back/forward/reload"] = "",
    action: Annotated[GotoAction, "Navigation action: goto, back, forward, or reload"] = "goto",
) -> str:
    """Lazy-start the browser if needed, navigate, and return [STATE] + compact [VIEW]."""
    if action not in {"goto", "back", "forward", "reload"}:
        raise ToolError(f"Invalid navigation action {action!r}.", code="bad_request")
    clean_url = url.strip()
    if action == "goto" and not clean_url:
        raise ToolError("url is required when action='goto'.", code="bad_request")
    return await _act_call(ctx, lambda drv: drv.goto(url=clean_url, action=action), lazy_start=(action == "goto"))


@extension.tool(requires_approval=True, max_result_tokens=4000)
async def browser_act(
    ctx: ToolContext,
    steps: Annotated[
        list[ActionStep], "1-8 ordered actions on the current page (click/fill/press/select/hover/scroll/wait/click_xy)"
    ],
) -> str:
    """Execute 1-8 ordered browser steps with fail-fast stop on navigation, dialog, popup, or error."""
    validated = _guard(lambda: validate_steps(steps))
    return await _act_call(ctx, lambda drv: drv.act(validated))


@extension.tool(requires_approval=False, max_result_tokens=4000)
async def browser_read(
    ctx: ToolContext,
    mode: Annotated[ReadMode, "'snapshot' for [VIEW] elements, or 'text' for visible text"] = "snapshot",
    ref: Annotated[str, "Optional short ref from [VIEW] (e.g. 'e12') to scope text extraction"] = "",
    selector: Annotated[str, "Optional CSS selector to scope text extraction"] = "",
    offset: Annotated[int, "Character offset for paginating mode='text'"] = 0,
    max_chars: Annotated[int, "Maximum characters to return (200-12000)"] = DEFAULT_VIEW_CHARS,
) -> str:
    """Read-only observation: capture an expanded [VIEW] snapshot or paginated visible [TEXT]."""
    req = _guard(
        lambda: validate_read_request(mode=mode, ref=ref, selector=selector, offset=offset, max_chars=max_chars)
    )

    async def _run(drv: BrowserDriver) -> str:
        return render_read_outcome(await drv.read(req))

    return await _call(ctx, _run)


@extension.tool(requires_approval=False, max_result_tokens=4000)
async def browser_query(
    ctx: ToolContext,
    selector: Annotated[str, "CSS selector matching items/rows to extract (light + open Shadow + same-origin iframe)"],
    fields: Annotated[dict[str, str] | None, "4-rule map: 'sel', 'sel@exact', 'sel@attr', or 'sel[]'"] = None,
    root: Annotated[str, "Optional container CSS selector or short ref"] = "",
    visible_only: Annotated[bool, "Exclude CSS-hidden elements (default True)"] = True,
    offset: Annotated[int, "Item pagination offset"] = 0,
    limit: Annotated[int, "Maximum items per page (1-50)"] = 20,
    max_chars: Annotated[int, "Maximum JSON output characters (200-12000)"] = DEFAULT_QUERY_CHARS,
) -> str:
    """Read-only declarative CSS structured query returning strictly valid bounded JSON."""
    req = _guard(
        lambda: validate_query_request(
            selector=selector,
            fields=fields,
            root=root,
            visible_only=visible_only,
            offset=offset,
            limit=limit,
            max_chars=max_chars,
        )
    )
    url_keys = frozenset(f.key for f in req.fields if f.mode == "attr" and f.attr in {"href", "src"})

    async def _run(drv: BrowserDriver) -> str:
        return render_query_outcome(await drv.query(req), max_chars=req.max_chars, url_keys=url_keys)

    return await _call(ctx, _run)


@extension.tool(requires_approval=True, max_result_tokens=2000)
async def browser_tabs(
    ctx: ToolContext,
    action: Annotated[TabAction, "'switch' to activate tab_id, 'close' to close it, or 'new' to open a tab"],
    tab_id: Annotated[str, "Tab id shown in [STATE] (e.g. 't2'); required for switch/close"] = "",
    url: Annotated[str, "Optional HTTP(S) URL to open when action='new'"] = "",
) -> str:
    """Switch, close, or open a browser tab (open tab ids are listed inline in [STATE] whenever tabs > 1)."""
    if action not in {"switch", "close", "new"}:
        raise ToolError(f"Invalid tab action {action!r}.", code="bad_request")
    clean_id, clean_url = tab_id.strip(), url.strip()
    if action != "new" and not clean_id:
        raise ToolError("tab_id is required for action='switch' or 'close'.", code="bad_request")
    return await _act_call(
        ctx, lambda drv: drv.tabs(action=action, tab_id=clean_id, url=clean_url), lazy_start=(action == "new")
    )


@extension.tool(requires_approval=True, max_result_tokens=2000)
async def browser_dialog(
    ctx: ToolContext,
    accept: Annotated[bool, "True to accept/confirm the dialog, False to dismiss/cancel"],
    prompt_text: Annotated[str, "Optional text for JavaScript prompt() dialogs"] = "",
) -> str:
    """Accept or dismiss the currently open JavaScript modal dialog and return refreshed [VIEW]."""
    return await _act_call(ctx, lambda drv: drv.dialog(accept=accept, prompt_text=prompt_text))


@extension.tool(requires_approval=False, max_result_tokens=1000)
async def browser_screenshot(
    ctx: ToolContext,
    ref: Annotated[str, "Optional short ref from [VIEW] to clip to that element"] = "",
    full_page: Annotated[bool, "Capture beyond the viewport when ref is empty"] = False,
) -> str:
    """Capture a viewport or element screenshot, save it to session_data_dir, and return its path for view_image."""
    clean_ref = _guard(lambda: normalize_ref(ref))
    key = owner_key(ctx)

    async def _run(drv: BrowserDriver) -> str:
        shot = await drv.screenshot(ref=clean_ref, full_page=full_page)
        path, rel = await registry.save_screenshot(key, ctx.session_data_dir, shot)
        dims = f"{shot.width}x{shot.height}, " if shot.width and shot.height else ""
        return (
            f"Screenshot saved to {path} ({shot.mime_type}, {dims}{len(shot.data)} bytes)\n"
            f"Session file: {rel}\nUse view_image with the absolute path to inspect it."
        )

    return await _call(ctx, _run)


@extension.tool(requires_approval=False, max_result_tokens=1000)
async def browser_close(ctx: ToolContext) -> str:
    """Close the current caller's browser instance and release its temporary profile."""
    try:
        closed = await registry.close(owner_key(ctx))
    except BrowserError as exc:
        raise ToolError(exc.message, code=exc.code) from exc
    return "Browser closed." if closed else "No open browser to close."
