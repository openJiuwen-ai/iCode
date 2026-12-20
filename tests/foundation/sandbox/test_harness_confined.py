# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Under ``CHRYS_TEST_SANDBOX=1`` the runner really is confined (else the full-suite run proves nothing)."""

from __future__ import annotations

import asyncio
import os
import subprocess
from pathlib import Path

import pytest

from chrys.foundation.sandbox.process import client as sandbox_client
from chrys.foundation.sandbox.process import policy
from tests.support import sandbox_harness

pytestmark = pytest.mark.skipif(
    os.environ.get(sandbox_harness.ENV) != "1", reason="only under the sandboxed full-suite run"
)


def test_the_runner_is_confined() -> None:
    assert sandbox_client.runtime() is not None
    assert sandbox_client.status().label() == "active"
    assert sandbox_client.status_line() is None  # imposed by the harness, not requested by a command
    with pytest.raises(PermissionError):
        os.listdir(policy.home())
    result = subprocess.run(["ls", policy.home()], capture_output=True, stdin=subprocess.DEVNULL, check=False)
    assert result.returncode != 0
    assert os.listdir(sandbox_harness.REPO_ROOT)  # the workspace stays readable


def test_real_confinement_survives_per_test_guard_isolation(tmp_path: Path) -> None:
    from chrys.foundation import guard
    from chrys.foundation.platform.files import atomic_write_owner_only_text

    # Logical policy remains isolated, but an irreversible kernel restriction
    # must stay visible to secure filesystem operations in this process.
    assert not guard.current().active
    assert guard._launch_decision is None
    assert guard.confined()
    target = tmp_path / "owner-only.txt"
    atomic_write_owner_only_text(target, "saved under the real sandbox")
    assert target.read_text() == "saved under the real sandbox"


async def test_terminal_handoff_survives_per_test_guard_isolation(tmp_path: Path) -> None:
    from chrys.app.tui.terminal.pty_process import spawn_pty_process
    from chrys.foundation import guard
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    assert not guard.current().active
    assert guard.confined()
    process = await spawn_pty_process(
        ["/bin/sh", "-c", "printf controlling-terminal > /dev/tty"],
        env={"HOME": str(tmp_path), "PATH": os.defpath},
        cwd=str(tmp_path),
        columns=80,
        lines=24,
    )
    chunks = []
    try:
        async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
            while chunk := await process.read():
                chunks.append(chunk)
    finally:
        process.kill()
        await process.close()
    assert "".join(chunks) == "controlling-terminal"
