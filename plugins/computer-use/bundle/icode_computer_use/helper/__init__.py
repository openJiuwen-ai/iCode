# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Native helper subprocess management and JSONL RPC driver."""

from __future__ import annotations

import sys
from pathlib import Path

from ..policy import ComputerConfig, Owner
from ..protocol import ComputerError
from .driver import HelperDriver
from .process import ChildProcess, discover_helper, pid_alive, spawn_helper, which_trusted


def create_helper_driver(owner: Owner, config: ComputerConfig) -> HelperDriver:
    if owner.helper_path:
        if sys.platform != "win32":
            raise ComputerError("unavailable", "The managed desktop helper requires Windows 10 or 11.")
        if not Path(owner.helper_path).is_file():
            raise ComputerError("unavailable", "The bound desktop helper is missing. Check the plugin input.")
    return HelperDriver(owner, config)


__all__ = [
    "ChildProcess",
    "HelperDriver",
    "create_helper_driver",
    "discover_helper",
    "pid_alive",
    "spawn_helper",
    "which_trusted",
]
