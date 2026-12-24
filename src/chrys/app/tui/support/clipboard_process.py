# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bound native clipboard calls by owning and retiring their helper process."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
from collections.abc import Callable
from contextvars import ContextVar
from pathlib import Path
from typing import Literal

from chrys.foundation.platform import clipboard_worker as worker
from chrys.foundation.platform.process import ManagedStdioProcess, spawn_managed_stdio_process
from chrys.foundation.util.once_close import close_after_failure

logger = logging.getLogger(__name__)

_START_TIMEOUT_SECONDS = 5.0
# Leave room for a slow previous owner after contention. Keep shutdown
# bounded, with time for a stalled worker to retire and a queued copy to run.
_WRITE_TIMEOUT_SECONDS = worker.OPEN_RETRY_SECONDS + 1.75
_STOP_TIMEOUT_SECONDS = 0.5
DRAIN_TIMEOUT_SECONDS = _WRITE_TIMEOUT_SECONDS + _STOP_TIMEOUT_SECONDS + 2.0
_unconfirmed_exit = False

type PendingAction = Literal["take", "peek"]
pending_copy: ContextVar[Callable[[PendingAction], str | None]] = ContextVar("pending_copy", default=lambda _: None)


def _worker_python_flags() -> tuple[str, ...]:
    # Preserve the interpreter's actual isolation policy: PyApp uses -I,
    # while ordinary user-site and PYTHONPATH installs must remain available.
    if sys.flags.isolated:
        return ("-I",)
    flags = ["-P"]
    if sys.flags.ignore_environment:
        flags.append("-E")
    if sys.flags.no_user_site:
        flags.append("-s")
    return tuple(flags)


def _worker_environment() -> dict[str, str]:
    env = dict(os.environ)
    if not sys.flags.ignore_environment and env.get("PYTHONPATH"):
        # CPython already resolved explicit PYTHONPATH entries at startup.
        # Reuse those search paths across both helper and TUI workdir changes,
        # excluding the implicit script/cwd entry that the helper's -P forbids.
        search_path = sys.path if sys.flags.safe_path else sys.path[1:]
        env["PYTHONPATH"] = os.pathsep.join(os.path.abspath(path) for path in search_path)
    return env


def copy_windows_text(text: str) -> None:
    """Run from the serial clipboard thread, never the UI's event loop."""
    if _unconfirmed_exit:
        raise OSError("Clipboard worker exit was not confirmed; restart the application before copying again")
    asyncio.run(_copy(text))


async def _stop(process: ManagedStdioProcess) -> None:
    """A kill request alone is not proof that an old write can no longer run."""
    global _unconfirmed_exit
    try:
        process.kill_tree()
        async with asyncio.timeout(_STOP_TIMEOUT_SECONDS):
            await process.wait()
    except BaseException:
        # Keep failing promptly, rather than queueing forever or permitting
        # another writer to race a process whose death was not confirmed.
        _unconfirmed_exit = True
        raise


async def _retire(process: ManagedStdioProcess) -> None:
    try:
        if process.returncode is None:
            await _stop(process)
    finally:
        process.close_transports()


async def _copy(text: str) -> None:
    pending = pending_copy.get()
    process: ManagedStdioProcess | None = None
    copied = False
    phase = "startup"
    started = time.monotonic()
    try:
        async with asyncio.timeout(_START_TIMEOUT_SECONDS):
            # The managed Windows child joins a kill-on-close Job before it
            # runs. Parent death therefore cannot leave a late clipboard write.
            process = await spawn_managed_stdio_process(
                sys.executable,
                *_worker_python_flags(),
                "-m",
                "chrys.foundation.platform.clipboard_worker",
                cwd=str(Path(sys.executable).parent),
                env=_worker_environment(),
                limit=64 * 1024,
            )
            # Cold interpreter startup may be slow (for example, antivirus
            # scanning). Start the native deadline only after imports finish.
            if await process.stdout.readexactly(1) != worker.READY:
                raise OSError("Clipboard worker did not become ready")
        # Until the helper receives a payload it can write any selection.
        if (latest := pending("take")) is not None:
            text = latest
        phase = "write"
        started = time.monotonic()
        async with asyncio.timeout(_WRITE_TIMEOUT_SECONDS):
            process.stdin.write(json.dumps(text, ensure_ascii=False).encode("utf-8") + b"\n")
            await process.stdin.drain()
            while (status := await process.stdout.read(1)) == worker.BUSY:
                if pending("peek") is not None:
                    # The payload is fixed. Leave the new copy its full retry window.
                    return
                process.stdin.write(worker.RETRY)
                await process.stdin.drain()
            copied = status == worker.COPIED
            process.close_stdin()
            result = await process.wait()
    except Exception as error:
        # Once the worker acknowledges the write, only interpreter teardown
        # remains. Its failure cannot undo the copy or justify retrying it.
        logger.debug(
            "Windows clipboard %s %s after %.0f ms (%s)",
            "exit" if copied else phase,
            "timeout" if isinstance(error, TimeoutError) else "failure",
            (time.monotonic() - started) * 1000,
            type(error).__name__,
        )
        if not copied:
            raise
    else:
        if not copied:
            reason = "busy" if result == worker.BUSY_EXIT else "worker exit"
            logger.debug(
                "Windows clipboard %s after %.0f ms (status %d)", reason, (time.monotonic() - started) * 1000, result
            )
            if result == worker.BUSY_EXIT:
                raise PermissionError("System clipboard is busy")
            raise OSError(f"Clipboard worker exited with status {result}")
    finally:
        if process is not None:
            # Preserve both the write result and caller cancellation. _stop
            # blocks future workers if it cannot confirm this one's exit.
            await close_after_failure(_retire(process))
