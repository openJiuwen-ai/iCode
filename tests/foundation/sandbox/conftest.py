# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real-kernel sandbox tests: every scenario runs in a fresh confined subprocess.

The test process itself is never confined (a confined pytest worker could not
read the test tree or the temp dirs of other tests). Each scenario is a script
run under ``python -c``; it enables the sandbox exactly as ``icode`` does and
prints one JSON line of results.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

import pytest

from chrys.foundation.sandbox.process.runtime import confine

SUPPORTED, MECHANISM = confine.available()
# Under CHRYS_TEST_SANDBOX the runner itself is confined, and a confined
# process can't confine children more loosely (macOS) — run these unconfined.
_CONFINED_RUNNER = os.environ.get("CHRYS_TEST_SANDBOX") == "1"
needs_kernel = pytest.mark.skipif(
    not SUPPORTED or _CONFINED_RUNNER,
    reason=f"no sandbox backend: {MECHANISM}" if not SUPPORTED else "the test runner itself is sandboxed",
)


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    """Start expensive subprocess suites alongside lightweight foundation tests on macOS CI."""
    if os.environ.get("CHRYS_TEST_SANDBOX_STARTUP_FIRST") != "1":
        return
    # Worksteal initially gives each worker a contiguous half. Keep the cold
    # compiler and repeated CLI launches together instead of racing each other.
    here = Path(__file__).parent
    first = {here / "test_broker_hardening.py", here / "test_storage_startup.py"}
    items.sort(key=lambda item: item.path not in first)


PRELUDE = r"""
import json, os, subprocess, sys
ROOT = sys.argv[1]
WS, OTHER, GRANT, CONFIG = (os.path.join(ROOT, d) for d in ("ws", "other", "granted", "config"))
from chrys.foundation.sandbox.process import bootstrap, client, policy
from chrys.foundation.sandbox.process.runtime import confine
results = {}
def check(name, fn):
    try:
        value = fn()
        value = list(value) if isinstance(value, tuple) else value
        results[name] = {"ok": True, "value": value if isinstance(value, (str, int, list, bool, type(None))) else repr(value)[:80]}
    except BaseException as exc:
        results[name] = {"ok": False, "error": type(exc).__name__, "detail": str(exc)[:200]}
def cat(path, **kw):
    return subprocess.run(["cat", path], capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL, **kw).stdout
_argv, STATUS = bootstrap.install_at_startup([*sys.argv[2:], "-C", WS], config_dir=__import__("pathlib").Path(CONFIG))
RT = client.runtime()
"""

EPILOGUE = r"""
results["__status__"] = {"ok": True, "value": STATUS.label()}
print("@@RESULT@@" + json.dumps(results))
"""


@dataclass
class Sandbox:
    root: Path

    @property
    def ws(self) -> Path:
        return self.root / "ws"

    @property
    def other(self) -> Path:
        return self.root / "other"

    @property
    def granted(self) -> Path:
        return self.root / "granted"

    def run(
        self,
        body: str,
        *,
        env: dict[str, str] | None = None,
        timeout: float = 60,
        flags: tuple[str, ...] = ("--sandbox",),
    ) -> dict:
        script = PRELUDE + body + EPILOGUE
        home = Path((env or {}).get("HOME", str(self.root / "home")))
        home.mkdir(parents=True, exist_ok=True)
        (home / ".ssh").mkdir(exist_ok=True)
        # Startup now uses the core storage resolver. Keep its user settings in
        # the scenario too, rather than loading the developer's real ~/.chrys.
        if not (home / ".chrys").exists():
            (home / ".chrys").symlink_to(self.root / "config", target_is_directory=True)
        full_env = {
            **{key: value for key, value in os.environ.items() if not key.startswith(("CHRYS_", "OTEL_"))},
            "HOME": str(home),
            "USERPROFILE": str(home),
            "APPDATA": str(home),
            "CHRYS_OTEL": "0",
            "CHRYS_FILE_SANDBOX_ON_UNAVAILABLE": "refuse",
            "CHRYS_FILE_SANDBOX_DEV_ALARM": "1",
            **(env or {}),
        }
        full_env.pop("CHRYS_FILE_SANDBOX_INHERITED", None)
        full_env.pop("CHRYS_FILE_SANDBOX", None)
        # Sessions live under the scenario's config dir, where the sandbox's session log is looked for.
        full_env.pop("CHRYS_SESSION_ROOT_DIR", None)
        proc = subprocess.run(
            [sys.executable, "-c", script, str(self.root), *flags],
            capture_output=True,
            text=True,
            env=full_env,
            cwd=str(self.ws),
            stdin=subprocess.DEVNULL,
            timeout=timeout,
            check=False,
        )
        for line in proc.stdout.splitlines():
            if line.startswith("@@RESULT@@"):
                return json.loads(line.removeprefix("@@RESULT@@"))
        raise AssertionError(f"scenario failed (exit {proc.returncode}):\n{proc.stdout}\n{proc.stderr}")


@pytest.fixture
def sandbox() -> Iterator[Sandbox]:
    """A tree *inside the home directory* (a private root), so the sandbox applies."""
    home = Path(confine.real(os.path.expanduser("~")))
    base = Path(tempfile.mkdtemp(prefix=".icode-sbtest-", dir=home))
    for name, content in (("ws", "WS"), ("other", "OTHER"), ("granted", "GRANTED")):
        (base / name).mkdir()
        (base / name / "f.txt").write_text(content, encoding="utf-8")
    (base / "ws" / "sub").mkdir()
    (base / "ws" / "sub" / "g.txt").write_text("SUB", encoding="utf-8")
    (base / "config").mkdir()
    (base / "config" / "settings.yaml").write_text("{}\n", encoding="utf-8")
    try:
        yield Sandbox(base)
    finally:
        import shutil

        shutil.rmtree(base, ignore_errors=True)
