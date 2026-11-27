# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Owned Chrome driver implementation for ``protocol.BrowserDriver``."""

from __future__ import annotations

from ..policy import BrowserConfig, Owner
from ..protocol import BrowserDriver
from .chrome import ChromeDriver


def create_chrome_driver(owner: Owner, config: BrowserConfig) -> BrowserDriver:
    """Default ``DriverFactory`` building one owned :class:`ChromeDriver` per registry owner."""
    return ChromeDriver(owner, config)


__all__ = ["ChromeDriver", "create_chrome_driver"]
