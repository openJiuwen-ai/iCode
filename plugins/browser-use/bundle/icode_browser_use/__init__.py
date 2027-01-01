# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""iCode Browser Use v0.3 package entrypoint (controlled read/write slice)."""

from __future__ import annotations

from .adapter import browser_close, browser_open, browser_query, browser_run, browser_state, extension

__all__ = [
    "browser_close",
    "browser_open",
    "browser_query",
    "browser_run",
    "browser_state",
    "extension",
]
