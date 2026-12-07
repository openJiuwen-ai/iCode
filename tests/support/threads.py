# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Threads a test starts and must see finish."""

from __future__ import annotations

import asyncio
import threading
import time
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Sequence


def run_to_the_end(workers: Sequence[threading.Thread], *, within: float) -> None:
    """Start *workers* and see all of them finish inside one shared budget of *within* seconds."""
    deadline = time.monotonic() + within
    for thread in workers:
        thread.start()
    for thread in workers:
        thread.join(max(0.0, deadline - time.monotonic()))
    assert not any(thread.is_alive() for thread in workers), "a worker thread did not finish in time"


class HeldWorkspaceRead:
    """Signal the event loop from inside the read and keep the folder offline until teardown."""

    def __init__(self) -> None:
        self.loop = asyncio.get_running_loop()
        self.started = asyncio.Event()
        self.release = threading.Event()
        self.finished = threading.Event()
        self.thread: threading.Thread | None = None

    def __call__(self, *args, **kwargs):
        self.thread = threading.current_thread()
        self.loop.call_soon_threadsafe(self.started.set)
        try:
            if not self.release.wait(30):
                raise TimeoutError("workspace read was still holding up shutdown")
        finally:
            self.finished.set()

    async def wait_for_heartbeat(self) -> None:
        async with asyncio.timeout(10):
            await self.started.wait()
        assert self.thread is not None and self.thread.daemon and self.thread.name == "icode-workspace-folders"
        assert not self.release.is_set()
