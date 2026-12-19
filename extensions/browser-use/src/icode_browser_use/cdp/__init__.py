# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Minimal Owned-only Chrome DevTools Protocol transport and process management (stdlib only)."""

from __future__ import annotations

from .client import CDPClient, CDPTimeout, EventHandler
from .launcher import LaunchResult, chrome_argv, cleanup_profile, discover_chrome, launch_chrome
from .process import ChildProcess, pid_alive
from .websocket import CDPConnectionClosed, FrameTooLarge, WSClient

__all__ = [
    "CDPClient",
    "CDPConnectionClosed",
    "CDPTimeout",
    "ChildProcess",
    "EventHandler",
    "FrameTooLarge",
    "LaunchResult",
    "WSClient",
    "chrome_argv",
    "cleanup_profile",
    "discover_chrome",
    "launch_chrome",
    "pid_alive",
]
