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
    deadline: float | None = None,
) -> tuple[bool, str]:
    """Close CDP + Chrome process tree + temp profile within a single shared monotonic deadline.

    Returns ``(confirmed_dead, warning)``. Never runs an extra blocking sync wait on timeout.
    """
    end = deadline if deadline is not None else time.monotonic() + max(0.05, budget_s)

    def _rem() -> float:
        return max(0.0, end - time.monotonic())

    warnings: list[str] = []
    if client is not None and not client.closed:
        if (r := _rem()) > 0:
            close_cmd_t = min(1.5, max(0.05, r * 0.35))
            with contextlib.suppress(Exception):
                await asyncio.wait_for(client.send("Browser.close", {}, timeout=close_cmd_t), timeout=close_cmd_t)
        if (r := _rem()) > 0:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(client.aclose(), timeout=min(0.5, r))

    if launch is None:
        return True, ""

    proc = launch.child
    if proc.alive and (r := _rem()) > 0:
        try:
            await asyncio.wait_for(proc.terminate_tree(timeout=r), timeout=r)
        except TimeoutError:
            warnings.append("process_stop_timeout")
        except Exception as exc:  # noqa: BLE001 — teardown must continue to liveness check
            warnings.append(f"process_stop_error: {exc}")

    if proc.alive:
        warnings.append(f"chrome_pid_{proc.pid}_still_alive")
        return False, "; ".join(warnings)

    prof_warn = await asyncio.to_thread(_cleanup_profile_with_warning, launch.profile_dir, max_wait_s=_rem())
    if prof_warn:
        warnings.append(prof_warn)
    return True, "; ".join(warnings)


def _cleanup_profile_with_warning(profile: Path | None, *, max_wait_s: float | None = None) -> str:
    if profile is None or not Path(profile).exists():
        return ""
    warnings: list[str] = []
    try:
        if max_wait_s is None:
            cleanup_profile(profile)
        else:
            retries = max(1, min(12, int(max_wait_s / 0.08) + 1))
            cleanup_profile(profile, retries=retries)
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
