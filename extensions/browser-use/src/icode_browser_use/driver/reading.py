# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Consistent text extraction from the active document, independent of AX snapshot capture."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

from ..cdp import CDPClient
from ..protocol import BrowserError, PageState, ReadOutcome, ReadRequest, TabInfo
from .observe import read_text_outcome
from .observe_ax import RefTable
from .tabs import TabState, call_on_ref, call_runtime


async def read_tab_text(
    cdp: CDPClient,
    tab: TabState,
    refs: RefTable,
    request: ReadRequest,
    tabs: Callable[[], tuple[TabInfo, ...]],
    dialog_event: asyncio.Event,
) -> ReadOutcome:
    """Read only the requested text. Never pair an earlier document's text with a later header."""

    async def runtime(fn: str, *args: Any) -> Any:
        return await call_runtime(cdp, tab, fn, *args, dialog_event=dialog_event)

    async def on_ref(ref: str, fn: str, *args: Any) -> Any:
        return await call_on_ref(cdp, tab, refs, ref, fn, *args, dialog_event=dialog_event)

    for _ in range(2):
        epoch = tab.doc_epoch
        try:
            meta = await runtime("pageMeta")
            if tab.doc_epoch != epoch or dialog_event.is_set():
                # A late metadata reply must never overwrite the navigation event's new URL.
                raise BrowserError("unavailable", "Document changed while reading page metadata.")
            if not isinstance(meta, dict):
                raise BrowserError("unavailable", "Page metadata unavailable.")
            tab.apply_target_info(meta)
            state = PageState(tab.url, tab.title, tabs(), http_status=tab.http_status)
            result = await read_text_outcome(state, request, runtime, on_ref)
            if tab.doc_epoch == epoch and tab.url == state.url and not dialog_event.is_set():
                return result
        except BrowserError:
            if tab.doc_epoch == epoch and not dialog_event.is_set():
                raise
        if dialog_event.is_set():
            raise BrowserError("dialog_open", "A JavaScript dialog is open; call browser_dialog first.")
        if request.ref:
            raise BrowserError("stale_ref", "Page changed during read; use the latest [VIEW].")
    raise BrowserError("unavailable", "Page changed during read; retry after navigation settles.")
