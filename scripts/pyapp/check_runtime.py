# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise the actual offline executable in a disposable directory on each release target."""

from __future__ import annotations

# This standalone test runs only the binary built by this job.
# ruff: noqa: S101, S603, T201
import os
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def check(binary: Path, home: Path) -> None:
    runtime = home / "runtime"
    local, roaming = home / "AppData/Local", home / "AppData/Roaming"
    for folder in (local, roaming):
        folder.mkdir(parents=True)
    env = dict(
        os.environ,
        HOME=str(home),
        USERPROFILE=str(home),
        APPDATA=str(roaming),
        LOCALAPPDATA=str(local),
        XDG_CACHE_HOME=str(home / "cache"),
        XDG_DATA_HOME=str(home / "data"),
        PYAPP_INSTALL_DIR_CHRYS=str(runtime),
    )
    marker = runtime / ".icode-ready"
    python = runtime / "python"
    interpreter = python / ("python.exe" if os.name == "nt" else "bin/python3")
    alias = interpreter.with_name("chrys-runtime.exe" if os.name == "nt" else "chrys-runtime")
    other = home / "previous"
    data = home / ".chrys" / "settings"
    data.parent.mkdir()
    for path in (other, data):
        path.write_text("preserve", encoding="utf-8")

    def run(*args: str) -> str:
        return subprocess.check_output([binary, *args], env=env, cwd=home, timeout=360, text=True).strip()

    # Kill after unpacking actually starts. No timing guess about how long a
    # particular runner will take, and no pre-created final directory.
    with subprocess.Popen([binary, "--version"], env=env, cwd=home) as child:
        try:
            deadline = time.monotonic() + 60
            while not any(home.glob(".icode-stage-*/python")):
                if child.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("did not observe staged extraction")
                time.sleep(0.005)
        finally:
            child.kill()
    assert not runtime.exists()

    with ThreadPoolExecutor(max_workers=3) as workers:
        versions = list(workers.map(run, ["--version"] * 3))
    assert versions[0] and len(set(versions)) == 1
    assert marker.is_file() and alias.is_file() and interpreter.is_file()
    assert not list(home.glob(".icode-incomplete-*"))

    # A healthy legacy installation and a missing alias must not trigger extraction.
    identity = marker.read_bytes()
    marker.unlink()
    sentinel = runtime / "keep"
    sentinel.touch()
    original = interpreter.stat()
    assert run("--version") == versions[0]
    alias.unlink()
    assert run("--version") == versions[0]
    assert alias.is_file() and sentinel.exists() and not marker.exists()
    assert os.path.samestat(original, interpreter.stat())

    # A present marker must not mask a missing interpreter or damaged library.
    marker.write_bytes(identity)
    # Hold a real interpreter open across Unix exec / Windows spawn. Only
    # this disposable site-packages gets the synchronization hook.
    site = next(python.glob("Lib/site-packages" if os.name == "nt" else "lib/python*/site-packages"))
    hook = site / "hold_test.pth"
    hook.write_text(
        'import os, sys; os.getenv("HOLD_RUNTIME") and (open("running", "w").close(), sys.stdin.readline())\n',
        encoding="ascii",
    )
    with subprocess.Popen(
        [binary, "--version"], env=dict(env, HOLD_RUNTIME="1"), cwd=home, stdin=subprocess.PIPE
    ) as live:
        try:
            deadline = time.monotonic() + 60
            while not (home / "running").exists():
                if live.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("interpreter did not start")
                time.sleep(0.01)
            marker.write_bytes(b"damaged")
            blocked = subprocess.run(
                [binary, "--version"], cwd=home, env=env, capture_output=True, timeout=30, check=False
            )
            assert blocked.returncode and b"runtime in use" in blocked.stderr
            assert sentinel.exists() and not list(home.glob(".icode-incomplete-*"))
        finally:
            marker.write_bytes(identity)
            live.communicate(b"\n", timeout=30)
    assert live.returncode == 0
    hook.unlink()

    interpreter.unlink()
    assert "install" in run("install", "--help")
    assert interpreter.is_file() and not sentinel.exists()
    assert len(list(home.glob(".icode-incomplete-*/runtime/keep"))) == 1
    if os.name == "nt":
        library = next(python.glob("python3??.dll"))
        assert (python / "chrys-runtimew.exe").is_file()
    else:
        library = next(
            (python / "lib").glob("libpython3.*.dylib" if sys.platform == "darwin" else "libpython3.*.so.1.0")
        )
    size = library.stat().st_size
    library.write_bytes(b"incomplete")
    assert "uninstall" in run("uninstall", "--help")
    assert library.stat().st_size == size and run("--version") == versions[0]
    assert len(list(home.glob(".icode-incomplete-*"))) == 2
    for path in (other, data):
        assert path.read_text(encoding="utf-8") == "preserve"


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Runtime checks require Python assertions")
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(sys.argv[1]).resolve(), Path(tmp))
    print("Offline runtime recovery passed")
