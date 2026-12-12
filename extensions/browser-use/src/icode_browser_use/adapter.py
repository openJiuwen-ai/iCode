# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Thin ``chrys.extensions`` binding: 8 tools + 1 context routed through ONE policy gate.

This is the only module importing ``chrys``. Each tool validates its own arguments, then calls ``_gate``,
which runs the shared rules in a fixed order: owner policy, navigation URL policy, the registry (a call
starts a browser only if it navigates to a URL; dialog guard; deadlines), egress rendering bounded by the
tool's ``max_tokens``, and the single ``BrowserError`` to ``ToolError`` mapping.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated

from chrys.extensions import Extension, ToolContext, ToolError, TurnContext

from . import protocol as p
from .egress import (
    published_rows,
    render_action_outcome,
    render_query_outcome,
    render_read_outcome,
    render_turn_context,
)
from .policy import TOOL_SPECS, BrowserConfig, Owner, check_navigation_url, resolve_owner
from .runtime import DriverFactory, registry
from .screenshots import save_screenshot

extension = Extension()


def configure_driver_factory(factory: DriverFactory, config: BrowserConfig | None = None) -> None:
    registry.configure(factory=factory, config=config)


def reset_runtime_for_testing() -> None:
    from .runtime import _default_driver_factory

    registry.terminate_all_sync()
    registry.configure(factory=_default_driver_factory, config=BrowserConfig.from_env())


@contextmanager
def _tool_errors() -> Generator[None]:
    """The single place a ``BrowserError`` becomes the ``ToolError`` the model reads."""
    try:
        yield
    except p.BrowserError as exc:
        raise ToolError(exc.message, code=exc.code) from exc


def _owner(ctx: ToolContext) -> Owner:
    return resolve_owner(ctx.session_id, ctx.invocation_type, ctx.invocation_id, registry.config)


def _tool[F: Callable[..., Awaitable[str]]](name: str) -> Callable[[F], F]:
    spec = TOOL_SPECS[name]
    return extension.tool(name=name, requires_approval=spec.requires_approval, max_result_tokens=spec.max_tokens)


async def _gate[T](
    ctx: ToolContext,
    name: str,
    op: Callable[[p.BrowserDriver], Awaitable[T]],
    render: Callable[[T, int], str],
    *,
    url: str = "",
) -> str:
    spec = TOOL_SPECS[name]
    with _tool_errors():
        owner = _owner(ctx)
        if url:
            check_navigation_url(url, registry.config.allowed_origins)

        async def _run(driver: p.BrowserDriver) -> str:
            outcome = await op(driver)
            result = render(outcome, spec.max_tokens)
            if isinstance(outcome, p.ActionOutcome) or (
                isinstance(outcome, p.ReadOutcome) and outcome.mode == "snapshot"
            ):
                state = outcome.state
                if state.baseline is not None and state.dialog is None and not state.observation_notes:
                    state.baseline.rows = published_rows(state, result)
            return result

        return await registry.run(owner, _run, lazy_start=bool(url), allow_dialog=spec.allowed_with_dialog)


@extension.context(name="browser_state")
async def browser_state(ctx: TurnContext) -> str | None:
    try:
        owner = _owner(ctx)
    except p.BrowserError:
        return None
    return render_turn_context(registry.peek_state(owner.key))


@_tool("browser_goto")
async def browser_goto(
    ctx: ToolContext,
    url: Annotated[str, "HTTP(S) URL for action='goto'; omit for back/forward/reload"] = "",
    action: Annotated[p.GotoAction, "Navigation action: goto, back, forward, or reload"] = "goto",
) -> str:
    """Lazy-start the browser if needed, navigate, and return [STATE] + compact [VIEW]."""
    if action not in {"goto", "back", "forward", "reload"}:
        raise ToolError(f"Invalid navigation action {action!r}.", code="bad_request")
    target = url.strip()
    if action == "goto" and not target:
        raise ToolError("url is required when action='goto'.", code="bad_request")
    if action != "goto" and target:
        raise ToolError("url is only used when action='goto'.", code="bad_request")
    return await _gate(
        ctx, "browser_goto", lambda d: d.goto(url=target, action=action), render_action_outcome, url=target
    )


@_tool("browser_act")
async def browser_act(
    ctx: ToolContext,
    steps: Annotated[
        list[p.ActionStep],
        "1-8 ordered actions. Use a [VIEW] ref or CSS selector for an element target. "
        "For press, pass only value (no ref or selector); focus with click or fill first. "
        "For wait until='editable' or 'visible', include ref or selector. For wait until='text', put the "
        "case-sensitive substring in value. Wait requires a condition, not just timeout_ms.",
    ],
) -> str:
    """Batch same-page actions. Fill text, dates (ISO), and sliders (numeric string). Use select for native selects and click for custom comboboxes. Press sends a key to the focused element. Stops on navigation, dialog, popup, or error. Check [STEPS] before continuing from the new [VIEW]. Never replay a submission without checking its outcome."""
    with _tool_errors():
        validated = p.validate_steps(steps)
    return await _gate(ctx, "browser_act", lambda d: d.act(validated), render_action_outcome)


@_tool("browser_read")
async def browser_read(
    ctx: ToolContext,
    mode: Annotated[p.ReadMode, "'snapshot' for [VIEW] elements, or 'text' for visible text"] = "snapshot",
    ref: Annotated[str, "Optional short ref from [VIEW] (e.g. 'e12') to scope text extraction"] = "",
    selector: Annotated[str, "Optional CSS selector to scope text extraction"] = "",
    offset: Annotated[int, "Character offset for paginating mode='text'"] = 0,
    max_chars: Annotated[int, "Maximum characters to return (200-12000)"] = p.DEFAULT_VIEW_CHARS,
) -> str:
    """Read-only observation: capture an expanded [VIEW] snapshot or paginated visible [TEXT]."""
    with _tool_errors():
        request = p.validate_read_request(mode, ref, selector, offset, max_chars)
    return await _gate(ctx, "browser_read", lambda d: d.read(request), render_read_outcome)


@_tool("browser_query")
async def browser_query(
    ctx: ToolContext,
    selector: Annotated[str, "CSS selector matching items/rows to extract (light + open Shadow + same-origin iframe)"],
    fields: Annotated[
        dict[str, str] | None,
        "Optional {key: spec} map relative to each matched item: CSS sub-selector for text (e.g. '.price'), "
        "'@exact' or '.sku@exact' for raw textContent, '@href' or 'a@href' for an attribute, or 'td[]' for a list. "
        "Omit fields to read each matched item's text directly.",
    ] = None,
    root: Annotated[
        str, "Optional CSS selector or [VIEW] ref. For a table root, use 'tbody tr' to query data rows."
    ] = "",
    visible_only: Annotated[bool, "Exclude CSS-hidden elements (default True)"] = True,
    offset: Annotated[int, "Item pagination offset"] = 0,
    limit: Annotated[int, "Maximum items per page (1-50)"] = 20,
    max_chars: Annotated[int, "Maximum JSON output characters (200-12000)"] = p.DEFAULT_QUERY_CHARS,
) -> str:
    """Read-only declarative CSS structured query returning strictly valid bounded JSON."""
    with _tool_errors():
        request = p.validate_query_request(selector, fields, root, visible_only, offset, limit, max_chars)
    url_keys = frozenset(f.key for f in request.fields if f.mode == "attr" and f.attr in {"href", "src"})
    return await _gate(
        ctx,
        "browser_query",
        lambda d: d.query(request),
        lambda outcome, max_tokens: render_query_outcome(
            outcome, max_chars=request.max_chars, max_tokens=max_tokens, url_keys=url_keys
        ),
    )


@_tool("browser_tabs")
async def browser_tabs(
    ctx: ToolContext,
    action: Annotated[p.TabAction, "'switch' to activate tab_id, 'close' to close it, or 'new' to open a tab"],
    tab_id: Annotated[str, "Tab id shown in [STATE] (e.g. 't2'); required for switch/close"] = "",
    url: Annotated[str, "Optional HTTP(S) URL to open when action='new'"] = "",
) -> str:
    """Switch, close, or open a browser tab (open tab ids are listed inline in [STATE] whenever tabs > 1)."""
    if action not in {"switch", "close", "new"}:
        raise ToolError(f"Invalid tab action {action!r}.", code="bad_request")
    with _tool_errors():
        tid = p.normalize_tab_id(tab_id)
    target = url.strip()
    if action != "new" and not tid:
        raise ToolError("tab_id is required for action='switch' or 'close'.", code="bad_request")
    if action != "new" and target:
        raise ToolError("url is only used when action='new'.", code="bad_request")
    if action == "new" and tid:
        raise ToolError("tab_id is not used when action='new'.", code="bad_request")
    return await _gate(
        ctx,
        "browser_tabs",
        lambda d: d.tabs(action=action, tab_id=tid, url=target),
        render_action_outcome,
        url=target,
    )


@_tool("browser_dialog")
async def browser_dialog(
    ctx: ToolContext,
    accept: Annotated[bool, "True to accept/confirm the dialog, False to dismiss/cancel"],
    prompt_text: Annotated[str, "Optional text for JavaScript prompt() dialogs"] = "",
) -> str:
    """Accept or dismiss the currently open JavaScript modal dialog and return refreshed [VIEW]."""
    return await _gate(
        ctx, "browser_dialog", lambda d: d.dialog(accept=accept, prompt_text=prompt_text), render_action_outcome
    )


@_tool("browser_screenshot")
async def browser_screenshot(
    ctx: ToolContext,
    ref: Annotated[str, "Optional short ref from [VIEW] to clip to that element"] = "",
    full_page: Annotated[bool, "Capture beyond the viewport when ref is empty"] = False,
) -> str:
    """Capture a viewport or element screenshot, save it to session_data_dir, and return its path for view_image."""
    with _tool_errors():
        clean_ref = p.normalize_ref(ref)
    session_dir = ctx.session_data_dir
    directory = session_dir / "screenshots" if session_dir is not None else ctx.data_dir / "screenshots"
    keep = 0 if session_dir is not None else registry.config.screenshot_keep

    async def _shoot(driver: p.BrowserDriver) -> tuple[p.ScreenshotOutcome, Path]:
        shot = await driver.screenshot(ref=clean_ref, full_page=full_page)
        return shot, await save_screenshot(directory, shot, keep=keep)

    def _render(result: tuple[p.ScreenshotOutcome, Path], _max_tokens: int) -> str:
        shot, path = result
        dims = f"{shot.width}x{shot.height}, " if shot.width and shot.height else ""
        lines = [f"Screenshot saved to {path} ({shot.mime_type}, {dims}{len(shot.data)} bytes)"]
        if session_dir is not None:
            lines.append(f"Session file: screenshots/{path.name}")
        lines.append("Use view_image with the absolute path to inspect it.")
        return "\n".join(lines)

    return await _gate(ctx, "browser_screenshot", _shoot, _render)


@_tool("browser_close")
async def browser_close(ctx: ToolContext) -> str:
    """Close the current caller's browser instance and release its temporary profile."""
    with _tool_errors():
        closed = await registry.close(_owner(ctx).key)
    return "Browser closed." if closed else "No open browser to close."
