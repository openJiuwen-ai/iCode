# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Native helper subprocess management and JSONL RPC driver."""

from __future__ import annotations

from ..policy import ComputerConfig, Owner
from .driver import HelperDriver
from .process import ChildProcess, discover_helper, pid_alive, spawn_helper, which_trusted


def create_helper_driver(owner: Owner, config: ComputerConfig) -> HelperDriver:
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
