# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The real Windows PTY boundary: native EOF, descendant teardown and executable quoting."""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import threading
import venv
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
from pathlib import Path

import psutil
import pytest

from chrys.app.tui.terminal.pty_process import PtyProcess, spawn_pty_process
from chrys.foundation.platform import get_platform
from tests.support.waiting import DEFAULT_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for

pytestmark = pytest.mark.skipif(not get_platform().is_windows, reason="Requires real Windows ConPTY")


@pytest.fixture
def native_environment(tmp_path: Path) -> dict[str, str]:
    home = tmp_path / "home"
    appdata = home / "AppData" / "Roaming"
    appdata.mkdir(parents=True)
    return {
        **os.environ,
        "HOME": str(home),
        "USERPROFILE": str(home),
        "APPDATA": str(appdata),
        "PYTHONUTF8": "1",
        "PYTHONIOENCODING": "utf-8",
    }


@dataclass
class _NativeProgram:
    process: PtyProcess
    readers: list[threading.Thread]
    identities: list[psutil.Process] = field(default_factory=list)

    async def capture_pid(self, output: str, prefix: str) -> psutil.Process:
        match = re.search(re.escape(prefix) + r"(\d+)\|", output)
        assert match is not None, output
        identity = await asyncio.to_thread(psutil.Process, int(match[1]))
        assert identity.is_running()
        self.identities.append(identity)
        return identity

    async def read_pids(self, *prefixes: str, initial: str = "") -> str:
        output = initial
        async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
            while not all(re.search(re.escape(prefix) + r"\d+\|", output) for prefix in prefixes):
                chunk = await self.process.read()
                assert chunk, f"Program exited before {prefixes!r}: {output!r}"
                output += chunk
        return output

    async def read_to_eof(self) -> str:
        chunks: list[str] = []
        async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
            while chunk := await self.process.read():
                chunks.append(chunk)
        return "".join(chunks)


@asynccontextmanager
async def _run_python(
    code: str,
    environment: Mapping[str, str],
    cwd: Path,
    *,
    executable: Path = Path(sys.executable),
    arguments: Sequence[str] = (),
) -> AsyncIterator[_NativeProgram]:
    before = set(threading.enumerate())
    process = await spawn_pty_process(
        [str(executable), "-c", code, *arguments], env=environment, cwd=str(cwd), columns=160, lines=32
    )
    readers = [thread for thread in set(threading.enumerate()) - before if thread.name == "chrys-winpty-reader"]
    program = _NativeProgram(process, readers)
    try:
        yield program
    finally:
        try:
            process.kill()
            await process.close()
        finally:
            try:
                for identity in program.identities:
                    if identity.is_running():
                        # Windows can reject TerminateProcess while an owned process is exiting.
                        with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
                            identity.kill()
                _, alive = await asyncio.to_thread(psutil.wait_procs, program.identities, timeout=ENGINE_TURN_TIMEOUT)
                assert not alive, "Native child processes survived teardown"
            finally:
                for reader in readers:
                    await asyncio.to_thread(reader.join, ENGINE_TURN_TIMEOUT)
                    assert not reader.is_alive(), "Native PTY reader survived teardown"


async def test_windows_native_exit_drains_output_before_eof(native_environment: dict[str, str], tmp_path: Path) -> None:
    code = (
        "import os, sys\n"
        "print(f'NATIVE_ROOT:{os.getpid()}|', flush=True)\n"
        "sys.stdin.readline()\n"
        "for index in range(2000): print(f'NATIVE_ROW:{index:04d}|')\n"
        "print('NATIVE_TAIL|', flush=True)\n"
    )
    async with _run_python(code, native_environment, tmp_path) as program:
        initial = await program.read_pids("NATIVE_ROOT:")
        root = await program.capture_pid(initial, "NATIVE_ROOT:")
        assert await program.process.write("continue\r") is True
        output = await program.read_to_eof()
        assert re.findall(r"NATIVE_ROW:(\d{4})\|", output) == [f"{index:04d}" for index in range(2000)]
        assert "NATIVE_TAIL|" in output
        assert await program.process.read() == ""
        await wait_for(lambda: not root.is_running(), timeout=ENGINE_TURN_TIMEOUT)


async def test_windows_native_forced_close_ends_a_background_child(
    native_environment: dict[str, str], tmp_path: Path
) -> None:
    child_code = "import os, threading\nprint(f'NATIVE_CHILD:{os.getpid()}|', flush=True)\nthreading.Event().wait()\n"
    code = (
        "import os, subprocess, sys\n"
        "print(f'NATIVE_ROOT:{os.getpid()}|', flush=True)\n"
        f"child = subprocess.Popen([sys.executable, '-c', {child_code!r}], stdin=subprocess.DEVNULL)\n"
        "sys.stdin.readline()\n"
    )
    async with _run_python(code, native_environment, tmp_path) as program:
        initial = await program.read_pids("NATIVE_ROOT:")
        root = await program.capture_pid(initial, "NATIVE_ROOT:")
        output = await program.read_pids("NATIVE_CHILD:", initial=initial)
        child = await program.capture_pid(output, "NATIVE_CHILD:")
        assert program.readers
        program.process.kill()
        await program.process.close()
        await wait_for(
            lambda: (
                not root.is_running()
                and not child.is_running()
                and all(not reader.is_alive() for reader in program.readers)
            ),
            timeout=ENGINE_TURN_TIMEOUT,
            description="Native PTY shutdown ends its child tree and reader",
        )
        assert await program.process.read() == ""


async def test_windows_native_root_exit_does_not_wait_for_a_noisy_background_child(
    native_environment: dict[str, str], tmp_path: Path
) -> None:
    child_code = (
        "import os, sys, threading\n"
        "print(f'NATIVE_CHILD:{os.getpid()}|', flush=True)\n"
        "sys.stdin.readline()\n"
        # Cadence is part of the background producer's behavior, not a test-readiness wait.
        "while True:\n os.write(1, b'NATIVE_NOISE:0|\\n')\n threading.Event().wait(0.03)\n"
    )
    code = (
        "import os, subprocess, sys\n"
        "print(f'NATIVE_ROOT:{os.getpid()}|', flush=True)\n"
        f"child = subprocess.Popen([sys.executable, '-c', {child_code!r}], stdin=subprocess.PIPE)\n"
        "sys.stdin.readline()\n"
        "child.stdin.write(b'noise\\n'); child.stdin.close()\n"
        "sys.stdin.readline()\n"
    )
    async with _run_python(code, native_environment, tmp_path) as program:
        initial = await program.read_pids("NATIVE_ROOT:")
        root = await program.capture_pid(initial, "NATIVE_ROOT:")
        output = await program.read_pids("NATIVE_CHILD:", initial=initial)
        child = await program.capture_pid(output, "NATIVE_CHILD:")
        assert await program.process.write("noise\r") is True
        await program.read_pids("NATIVE_NOISE:")
        assert program.readers
        assert await program.process.write("exit\r") is True
        # The root exits naturally, but its descendant keeps the output channel busy.
        async with asyncio.timeout(DEFAULT_WAIT_TIMEOUT):
            await program.read_to_eof()
        await program.process.close()
        await wait_for(
            lambda: (
                not root.is_running()
                and not child.is_running()
                and all(not reader.is_alive() for reader in program.readers)
            ),
            timeout=ENGINE_TURN_TIMEOUT,
            description="Natural root exit releases its noisy child and reader",
        )


async def test_windows_native_spaced_executable_preserves_arguments(
    native_environment: dict[str, str], tmp_path: Path
) -> None:
    environment = tmp_path / "Python With Spaces"
    await asyncio.to_thread(venv.EnvBuilder(with_pip=False).create, environment)
    executable = environment / "Scripts" / "python.exe"
    arguments = ["two words", 'quote"inside', "中文😀", ""]
    code = (
        "import json, os, sys\n"
        "print(f'NATIVE_ROOT:{os.getpid()}|', flush=True)\n"
        "sys.stdin.readline()\n"
        "print('NATIVE_ARGS:' + json.dumps(sys.argv[1:]) + '|', flush=True)\n"
    )
    async with _run_python(code, native_environment, tmp_path, executable=executable, arguments=arguments) as program:
        initial = await program.read_pids("NATIVE_ROOT:")
        root = await program.capture_pid(initial, "NATIVE_ROOT:")
        assert await program.process.write("continue\r") is True
        output = await program.read_to_eof()
        match = re.search(r"NATIVE_ARGS:(\[.*?\])\|", output)
        assert match is not None, output
        assert json.loads(match[1]) == arguments
        await wait_for(lambda: not root.is_running(), timeout=ENGINE_TURN_TIMEOUT)
