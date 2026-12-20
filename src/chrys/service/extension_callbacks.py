# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Keep cancellation of an extension's own work local to its callback."""

from __future__ import annotations

import asyncio
from collections.abc import Generator
from contextlib import contextmanager


@contextmanager
def extension_callback() -> Generator[None]:
    try:
        yield
    except asyncio.CancelledError as exc:
        # Awaiting a cancelled child raises CancelledError without cancelling
        # the caller. Host stops and asyncio.timeout cancel the caller itself.
        task = asyncio.current_task()
        if task is None or task.cancelling():
            raise
        raise RuntimeError("Extension awaited cancelled work") from exc
