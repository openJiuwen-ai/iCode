# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Owned Chrome shutdown. CDP disconnection, process exit and profile disposal are distinct."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable

from ..cdp import CDPClient, ChildProcess, LaunchResult, cleanup_profile

logger = logging.getLogger(__name__)


async def initialize_owned_browser(cdp: CDPClient, first_tab: asyncio.Event) -> None:
    """Install download and target policy before the first page can resume."""
    await cdp.send("Browser.setDownloadBehavior", {"behavior": "deny"}, timeout=5.0)
    await cdp.send(
        "Target.setAutoAttach",
        {
            "autoAttach": True,
            "waitForDebuggerOnStart": True,
            "flatten": True,
            "filter": [{"type": "page"}, {"type": "iframe"}],
        },
    )
    try:
        await asyncio.wait_for(first_tab.wait(), timeout=3.0)
    except TimeoutError:
        await cdp.send("Target.createTarget", {"url": "about:blank"})
        await asyncio.wait_for(first_tab.wait(), timeout=3.0)


class DisconnectMonitor:
    """One loop-bound notification, whether the socket or the owned root goes first."""

    def __init__(self, child: ChildProcess, notify: Callable[[], None]) -> None:
        self._child = child
        self._notify = notify
        self._timer: asyncio.TimerHandle | None = None
        self._schedule()

    def _schedule(self) -> None:
        self._timer = asyncio.get_running_loop().call_later(0.25, self._poll)

    def _poll(self) -> None:
        if self._child.root_exited():
            self._notify()
        else:
            self._schedule()

    def stop(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None


async def cleanup_cdp_and_launch(cdp: CDPClient | None, launch: LaunchResult | None, budget: float) -> bool:
    """Spend one bounded budget, reserving time for process rundown even if CDP fails."""
    started = time.monotonic()
    deadline = started + budget
    if cdp is not None:
        if not cdp.closed:
            try:
                await cdp.send("Browser.close", timeout=min(1.5, budget))
            except Exception:
                logger.debug("Browser.close did not acknowledge shutdown", exc_info=True)
        try:
            await cdp.aclose()
        except Exception:
            logger.warning("Failed to close CDP transport", exc_info=True)
        logger.debug("CDP shutdown finished after %.3fs", time.monotonic() - started)
    if launch is None:
        return True
    child = launch.child
    if not await child.wait_for_exit(timeout=min(0.75, deadline - time.monotonic())):
        logger.info("Chrome pid=%d still running after %.3fs, terminating tree", child.pid, time.monotonic() - started)
        await child.terminate_tree(timeout=max(0.0, deadline - time.monotonic()))
    if child.alive:
        logger.warning("Chrome pid=%d exit unconfirmed after %.3fs", child.pid, time.monotonic() - started)
        return False
    logger.debug("Chrome pid=%d exited after %.3fs", child.pid, time.monotonic() - started)
    await asyncio.to_thread(cleanup_profile, launch.profile_dir)
    if launch.profile_dir.exists():
        logger.warning("Chrome pid=%d exited but profile cleanup is pending", child.pid)
    else:
        logger.debug("Chrome pid=%d profile removed after %.3fs", child.pid, time.monotonic() - started)
    return True
