# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Atomic staged screenshot persistence and temp-dir cleanup (zero chrys/CDP)."""

from __future__ import annotations

import asyncio
import contextlib
import os
import secrets
import tempfile
from collections.abc import Callable
from pathlib import Path

from .protocol import BrowserError, ScreenshotOutcome

_MIME_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}


def _write_existing(path: Path, data: bytes) -> None:
    with path.open("wb") as fh:
        fh.write(data)


def consume_task_exception(task: asyncio.Task[None]) -> None:
    if not task.cancelled():
        task.exception()


class ScreenshotStore:
    def __init__(self) -> None:
        self._dirs: dict[object, tempfile.TemporaryDirectory[str]] = {}
        self._writes: dict[object, set[asyncio.Task[None]]] = {}
        self._pending_dirs: set[tempfile.TemporaryDirectory[str]] = set()
        self._seq = 0

    def temp_dir(self, owner: object) -> tempfile.TemporaryDirectory[str] | None:
        return self._dirs.get(owner)

    async def save(
        self, owner: object, session_dir: Path | None, out: ScreenshotOutcome, *, can_publish: Callable[[], bool]
    ) -> tuple[Path, str]:
        self._seq += 1
        name = f"shot-{self._seq:03d}-{secrets.token_hex(3)}.{_MIME_EXT.get(out.mime_type, 'png')}"
        if session_dir is not None:
            dest_dir, rel = session_dir / "screenshots", f"screenshots/{name}"
            dest_dir.mkdir(parents=True, exist_ok=True)
        else:
            if (tmp_dir := self._dirs.get(owner)) is None:
                tmp_dir = self._dirs[owner] = tempfile.TemporaryDirectory(prefix="icode-browser-shots-")
            dest_dir, rel = Path(tmp_dir.name), name
        fd, tmp_str = tempfile.mkstemp(prefix=".tmp-", suffix=".part", dir=dest_dir)
        os.close(fd)
        tmp_path, final_path = Path(tmp_str), dest_dir / name
        abandoned, pending = False, self._writes.setdefault(owner, set())

        async def _job() -> None:
            try:
                await asyncio.to_thread(_write_existing, tmp_path, out.data)
                if not abandoned and can_publish():
                    os.replace(tmp_path, final_path)
            finally:
                with contextlib.suppress(OSError):
                    tmp_path.unlink(missing_ok=True)
                pending.discard(job)

        job = asyncio.get_running_loop().create_task(_job())
        job.add_done_callback(consume_task_exception)
        pending.add(job)
        try:
            await asyncio.shield(job)
        except asyncio.CancelledError:
            abandoned = True
            raise
        if not can_publish():
            raise BrowserError("not_found", "Browser closed while saving screenshot.")
        return final_path.resolve(), rel

    async def release_owner(self, owner: object) -> None:
        if pending := self._writes.pop(owner, None):
            await asyncio.gather(*list(pending), return_exceptions=True)
        if (tmp := self._dirs.pop(owner, None)) is not None:
            self._pending_dirs.add(tmp)
            with contextlib.suppress(OSError):
                await asyncio.to_thread(tmp.cleanup)
                self._pending_dirs.discard(tmp)

    def cleanup_all_sync(self) -> None:
        dirs = set(self._pending_dirs) | set(self._dirs.values())
        self._dirs, self._writes, self._pending_dirs = {}, {}, set()
        for tmp in dirs:
            with contextlib.suppress(Exception):
                tmp.cleanup()
