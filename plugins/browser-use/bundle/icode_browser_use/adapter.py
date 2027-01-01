# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Thin ``chrys.extensions`` binding for Browser Use v0.3 (controlled read/write).

Exports ``browser_open``, ``browser_query``, ``browser_run``, ``browser_close``,
and the cache-only ``browser_state`` context with ``@extension.runtime(scope="session")``.
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Annotated

from chrys.extensions import Extension, SessionRuntimeContext, ToolContext, ToolError, TurnContext

from .egress import redact_text, render_receipt, render_state_cache, sanitize_error, sanitize_url
from .policy import BrowserConfig, Owner, OwnerKey, resolve_owner, validate_run_code, validate_url
from .protocol import BrowserError
from .runner import run_query_script, run_write_script
from .runtime import BrowserRegistry, DriverFactory

extension = Extension()


class BrowserSessionRuntime:
    """Session-owned container holding the isolated Chrome registry for one chat."""

    def __init__(self, config: BrowserConfig | None = None) -> None:
        self.registry = BrowserRegistry(config=config)
        self.owners: set[OwnerKey] = set()

    async def aclose(self) -> None:
        failures: list[str] = []
        retry_budget = min(2.0, self.registry.config.close_timeout)
        try:
            for key in list(self.owners):
                closed, warning = await self.registry.close(key)
                if not closed:
                    # Host pops the session instance before calling aclose() once; do one bounded retry.
                    retry_deadline = time.monotonic() + retry_budget
                    closed, warning = await self.registry.close(key, deadline=retry_deadline)
                if closed:
                    self.owners.discard(key)
                else:
                    failures.append(warning or f"Unconfirmed browser exit for {key}")
        except asyncio.CancelledError:
            self.registry.terminate_all_sync()
            raise
        if failures:
            raise BrowserError("unavailable", "; ".join(failures))


_fallback_registry = BrowserRegistry()


def configure_for_testing(factory: DriverFactory, config: BrowserConfig | None = None) -> None:
    _fallback_registry.configure(factory=factory, config=config)


def _active_registry(ctx: ToolContext) -> BrowserRegistry:
    if isinstance(ctx.runtime, BrowserSessionRuntime):
        return ctx.runtime.registry
    return _fallback_registry


def _resolve_owner(ctx: ToolContext, reg: BrowserRegistry) -> Owner:
    helper = str(ctx.inputs.get("helper") or "")
    owner = resolve_owner(
        ctx.session_id,
        ctx.invocation_type,
        ctx.invocation_id,
        reg.config,
        binding_id=ctx.binding_id,
        helper_path=helper,
    )
    if isinstance(ctx.runtime, BrowserSessionRuntime):
        ctx.runtime.owners.add(owner.key)
    return owner


@extension.runtime(scope="session")
async def browser_runtime(ctx: SessionRuntimeContext) -> BrowserSessionRuntime:
    base = BrowserConfig.from_env()
    helper = str(ctx.inputs.get("helper") or base.helper_path)
    config = BrowserConfig(
        headless=base.headless,
        allow_private_origins=base.allow_private_origins,
        allowed_origins=base.allowed_origins,
        write_allowed_origins=base.write_allowed_origins,
        chrome_path=base.chrome_path,
        helper_path=helper,
        helper_sha256=base.helper_sha256,
        screenshot_dir=base.screenshot_dir,
    )
    return BrowserSessionRuntime(config=config)


@extension.context(name="browser_state")
async def browser_state(ctx: TurnContext) -> str:
    reg = _active_registry(ctx)
    key: OwnerKey = ((ctx.session_id or "").strip(), (ctx.binding_id or "default").strip() or "default")
    return render_state_cache(reg.peek_state(key))


@extension.tool(name="browser_open", requires_approval=True)
async def browser_open(
    ctx: ToolContext,
    url: Annotated[str, "HTTP(S) URL to open in the isolated browser."],
    tab_id: Annotated[str | None, "Optional existing tab_id to reuse and navigate."] = None,
) -> str:
    """Launch isolated Chrome on demand and navigate to an allowlisted HTTP(S) URL."""
    reg = _active_registry(ctx)
    try:
        owner = _resolve_owner(ctx, reg)
        safe_url = validate_url(url, reg.config)
        summary = await reg.run(
            owner,
            lambda driver: driver.open_tab(safe_url, tab_id=tab_id),
            lazy_start=True,
        )
        return json.dumps(
            {
                "tab_id": summary.tab_id,
                "url": sanitize_url(summary.url),
                "title": redact_text(summary.title),
                "doc_epoch": summary.doc_epoch,
                "mode": "controlled_v0.3",
            },
            ensure_ascii=False,
        )
    except BrowserError as exc:
        raise ToolError(
            sanitize_error(exc.code, exc.message, cleanup_warning=exc.cleanup_warning), code=exc.code
        ) from exc


@extension.tool(name="browser_query", requires_approval=False)
async def browser_query(
    ctx: ToolContext,
    tab_id: Annotated[str, "Target tab_id returned by browser_open."],
    code: Annotated[str, "Short read-only async JavaScript function body using browser/tab proxies."],
) -> str:
    """Execute read-only async JavaScript against an open tab inside the sandboxed helper."""
    reg = _active_registry(ctx)
    try:
        owner = _resolve_owner(ctx, reg)
        receipt = await reg.run(
            owner,
            lambda driver: run_query_script(driver, owner, reg.config, tab_id=tab_id, code=code),
            lazy_start=False,
        )
        return render_receipt(receipt, max_chars=reg.config.max_output_chars)
    except BrowserError as exc:
        raise ToolError(
            sanitize_error(exc.code, exc.message, cleanup_warning=exc.cleanup_warning), code=exc.code
        ) from exc


@extension.tool(name="browser_run", requires_approval=True)
async def browser_run(
    ctx: ToolContext,
    tab_id: Annotated[str, "Target tab_id returned by browser_open (or browser.tabs())."],
    code: Annotated[str, "Short async JavaScript function body (<= 4 KiB) with controlled write primitives."],
    purpose: Annotated[str, "Brief human-readable intent shown on the approval card (never passed to the driver)."],
) -> str:
    """Execute approved write-capable async JavaScript with single-gesture guards and write-origin checks."""
    del purpose  # Approval-card transparency only; never crosses into deterministic driver layers.
    reg = _active_registry(ctx)
    try:
        owner = _resolve_owner(ctx, reg)
        validate_run_code(code, reg.config)
        receipt = await reg.run(
            owner,
            lambda driver: run_write_script(
                driver,
                owner,
                reg.config,
                tab_id=tab_id,
                code=code,
                ledger_is_full=lambda: reg.ledger_for(owner.key).is_full,
            ),
            lazy_start=False,
        )
        return render_receipt(receipt, max_chars=reg.config.max_output_chars)
    except BrowserError as exc:
        raise ToolError(
            sanitize_error(exc.code, exc.message, cleanup_warning=exc.cleanup_warning), code=exc.code
        ) from exc


@extension.tool(name="browser_close", requires_approval=False)
async def browser_close(ctx: ToolContext) -> str:
    """Close the owner's browser, confirming process-tree exit before releasing quota and surfacing deferred cleanup warnings."""
    reg = _active_registry(ctx)
    try:
        owner = _resolve_owner(ctx, reg)
        closed, warning = await reg.close(owner.key)
        payload: dict[str, object] = {"closed": closed, "quota_active": reg.active_quota_count}
        if not closed:
            payload["cleanup_warning"] = (
                redact_text(warning, max_chars=300) if warning else "Unconfirmed browser exit; quota retained."
            )
        elif warning:
            payload["cleanup_warning"] = redact_text(warning, max_chars=300)
        return json.dumps(payload, ensure_ascii=False)
    except BrowserError as exc:
        raise ToolError(
            sanitize_error(exc.code, exc.message, cleanup_warning=exc.cleanup_warning), code=exc.code
        ) from exc
