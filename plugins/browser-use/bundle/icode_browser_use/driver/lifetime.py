# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Browser process and temporary profile lifecycle owner (shared close deadline)."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from pathlib import Path

from ..cdp import CDPClient, LaunchResult, cleanup_profile

logger = logging.getLogger(__name__)


async def shutdown_browser_gracefully(
    client: CDPClient | None,
    launch: LaunchResult | None,
    *,
    budget_s: float = 5.0,
) -> tuple[bool, str]:
    """Close CDP + Chrome process tree + temp profile within a single shared deadline.

    Returns ``(confirmed_dead, warning)``.
    """
    deadline = time.monotonic() + max(0.5, budget_s)
    warnings: list[str] = []
    if client is not None:
        rem = max(0.2, deadline - time.monotonic())
        with contextlib.suppress(Exception):
            await asyncio.wait_for(client.send("Browser.close", {}, timeout=min(1.5, rem)), timeout=min(1.8, rem))
        with contextlib.suppress(Exception):
            await asyncio.wait_for(client.aclose(), timeout=max(0.2, min(1.0, deadline - time.monotonic())))

    if launch is None:
        return True, ""

    proc = launch.child
    if proc.alive:
        rem = max(0.2, deadline - time.monotonic())
        try:
            await asyncio.wait_for(proc.terminate_tree(timeout=rem), timeout=rem + 0.5)
        except Exception as exc:  # noqa: BLE001 — teardown must continue to sync kill & profile cleanup
            warnings.append(f"process_stop_error: {exc}")
    if proc.alive:
        with contextlib.suppress(Exception):
            proc.terminate_tree_sync(timeout=1.0)

    if proc.alive:
        warnings.append(f"chrome_pid_{proc.pid}_still_alive")
        return False, "; ".join(warnings)

    prof_warn = _cleanup_profile_with_warning(launch.profile_dir)
    if prof_warn:
        warnings.append(prof_warn)
    return True, "; ".join(warnings)


def _cleanup_profile_with_warning(profile: Path | None) -> str:
    if profile is None or not Path(profile).exists():
        return ""
    warnings: list[str] = []
    try:
        cleanup_profile(profile)
    except OSError as exc:
        warnings.append(f"profile_cleanup_failed: {exc}")
    if Path(profile).exists():
        warnings.append(f"profile_cleanup_pending: {Path(profile).name}")
    return "; ".join(warnings)


def terminate_browser_sync(launch: LaunchResult | None) -> tuple[bool, str]:
    """Synchronous last-resort kill for cancellation/atexit teardown. Returns ``(confirmed_dead, warning)``."""
    if launch is None:
        return True, ""
    proc = launch.child
    with contextlib.suppress(Exception):
        proc.terminate_tree_sync(timeout=2.0)
    if proc.alive:
        return False, f"chrome_pid_{proc.pid}_still_alive"
    return True, _cleanup_profile_with_warning(launch.profile_dir)
