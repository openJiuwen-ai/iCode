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

    def profile(root: Path) -> dict[str, str]:
        local, roaming = root / "AppData/Local", root / "AppData/Roaming"
        for folder in (local, roaming):
            folder.mkdir(parents=True)
        return dict(
            os.environ,
            HOME=str(root),
            USERPROFILE=str(root),
            APPDATA=str(roaming),
            LOCALAPPDATA=str(local),
            XDG_CACHE_HOME=str(root / "cache"),
            XDG_DATA_HOME=str(root / "data"),
            PYAPP_INSTALL_DIR_CHRYS=str(runtime),
        )

    env = profile(home)
    other_cache = profile(home / "alternate")
    marker = runtime / ".icode-ready"
    python = runtime / "python"
    interpreter = python / ("python.exe" if os.name == "nt" else "bin/python3")
    alias = interpreter.with_name("chrys-runtime.exe" if os.name == "nt" else "chrys-runtime")
    other = home / "previous"
    data = home / ".chrys" / "settings"
    data.parent.mkdir()
    for path in (other, data):
        path.write_text("preserve", encoding="utf-8")

    def run(*args: str, profile_env: dict[str, str] = env, mask: int = -1) -> str:
        return subprocess.check_output(
            [binary, *args],
            env=profile_env,
            cwd=home,
            timeout=360,
            text=True,
            stdin=subprocess.DEVNULL,
            umask=mask if os.name == "posix" else -1,
        ).strip()

    # Kill after unpacking actually starts. No timing guess about how long a
    # particular runner will take, and no pre-created final directory.
    def interrupt() -> Path:
        before = set(home.glob(".icode-stage-*"))
        with subprocess.Popen([binary, "--version"], env=env, cwd=home, stdin=subprocess.DEVNULL) as child:
            try:
                deadline = time.monotonic() + 60
                while True:
                    for path in set(home.glob(".icode-stage-*")) - before:
                        if (path / "runtime/python").is_dir():
                            return path
                    if child.poll() is not None or time.monotonic() > deadline:
                        raise RuntimeError("did not observe staged extraction")
                    time.sleep(0.005)
            finally:
                child.kill()

    def concurrent_starts() -> str:
        with ThreadPoolExecutor(max_workers=3) as workers:
            starts = [workers.submit(run, "--version", profile_env=current) for current in (env, env, other_cache)]
            versions = [start.result() for start in starts]
        assert versions[0] and len(set(versions)) == 1
        return versions[0]

    # Hold a real stage lock across another interruption and a successful
    # retry. Neither a matching name nor a copied marker proves ownership.
    held = interrupt()
    assert not runtime.exists()
    untouched = home / ".icode-stage-custom"
    (untouched / "runtime").mkdir(parents=True)
    keep = untouched / "runtime/keep"
    keep.touch()
    with (held / ".owner").open("r+b") as lock:
        identity_bytes = lock.read()
        lock.seek(0)
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        abandoned = interrupt()
        assert keep.exists() and not runtime.exists()
        (untouched / ".owner").write_bytes(identity_bytes)
        version = concurrent_starts()
        assert not abandoned.exists() and (held / "runtime/python").is_dir()
    assert keep.exists()
    assert marker.is_file() and alias.is_file() and interpreter.is_file()
    assert not list(home.glob(".icode-incomplete-*"))

    # A healthy legacy installation and a missing alias must not trigger extraction.
    identity = marker.read_bytes()
    marker.unlink()
    sentinel = runtime / "keep"
    sentinel.touch()
    original = interpreter.stat()
    assert run("--version") == version
    alias.unlink()
    assert concurrent_starts() == version
    assert interpreter.stat().st_size == original.st_size
    assert alias.is_file() and sentinel.exists() and not marker.exists()
    assert os.path.samestat(original, interpreter.stat())
    assert held.exists()  # healthy starts do not sweep siblings

    # An override previously used for a different bundle stays untouched.
    marker.write_bytes(b"other-release")
    wrong = subprocess.run([binary, "--version"], cwd=home, env=env, capture_output=True, timeout=30, check=False)
    assert wrong.returncode and b"without a matching marker" in wrong.stderr
    assert sentinel.exists() and not list(home.glob(".icode-incomplete-*"))
    marker.write_bytes(identity)

    # Hold a real interpreter open across Unix exec / Windows spawn. Only
    # this disposable site-packages gets the synchronization hook.
    site = next(python.glob("Lib/site-packages" if os.name == "nt" else "lib/python*/site-packages"))
    hook = site / "hold_test.pth"
    hook.write_text(
        'import os, sys, pathlib; os.getenv("HOLD_RUNTIME") and (pathlib.Path("running").write_text('
        'os.path.basename(sys.executable), encoding="utf-8"), sys.stdin.readline())\n',
        encoding="ascii",
    )

    def check_busy(*search_only: Path) -> None:
        running = home / "running"
        running.unlink(missing_ok=True)
        modes = {path: path.stat().st_mode for path in search_only}
        for path in modes:
            path.chmod(0o111)
        with subprocess.Popen(
            [binary, "--version"], env=dict(env, HOLD_RUNTIME="1"), cwd=home, stdin=subprocess.PIPE
        ) as live:
            try:
                deadline = time.monotonic() + 60
                while not running.exists():
                    if live.poll() is not None or time.monotonic() > deadline:
                        raise RuntimeError("interpreter did not start")
                    time.sleep(0.01)
                if search_only:
                    # The repairing launcher can now open the root. It must
                    # still respect the lock acquired with narrower access.
                    for path, mode in modes.items():
                        path.chmod(mode)
                else:
                    # Sharing a cache does not mean sharing an installation. Repair a
                    # second, incomplete directory while the first one is still live.
                    second = home / "second"
                    second.mkdir()
                    (second / ".icode-ready").write_bytes(identity)
                    (second / "partial").touch()
                    other_env = dict(env, PYAPP_INSTALL_DIR_CHRYS=str(second))
                    assert "install" in run("install", "--help", profile_env=other_env)
                    assert (second / interpreter.relative_to(runtime)).is_file()
                    assert held.exists()  # same bundle but a different installation
                    assert len(list(home.glob(".icode-incomplete-*/runtime/partial"))) == 1

                # Conversely, a different cache must not authorize replacing the
                # same runtime, even when the interpreter link itself disappears.
                entry = interpreter if search_only else site / "chrys/app/cli/app.py"
                saved = entry.rename(home / "saved")
                try:
                    blocked = subprocess.run(
                        [binary, "--version"], cwd=home, env=other_cache, capture_output=True, timeout=30, check=False
                    )
                    assert blocked.returncode and b"runtime in use" in blocked.stderr, blocked.stderr
                    assert sentinel.exists() and len(list(home.glob(".icode-incomplete-*"))) == 1
                finally:
                    saved.rename(entry)
            finally:
                for path, mode in modes.items():
                    path.chmod(mode)
                live.communicate(b"\n", timeout=30)
        assert live.returncode == 0
        assert running.read_text(encoding="utf-8") == alias.name

    check_busy()
    if os.name == "posix":
        check_busy(runtime)
        check_busy(runtime, python, interpreter.parent)
    hook.unlink()

    # Even a valid marker and a working hard-linked alias must not mask
    # the loss of just the interpreter in an otherwise complete tree.
    if os.name == "posix":
        runtime.chmod(0o750)
        marker.chmod(0o640)
    interpreter.unlink()
    repair_env = dict(env, PYAPP_INSTALL_DIR_CHRYS=runtime.name) if os.name == "posix" else env
    assert "install" in run("install", "--help", mask=0o022, profile_env=repair_env)
    assert not held.exists() and keep.exists()
    if os.name == "posix":
        assert runtime.stat().st_mode & 0o777 == 0o750
        assert marker.stat().st_mode & 0o777 == 0o640
        runtime.chmod(0o755)
        marker.chmod(0o644)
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
    assert "uninstall" in run("uninstall", "--help", mask=0o077)
    if os.name == "posix":
        assert runtime.stat().st_mode & 0o777 == 0o755
        assert marker.stat().st_mode & 0o777 == 0o644
    assert library.stat().st_size == size and run("--version") == version
    assert len(list(home.glob(".icode-incomplete-*"))) == 3
    assert len(list(home.glob(".icode-incomplete-*/runtime/keep"))) == 1
    if os.name == "posix":
        # Simulate interruption between tar's last write and chmod. The
        # interpreter still has the expected size but cannot be executed.
        alias.unlink()
        interpreter.chmod(0o644)
        assert run("--version") == version
        assert os.access(interpreter, os.X_OK) and os.access(alias, os.X_OK)
        assert len(list(home.glob(".icode-incomplete-*"))) == 4

        # HOME/XDG_DATA_HOME isolate the real default layout on Unix. Windows
        # known folders can ignore environment overrides, so leave them alone.
        legacy_home = home / "legacy"
        legacy_env = profile(legacy_home)
        del legacy_env["PYAPP_INSTALL_DIR_CHRYS"]
        assert run("--version", profile_env=legacy_env) == version
        (ready,) = legacy_home.rglob(".icode-ready")
        legacy = ready.parent
        ready.unlink()
        legacy.chmod(0o750)
        previous = legacy.parent / "0.0.1"
        previous.mkdir()
        (previous / "keep").touch()
        parent_mode = legacy.parent.stat().st_mode
        try:
            if sys.platform == "darwin":
                # A shared install can allow traversal and renames without
                # listing either the version or its parent.
                legacy.parent.chmod(0o311)
                mode = legacy.stat().st_mode
                try:
                    legacy.chmod(0o111)
                    assert run("--version", profile_env=legacy_env) == version
                    assert not ready.exists()
                finally:
                    legacy.chmod(mode)
            (legacy / "python").rename(legacy_home / "moved-python")
            assert "install" in run("install", "--help", profile_env=legacy_env, mask=0o077)
            assert legacy.stat().st_mode & 0o777 == 0o750
            assert ready.stat().st_mode & 0o444 == 0o444
            assert ready.stat().st_gid == legacy.stat().st_gid
        finally:
            legacy.parent.chmod(parent_mode)
        assert ready.read_bytes() == identity and (legacy / interpreter.relative_to(runtime)).is_file()
        assert (previous / "keep").exists()
        assert len(list(legacy.parent.glob(".icode-incomplete-*/runtime"))) == 1
    for path in (other, data):
        assert path.read_text(encoding="utf-8") == "preserve"


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Runtime checks require Python assertions")
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(sys.argv[1]).resolve(), Path(tmp))
    print("Offline runtime recovery passed")
