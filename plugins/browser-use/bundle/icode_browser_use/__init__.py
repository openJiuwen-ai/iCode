# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""iCode Browser Use v0.3 package entrypoint (PR-A read-only slice)."""

from __future__ import annotations

from .adapter import browser_close, browser_open, browser_query, browser_state, extension

__all__ = [
    "browser_close",
    "browser_open",
    "browser_query",
    "browser_state",
    "extension",
]
