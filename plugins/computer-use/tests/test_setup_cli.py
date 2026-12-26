# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the standalone ``icode-cua-setup`` helper setup CLI (single-pass hash, probe-before-replace, redirects)."""

from __future__ import annotations

import builtins
import hashlib
import json
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from icode_computer_use import setup_cli


def test_setup_cli_install_from_enforces_sha256_https_and_single_pass_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_dir = tmp_path / "bin"
    fake_bin = tmp_path / "fake-helper.bin"
    payload = b"dummy-native-helper-payload"
    fake_bin.write_bytes(payload)
    good_sha = hashlib.sha256(payload).hexdigest()

    # Remote download without --sha256 or over plain http:// MUST fail closed.
    assert setup_cli.main(["--install-from", "https://example.invalid/helper", "--install-dir", str(install_dir)]) == 2
    assert (
        setup_cli.main(
            [
                "--install-from",
                "http://example.invalid/helper",
                "--sha256",
                good_sha,
                "--install-dir",
                str(install_dir),
            ]
        )
        == 2
    )

    # Wrong --sha256 on local file MUST fail closed and leave install_dir clean.
    rc_bad = setup_cli.main(
        ["--install-from", str(fake_bin), "--sha256", "0" * 64, "--install-dir", str(install_dir), "--no-probe"]
    )
    assert rc_bad == 1
    assert not any(install_dir.iterdir()) if install_dir.exists() else True

    # Single-pass guarantee (anti-TOCTOU): source file is opened ONLY ONCE during copy+hash.
    open_count = 0
    real_open = builtins.open

    def counting_open(file: Any, *args: Any, **kwargs: Any) -> Any:
        nonlocal open_count
        if Path(file) == fake_bin.resolve():
            open_count += 1
        return real_open(file, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", counting_open)
    rc_ok = setup_cli.main(
        ["--install-from", str(fake_bin), "--sha256", good_sha, "--install-dir", str(install_dir), "--no-probe"]
    )
    assert rc_ok == 0
    assert open_count == 1, f"Expected single-pass read (1 open), got {open_count}"
    installed = install_dir / setup_cli._exe_name()
    assert installed.is_file()
    assert installed.read_bytes() == payload

    assert setup_cli.main(["--uninstall", "--install-dir", str(install_dir)]) == 0
    assert not installed.exists()


def test_setup_cli_failed_probe_preserves_existing_working_helper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P1-8: when new binary fails probe, the existing live helper MUST remain completely untouched."""
    install_dir = tmp_path / "bin"
    install_dir.mkdir(parents=True)
    live_dest = install_dir / setup_cli._exe_name()
    old_bytes = b"existing-working-helper-v1"
    live_dest.write_bytes(old_bytes)

    broken_new = tmp_path / "new-broken.bin"
    broken_new.write_bytes(b"new-but-broken-helper")

    probed_paths: list[Path] = []

    def fail_probe(binary: Path) -> tuple[bool, str]:
        probed_paths.append(binary)
        return False, "simulated broken handshake"

    monkeypatch.setattr(setup_cli, "_probe_helper", fail_probe)
    rc = setup_cli.main(["--install-from", str(broken_new), "--install-dir", str(install_dir)])
    assert rc == 1
    # Probe MUST run on staged temp file, NOT live_dest!
    assert len(probed_paths) == 1
    assert probed_paths[0] != live_dest
    assert live_dest.read_bytes() == old_bytes
    assert list(install_dir.iterdir()) == [live_dest]


def test_setup_cli_https_redirect_handler_blocks_downgrade_to_http() -> None:
    handler = setup_cli._HttpsOnlyRedirectHandler()
    req = urllib.request.Request("https://example.invalid/helper")
    with pytest.raises(ValueError, match="non-HTTPS redirect"):
        handler.redirect_request(req, None, 302, "Found", {}, "http://downgrade.invalid/helper")


def test_setup_cli_probe_rejects_stub_missing_shutdown_and_nonzero_exit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_exe = tmp_path / "helper.exe"
    fake_exe.write_bytes(b"")

    def fake_handshake(stdout_lines: list[dict[str, Any]], rc: int = 0) -> Any:
        out = "\n".join(json.dumps(x) for x in stdout_lines) + "\n"

        def _runner(_binary: Path, *, timeout: float = 5.0) -> tuple[int, str, str]:
            return rc, out, ""

        return _runner

    # Rejects permission_ok=false (e.g., non-Windows stub).
    monkeypatch.setattr(
        setup_cli,
        "_run_handshake",
        fake_handshake(
            [
                {
                    "id": 1,
                    "ok": True,
                    "result": {"version": "0.1.0", "state": {"platform": "linux", "permission_ok": False}},
                },
                {"id": 2, "ok": True, "result": {"shutdown": True}},
            ]
        ),
    )
    ok, detail = setup_cli._probe_helper(fake_exe)
    assert not ok and "permission_ok" in detail

    # Rejects missing shutdown confirmation.
    monkeypatch.setattr(
        setup_cli,
        "_run_handshake",
        fake_handshake(
            [
                {
                    "id": 1,
                    "ok": True,
                    "result": {"version": "0.1.0", "state": {"platform": "windows", "permission_ok": True}},
                }
            ]
        ),
    )
    ok2, detail2 = setup_cli._probe_helper(fake_exe)
    assert not ok2 and "shutdown" in detail2

    # Rejects non-zero exit code even if hello/shutdown looked ok.
    monkeypatch.setattr(
        setup_cli,
        "_run_handshake",
        fake_handshake(
            [
                {
                    "id": 1,
                    "ok": True,
                    "result": {"version": "0.1.0", "state": {"platform": "windows", "permission_ok": True}},
                },
                {"id": 2, "ok": True, "result": {"shutdown": True}},
            ],
            rc=1,
        ),
    )
    ok3, _ = setup_cli._probe_helper(fake_exe)
    assert not ok3

    # Rejects string "false" booleans and null/non-int ids (no TypeError escape!).
    for bad_payload in (
        [
            {"id": None, "ok": True, "result": {}},
        ],
        [
            {
                "id": 1,
                "ok": "false",
                "result": {"version": "0.1.0", "state": {"platform": "windows", "permission_ok": True}},
            },
            {"id": 2, "ok": True, "result": {"shutdown": True}},
        ],
        [
            {
                "id": 1,
                "ok": True,
                "result": {"version": "0.1.0", "state": {"platform": "windows", "permission_ok": "false"}},
            },
            {"id": 2, "ok": True, "result": {"shutdown": True}},
        ],
        [
            {
                "id": 1,
                "ok": True,
                "result": {"version": "0.1.0", "state": {"platform": "windows", "permission_ok": True}},
            },
            {"id": 2, "ok": True, "result": {"shutdown": "false"}},
        ],
    ):
        monkeypatch.setattr(setup_cli, "_run_handshake", fake_handshake(bad_payload))
        ok_bad, _ = setup_cli._probe_helper(fake_exe)
        assert not ok_bad, f"Expected strict type rejection for {bad_payload}"

    # Accepts valid hello + permission_ok=true + shutdown + rc=0.
    monkeypatch.setattr(
        setup_cli,
        "_run_handshake",
        fake_handshake(
            [
                {
                    "id": 1,
                    "ok": True,
                    "result": {"version": "0.1.0", "state": {"platform": "windows", "permission_ok": True}},
                },
                {"id": 2, "ok": True, "result": {"shutdown": True}},
            ],
            rc=0,
        ),
    )
    ok4, detail4 = setup_cli._probe_helper(fake_exe)
    assert ok4 and "platform=windows" in detail4 and "version=0.1.0" in detail4
    assert "protocol=legacy" in detail4 and "missing=" in detail4 and "targeted_hid" in detail4
    monkeypatch.setattr(
        setup_cli,
        "_run_handshake",
        fake_handshake(
            [
                {
                    "id": 1,
                    "ok": True,
                    "result": {
                        "version": "0.1.0",
                        "protocol_version": 99,
                        "state": {"platform": "windows", "permission_ok": True},
                    },
                },
                {"id": 2, "ok": True, "result": {"shutdown": True}},
            ],
            rc=0,
        ),
    )
    ok, detail = setup_cli._probe_helper(fake_exe)
    assert not ok and "Unsupported helper protocol" in detail


def test_check_reports_actual_override_and_digest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    binary = tmp_path / "custom-helper.exe"
    binary.write_bytes(b"test payload")
    monkeypatch.setenv("ICODE_CUA_HELPER", str(binary))
    monkeypatch.setattr(setup_cli, "_probe_helper", lambda path: (path == binary, "protocol=2"))
    assert setup_cli.main(["--check"]) == 0
    output = capsys.readouterr().out
    assert str(binary.resolve()) in output and "source=ICODE_CUA_HELPER" in output
    assert hashlib.sha256(binary.read_bytes()).hexdigest() in output
    monkeypatch.setenv("ICODE_CUA_HELPER", str(tmp_path / "missing.exe"))
    assert setup_cli.main(["--check"]) == 2


def test_setup_cli_check_reports_missing_helper(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(setup_cli, "locate_helper", lambda _cfg="": (None, "trusted PATH"))
    assert setup_cli.main(["--check"]) == 2


def test_setup_cli_handles_file_in_use_permission_error_on_install_and_uninstall(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    install_dir = tmp_path / "bin"
    install_dir.mkdir()
    exe_name = setup_cli._exe_name()
    existing = install_dir / exe_name
    existing.write_bytes(b"old-helper-binary")
    new_src = tmp_path / "new-helper.bin"
    new_src.write_bytes(b"new-helper-binary")

    # 1. Install replacement hitting PermissionError (e.g. running helper exe locked on Windows).
    def deny_replace(src: Any, dst: Any) -> None:
        raise PermissionError(13, "The process cannot access the file because it is being used by another process")

    monkeypatch.setattr(setup_cli.os, "replace", deny_replace)
    rc_install = setup_cli.main(["--install-from", str(new_src), "--install-dir", str(install_dir), "--no-probe"])
    err_install = capsys.readouterr().err
    assert rc_install == 1
    assert str(existing) in err_install
    assert "being used by another process" in err_install
    assert "Close any running icode-cua-helper" in err_install
    assert existing.read_bytes() == b"old-helper-binary"
    # Staged temporary file MUST be cleaned up.
    assert [p.name for p in install_dir.iterdir()] == [exe_name]

    # 2. Uninstall unlink hitting PermissionError must also return non-zero without traceback.
    orig_unlink = Path.unlink

    def deny_target_unlink(self: Path, missing_ok: bool = False) -> None:
        if self == existing:
            raise PermissionError(13, "Access is denied")
        orig_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", deny_target_unlink)
    rc_uninstall = setup_cli.main(["--uninstall", "--install-dir", str(install_dir)])
    err_uninstall = capsys.readouterr().err
    assert rc_uninstall == 1
    assert str(existing) in err_uninstall
    assert "Access is denied" in err_uninstall
    assert "Close any running icode-cua-helper" in err_uninstall
    assert existing.read_bytes() == b"old-helper-binary"


def test_real_helper_gate_fails_closed_when_helper_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    """Reproduces P1-9: --real-helper MUST return non-zero when helper is missing (never false-positive 0)."""
    import importlib.util

    gate_path = Path(__file__).resolve().parents[1] / "scripts" / "gate.py"
    spec = importlib.util.spec_from_file_location("_test_gate_mod", gate_path)
    assert spec is not None and spec.loader is not None
    gate_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gate_mod)

    import icode_computer_use.helper as helper_pkg

    monkeypatch.setattr(helper_pkg, "discover_helper", lambda _cfg="": None)
    assert gate_mod.run_real_helper() == 2


def test_p1_3_conformance_fails_loudly_when_real_helper_enabled_but_custom_path_missing(tmp_path: Path) -> None:
    """Reproduces P1-3: ICODE_CUA_RUN_REAL_HELPER=1 with missing ICODE_CUA_HELPER MUST fail (never false-green skip)."""
    import os
    import subprocess
    import sys

    pkg_root = Path(__file__).resolve().parents[1]
    env = dict(os.environ)
    env["ICODE_CUA_RUN_REAL_HELPER"] = "1"
    env["ICODE_CUA_HELPER"] = str(tmp_path / "does-not-exist-helper.exe")
    env["PYTHONPATH"] = str(pkg_root / "bundle")
    res = subprocess.run(
        [sys.executable, "-m", "pytest", str(pkg_root / "tests" / "test_driver_conformance.py"), "-k", "helper"],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode != 0, f"Expected non-zero exit when real helper missing, got 0:\n{res.stdout}\n{res.stderr}"
    assert "refusing false-positive skip" in res.stdout or "FAILED" in res.stdout


def test_cluster3_setup_cli_imports_without_chrys_installed() -> None:
    """Reproduces P1-8: importing ``icode_computer_use.setup_cli`` must NOT import ``chrys``."""
    import os
    import subprocess
    import sys

    pkg_root = Path(__file__).resolve().parents[1]
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    env["PYTHONPATH"] = str(pkg_root / "bundle")
    code = (
        "import sys; "
        "sys.meta_path.insert(0, type('NoChrys', (), {'find_spec': staticmethod(lambda n, *a, **k: (_ for _ in ()).throw(ModuleNotFoundError(n)) if n == 'chrys' or n.startswith('chrys.') else None)})()); "
        "import icode_computer_use.setup_cli as cli; "
        "print('STANDALONE_IMPORT_OK', callable(cli.main))"
    )
    res = subprocess.run(
        [sys.executable, "-S", "-c", code],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, f"setup_cli imported chrys unexpectedly:\n{res.stdout}\n{res.stderr}"
    assert "STANDALONE_IMPORT_OK True" in res.stdout


def test_build_wheel_repacks_self_contained_platform_wheel(tmp_path: Path, monkeypatch) -> None:
    """Bundled platform wheels embed the native helper under icode_computer_use/bin/ with valid WHEEL + RECORD."""
    import importlib.util
    import zipfile

    builder_path = Path(__file__).resolve().parents[1] / "scripts" / "build_wheel.py"
    spec = importlib.util.spec_from_file_location("_test_build_wheel_mod", builder_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    pure_whl = tmp_path / "icode_computer_use-0.1.0-py3-none-any.whl"
    with zipfile.ZipFile(pure_whl, "w") as zf:
        zf.writestr("icode_computer_use/__init__.py", "# stub\n")
        zf.writestr(
            "icode_computer_use-0.1.0.dist-info/WHEEL",
            "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        )
        zf.writestr("icode_computer_use-0.1.0.dist-info/RECORD", "")

    fake_helper = tmp_path / "my-helper.exe"
    fake_helper.write_bytes(b"MZ-fake-helper-binary")

    out_dir = tmp_path / "out"
    bundled = mod.repack_wheel_with_helper(pure_whl, fake_helper, out_dir, platform_tag="win_amd64")
    assert bundled.name == "icode_computer_use-0.1.0-py3-none-win_amd64.whl"

    with zipfile.ZipFile(bundled, "r") as zf:
        names = set(zf.namelist())
        assert "icode_computer_use/bin/icode-cua-helper.exe" in names
        assert zf.read("icode_computer_use/bin/icode-cua-helper.exe") == b"MZ-fake-helper-binary"
        wheel_meta = zf.read("icode_computer_use-0.1.0.dist-info/WHEEL").decode("utf-8")
        assert "Root-Is-Purelib: false" in wheel_meta
        assert "Tag: py3-none-win_amd64" in wheel_meta
        record_text = zf.read("icode_computer_use-0.1.0.dist-info/RECORD").decode("utf-8")
        assert "icode_computer_use/bin/icode-cua-helper.exe,sha256=" in record_text

        root = tmp_path / "extracted"
        zf.extractall(root)
    from types import SimpleNamespace

    from icode_computer_use.helper import process

    package = root / "icode_computer_use"
    monkeypatch.setattr(process, "__file__", str(package / "helper" / "process.py"))
    monkeypatch.setattr(process, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(process, "default_user_helper_dir", lambda: tmp_path / "empty")
    assert process.locate_helper() == (package / "bin" / "icode-cua-helper.exe", "bundled")

    # Repacking a wheel that already has icode_computer_use/bin/* must NOT duplicate ZIP or RECORD entries.
    repacked = mod.repack_wheel_with_helper(bundled, fake_helper, out_dir / "re2", platform_tag="win_amd64")
    with zipfile.ZipFile(repacked, "r") as zf:
        bin_entries = [n for n in zf.namelist() if n.startswith("icode_computer_use/bin/")]
        assert bin_entries == ["icode_computer_use/bin/icode-cua-helper.exe"]
        record_lines = [
            ln
            for ln in zf.read("icode_computer_use-0.1.0.dist-info/RECORD").decode("utf-8").splitlines()
            if ln.startswith("icode_computer_use/bin/")
        ]
        assert len(record_lines) == 1

    # 32-bit Windows platform tag detection and CARGO_TARGET_DIR resolution.
    monkeypatch.setattr(mod.sys, "platform", "win32")
    monkeypatch.setattr(mod.platform, "machine", lambda: "x86")
    assert mod.detect_wheel_platform_tag() == "win32"

    custom_target = tmp_path / "custom-target"
    custom_bin = custom_target / "release" / mod.DEFAULT_HELPER_NAME
    custom_bin.parent.mkdir(parents=True)
    custom_bin.write_bytes(b"bin")
    monkeypatch.delenv("CARGO_BUILD_TARGET", raising=False)
    monkeypatch.setenv("CARGO_TARGET_DIR", str(custom_target))
    assert mod._resolve_helper_path("", build_rust=False) == custom_bin

    # Relative CARGO_TARGET_DIR resolves against cwd (matching Cargo's own resolution).
    rel_target = tmp_path / "rel-target"
    rel_bin = rel_target / "release" / mod.DEFAULT_HELPER_NAME
    rel_bin.parent.mkdir(parents=True)
    rel_bin.write_bytes(b"rel-bin")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("CARGO_TARGET_DIR", "rel-target")
    assert mod._resolve_helper_path("", build_rust=False) == rel_bin

    # CARGO_BUILD_TARGET resolves <target_dir>/<triple>/release/<helper> even when build_rust=False.
    triple = "x86_64-pc-windows-msvc"
    triple_bin = rel_target / triple / "release" / "icode-cua-helper.exe"
    triple_bin.parent.mkdir(parents=True)
    triple_bin.write_bytes(b"triple-bin")
    monkeypatch.setenv("CARGO_BUILD_TARGET", triple)
    assert mod._resolve_helper_path("", build_rust=False) == triple_bin

    # When build_rust=True, Cargo JSON artifact path wins over any stale target/release binary.
    fresh_bin = tmp_path / "cargo-out" / triple / "release" / "icode-cua-helper.exe"
    fresh_bin.parent.mkdir(parents=True)
    fresh_bin.write_bytes(b"fresh-cargo-bin")
    seen_cmd: list[str] = []

    def fake_cargo_run(cmd, **kwargs):
        seen_cmd[:] = list(cmd)
        assert kwargs.get("stdout") == mod.subprocess.PIPE
        artifact = json.dumps(
            {
                "reason": "compiler-artifact",
                "target": {"kind": ["bin"], "name": "icode-cua-helper"},
                "executable": str(fresh_bin),
            }
        )
        return mod.subprocess.CompletedProcess(cmd, 0, stdout=f"{artifact}\n", stderr="")

    monkeypatch.setattr(mod.subprocess, "run", fake_cargo_run)
    assert mod._resolve_helper_path("", build_rust=True) == fresh_bin
    assert "--message-format=json-render-diagnostics" in seen_cmd


def test_setup_cli_run_handshake_preserves_crash_stderr_and_kills_on_truncated_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import io

    # 1. Startup crash with empty stdout MUST preserve exit code and stderr diagnostics.
    class _CrashingProc:
        def __init__(self) -> None:
            self.pid = 12344
            self.stdin = io.BytesIO()
            self.stdout = io.BytesIO(b"")
            self.stderr = io.BytesIO(b"fatal: missing DLL\n")

        def poll(self) -> int:
            return 101

        def wait(self, timeout: float = 1.0) -> int:
            return 101

    monkeypatch.setattr(setup_cli.subprocess, "Popen", lambda *a, **k: _CrashingProc())
    rc, out, err = setup_cli._run_handshake(tmp_path / "crash.exe", timeout=2.0)
    assert rc == 101 and out == "" and "missing DLL" in err
    ok, detail = setup_cli._probe_helper(tmp_path / "crash.exe")
    assert not ok and "101" in detail and "missing DLL" in detail

    # 2. Non-empty unterminated stdout raises OSError AND kills still-running child process.
    killed: list[int] = []

    class _HungTruncatedProc:
        def __init__(self) -> None:
            self.pid = 12345
            self.stdin = io.BytesIO()
            self.stdout = io.BytesIO(b'{"id": 1, "ok": true}')
            self.stderr = io.BytesIO(b"err")
            self.waited = False

        def poll(self) -> int | None:
            return None

        def wait(self, timeout: float = 1.0) -> int:
            self.waited = True
            return -9

    hung = _HungTruncatedProc()
    monkeypatch.setattr(setup_cli.subprocess, "Popen", lambda *a, **k: hung)
    monkeypatch.setattr(setup_cli, "_kill_probe_tree", lambda p: killed.append(p.pid))
    with pytest.raises(OSError, match="newline"):
        setup_cli._run_handshake(tmp_path / "fake.exe", timeout=2.0)
    assert killed == [12345] and hung.waited is True


def test_setup_cli_run_handshake_drains_large_stderr_without_deadlock(tmp_path: Path) -> None:
    """A noisy helper emitting 1 MiB to stderr during handshake must NOT deadlock or timeout."""
    import stat
    import sys

    script = tmp_path / "noisy_helper.py"
    script.write_text(
        "import json, sys\n"
        "sys.stderr.write('E' * (1024 * 1024))\n"
        "sys.stderr.flush()\n"
        "for line in sys.stdin:\n"
        "    req = json.loads(line)\n"
        "    if req['method'] == 'hello':\n"
        "        print(json.dumps({'id': req['id'], 'ok': True, 'result': {'version': '0.1.0', 'state': {'platform': 'test', 'permission_ok': True}}}), flush=True)\n"
        "    elif req['method'] == 'shutdown':\n"
        "        print(json.dumps({'id': req['id'], 'ok': True, 'result': {}}), flush=True)\n"
        "        break\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        wrapper = tmp_path / "noisy_helper.cmd"
        wrapper.write_text(f'@echo off\r\n"{sys.executable}" "{script}"\r\n', encoding="utf-8")
    else:
        wrapper = tmp_path / "noisy_helper.sh"
        wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{script}"\n', encoding="utf-8")
        wrapper.chmod(wrapper.stat().st_mode | stat.S_IXUSR)

    rc, stdout_text, stderr_text = setup_cli._run_handshake(wrapper, timeout=4.0)
    assert rc == 0
    assert '"id": 1' in stdout_text and '"id": 2' in stdout_text
    assert "[stderr truncated]" in stderr_text
    assert len(stderr_text.encode("utf-8")) <= setup_cli._MAX_STDERR_BYTES + 64


def test_setup_cli_build_uses_cargo_json_executable_and_honors_no_probe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src_dir = tmp_path / "cua-helper"
    src_dir.mkdir()
    (src_dir / "Cargo.toml").write_text('[package]\nname = "icode-cua-helper"\n', encoding="utf-8")
    # Place a stale binary at default target/release to prove Cargo JSON artifact overrides it.
    stale = src_dir / "target" / "release" / setup_cli._exe_name()
    stale.parent.mkdir(parents=True)
    stale.write_bytes(b"STALE-BINARY")

    target_bin = src_dir / "target" / "x86_64-pc-windows-msvc" / "release" / setup_cli._exe_name()
    target_bin.parent.mkdir(parents=True)
    target_bin.write_bytes(b"FRESH-TARGET-BINARY")

    install_dir = tmp_path / "install"
    captured_cmds: list[list[str]] = []

    def fake_run(cmd, **kwargs):
        captured_cmds.append(list(cmd))
        lines = [
            json.dumps(
                {"reason": "compiler-artifact", "target": {"kind": ["lib"], "name": "serde"}, "executable": None}
            ),
            json.dumps(
                {
                    "reason": "compiler-artifact",
                    "target": {"kind": ["bin"], "name": "icode-cua-helper"},
                    "executable": str(target_bin),
                }
            ),
        ]
        return setup_cli.subprocess.CompletedProcess(cmd, 0, stdout="\n".join(lines) + "\n", stderr="")

    probed: list[Path] = []
    monkeypatch.setattr(setup_cli, "which_trusted", lambda name: "cargo" if name == "cargo" else None)
    monkeypatch.setattr(setup_cli.subprocess, "run", fake_run)
    monkeypatch.setattr(setup_cli, "_probe_helper", lambda path: (probed.append(path) is None, "ok"))

    # 1. --build --no-probe skips handshake probe AND installs fresh target binary (not stale default).
    rc = setup_cli.main(["--build", "--source-dir", str(src_dir), "--install-dir", str(install_dir), "--no-probe"])
    assert rc == 0
    assert probed == []
    assert "--message-format=json-render-diagnostics" in captured_cmds[0]
    installed = install_dir / setup_cli._exe_name()
    assert installed.read_bytes() == b"FRESH-TARGET-BINARY"

    # 2. --build without --no-probe runs the handshake probe.
    rc2 = setup_cli.main(["--build", "--source-dir", str(src_dir), "--install-dir", str(install_dir)])
    assert rc2 == 0
    assert len(probed) == 1


def test_build_wheel_derives_and_validates_cross_compiled_platform_tag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import importlib.util
    import struct
    import zipfile

    builder_path = Path(__file__).resolve().parents[1] / "scripts" / "build_wheel.py"
    spec = importlib.util.spec_from_file_location("_test_build_wheel_cross_mod", builder_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    pure_whl = tmp_path / "icode_computer_use-0.1.0-py3-none-any.whl"
    with zipfile.ZipFile(pure_whl, "w") as zf:
        zf.writestr("icode_computer_use/__init__.py", "# stub\n")
        zf.writestr(
            "icode_computer_use-0.1.0.dist-info/WHEEL",
            "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        )
        zf.writestr("icode_computer_use-0.1.0.dist-info/RECORD", "")

    # Simulate an arm64 macOS host cross-compiling an x86_64-apple-darwin Mach-O helper.
    monkeypatch.setattr(mod.sys, "platform", "darwin")
    monkeypatch.setattr(mod.platform, "machine", lambda: "arm64")
    monkeypatch.setenv("CARGO_BUILD_TARGET", "x86_64-apple-darwin")

    macho_x86_64 = struct.pack("<II", 0xFEEDFACF, 0x01000007) + b"\x00" * 56
    helper_x86 = tmp_path / "target" / "x86_64-apple-darwin" / "release" / "icode-cua-helper"
    helper_x86.parent.mkdir(parents=True)
    helper_x86.write_bytes(macho_x86_64)

    # macOS/Linux tags depend on minimum OS / ABI version and must not be guessed automatically.
    with pytest.raises(ValueError, match="--platform-tag"):
        mod.repack_wheel_with_helper(pure_whl, helper_x86, tmp_path / "out-mac-auto")

    # Passing a matching explicit macOS deployment tag succeeds and embeds the exact x86_64 binary.
    bundled = mod.repack_wheel_with_helper(
        pure_whl, helper_x86, tmp_path / "out-mac", platform_tag="macosx_14_0_x86_64"
    )
    assert bundled.name == "icode_computer_use-0.1.0-py3-none-macosx_14_0_x86_64.whl"
    with zipfile.ZipFile(bundled, "r") as zf:
        wheel_meta = zf.read("icode_computer_use-0.1.0.dist-info/WHEEL").decode("utf-8")
        assert "Tag: py3-none-macosx_14_0_x86_64" in wheel_meta
        embedded = zf.read("icode_computer_use/bin/icode-cua-helper")
        assert embedded == macho_x86_64
        assert struct.unpack_from("<II", embedded, 0) == (0xFEEDFACF, 0x01000007)

    # Mismatched, 'any', compressed multi-platform, or unrecognized tags MUST fail closed.
    for bad_tag in ("macosx_14_0_arm64", "any", "macosx_11_0_arm64.macosx_11_0_x86_64", "bogus_tag"):
        with pytest.raises(ValueError):
            mod.repack_wheel_with_helper(pure_whl, helper_x86, tmp_path / "out-bad", platform_tag=bad_tag)

    # Windows PE binaries auto-derive without OS-version ambiguity, normalize case (WIN_AMD64 -> win_amd64 + .exe),
    # and ignore unrelated CARGO_BUILD_TARGET when passed explicitly.
    monkeypatch.setenv("CARGO_BUILD_TARGET", "x86_64-apple-darwin")
    pe_hdr = bytearray(128)
    pe_hdr[0:2] = b"MZ"
    struct.pack_into("<I", pe_hdr, 0x3C, 0x40)
    pe_hdr[0x40:0x44] = b"PE\x00\x00"
    struct.pack_into("<H", pe_hdr, 0x44, 0x8664)
    pe_bin = tmp_path / "helper-win.exe"
    pe_bin.write_bytes(bytes(pe_hdr))
    assert mod.resolve_wheel_platform_tag(pe_bin) == "win_amd64"
    upper_wheel = mod.repack_wheel_with_helper(pure_whl, pe_bin, tmp_path / "out-win-upper", platform_tag="WIN_AMD64")
    assert upper_wheel.name == "icode_computer_use-0.1.0-py3-none-win_amd64.whl"
    with zipfile.ZipFile(upper_wheel, "r") as zf:
        assert "icode_computer_use/bin/icode-cua-helper.exe" in zf.namelist()
    with pytest.raises(ValueError, match="does not match"):
        mod.resolve_wheel_platform_tag(pe_bin, platform_tag="win_arm64")

    # Unknown target triple with opaque bytes demands --platform-tag.
    opaque_bin = tmp_path / "opaque-bin"
    opaque_bin.write_bytes(b"custom-format-bytes")
    with pytest.raises(ValueError, match="--platform-tag"):
        mod.resolve_wheel_platform_tag(opaque_bin, target_triple="riscv64gc-unknown-linux-gnu")

    # Linux ELF requires explicit --platform-tag (no glibc ABI guessing) and validates architecture.
    elf_hdr = bytearray(64)
    elf_hdr[0:4] = b"\x7fELF"
    elf_hdr[5] = 1  # little-endian
    struct.pack_into("<H", elf_hdr, 18, 183)  # EM_AARCH64
    elf_bin = tmp_path / "helper-linux"
    elf_bin.write_bytes(bytes(elf_hdr))
    with pytest.raises(ValueError, match="--platform-tag"):
        mod.resolve_wheel_platform_tag(elf_bin)
    assert mod.resolve_wheel_platform_tag(elf_bin, platform_tag="manylinux_2_17_aarch64") == "manylinux_2_17_aarch64"
    with pytest.raises(ValueError, match="does not match"):
        mod.resolve_wheel_platform_tag(elf_bin, platform_tag="manylinux_2_17_x86_64")

    # Universal Mach-O without --platform-tag fails and succeeds with matching explicit universal2 tag.
    fat_macho = struct.pack(">II", 0xCAFEBABE, 2) + b"\x00" * 56
    fat_bin = tmp_path / "helper-universal"
    fat_bin.write_bytes(fat_macho)
    with pytest.raises(ValueError, match="--platform-tag"):
        mod.resolve_wheel_platform_tag(fat_bin)
    assert mod.resolve_wheel_platform_tag(fat_bin, platform_tag="macosx_11_0_universal2") == "macosx_11_0_universal2"


def test_trajectory_eval_detects_structured_takeovers_and_handles_missing_usage(tmp_path: Path) -> None:
    import importlib.util

    eval_path = Path(__file__).resolve().parents[1] / "scripts" / "trajectory_eval.py"
    spec = importlib.util.spec_from_file_location("_test_trajectory_eval_mod", eval_path)
    assert spec is not None and spec.loader is not None
    ev = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ev)

    o1, o2 = ev.ORDERS
    r1, r2 = ev.receipt(o1[0]), ev.receipt(o2[0])
    oracle = {
        "clicks": 2,
        "changes": 2,
        "toggles": 2,
        "checkbox": False,
        "submissions": [
            {"text": o1[0], "checkbox": o1[1], "receipt": r1, "clicks": 1},
            {"text": o2[0], "checkbox": o2[1], "receipt": r2, "clicks": 2},
        ],
    }

    def make_session(
        name: str,
        *,
        extra_reply: str = "",
        extra_events: list[dict[str, Any]] | None = None,
        model_events: list[dict[str, Any]] | None = None,
        view_text: str = "Status: idle",
    ) -> Path:
        sess = tmp_path / name
        (sess / "trajectory").mkdir(parents=True)
        msgs = [
            {
                "role": "assistant",
                "contents": [
                    {
                        "type": "function_call",
                        "call_id": "call-1",
                        "name": "computer_act",
                        "arguments": json.dumps(
                            {
                                "view_id": "v1",
                                "require": [
                                    {"role": "edit", "value": o1[0]},
                                    {"role": "checkbox", "checked": o1[1]},
                                ],
                                "steps": [{"op": "click", "ref": "e4"}],
                            }
                        ),
                    }
                ],
            },
            {
                "role": "tool",
                "contents": [
                    {
                        "type": "function_result",
                        "call_id": "call-1",
                        "result": (
                            "[RESULT] batch_complete=true ok=1/1 checks=verified\n"
                            "[STEPS] 1/1 ok click e4(guarded_invoke)\n"
                            f'[VIEW]\n[e9] text "{view_text}"\n[e10] text "Submitted {r1}"'
                        ),
                    }
                ],
            },
            {
                "role": "assistant",
                "contents": [
                    {
                        "type": "function_call",
                        "call_id": "call-2",
                        "name": "computer_act",
                        "arguments": json.dumps(
                            {
                                "view_id": "v2",
                                "require": [
                                    {"role": "edit", "value": o2[0]},
                                    {"role": "checkbox", "checked": o2[1]},
                                ],
                                "steps": [{"op": "click", "ref": "e4"}],
                            }
                        ),
                    }
                ],
            },
            {
                "role": "tool",
                "contents": [
                    {
                        "type": "function_result",
                        "call_id": "call-2",
                        "result": (
                            "[RESULT] batch_complete=true ok=1/1 checks=verified\n"
                            "[STEPS] 1/1 ok click e4(guarded_invoke)\n"
                            f'[VIEW]\n[e11] text "Submitted {r2}"'
                        ),
                    }
                ],
            },
        ]
        if extra_reply:
            msgs.append(
                {
                    "role": "tool",
                    "contents": [{"type": "function_result", "call_id": "call-extra", "result": extra_reply}],
                }
            )
        msgs.append({"role": "assistant", "contents": [{"type": "text", "text": f"Done: {r1} and {r2}"}]})
        (sess / "session.json").write_text(json.dumps({"state": {"messages": msgs}}), encoding="utf-8")

        events = [
            {"event_type": "model.exchange.started", "payload": {}},
            *(
                model_events
                if model_events is not None
                else [
                    {
                        "event_type": "model.exchange.finished",
                        "payload": {
                            "request_model": "demo-model",
                            "duration_ms": 100,
                            "usage": {"normalized": {"input_total": 500, "output_total": 50, "cache_read": 100}},
                        },
                    }
                ]
            ),
            {"event_type": "turn.finished", "payload": {"duration_ms": 200}},
            *(extra_events or []),
        ]
        (sess / "trajectory/events.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")
        return sess

    # 1. Positive + non-interference: literal 'human_takeover' inside [VIEW] text must NOT false-trigger.
    clean = ev.score(
        make_session("s-clean", view_text="Notice: human_takeover demo label"), oracle, guarded=True, natural=True
    )
    assert clean["checks"]["no_takeover"] is True
    assert clean["usage_complete"] is True
    assert clean["passed"] is True

    # 2. Negative: ToolError('human_takeover') in reply + tool.operation.finished error_code fails no_takeover.
    tool_err = ev.score(
        make_session(
            "s-tool-err",
            extra_reply="Error: human_takeover. End this turn now. Do not wait, retry or use shell input.",
            extra_events=[
                {
                    "event_type": "tool.operation.finished",
                    "operation_id": "op1",
                    "payload": {"duration_ms": 5, "error_code": "human_takeover"},
                }
            ],
        ),
        oracle,
        guarded=True,
        natural=True,
    )
    assert tool_err["checks"]["no_takeover"] is False
    assert tool_err["passed"] is False

    # 3. Negative: follow-up capture takeover warning fails no_takeover.
    capture_tk = ev.score(
        make_session(
            "s-cap-tk",
            extra_reply=(
                "[STATE] platform=windows\n"
                "[RECOVERY] human_takeover. End this turn now.\n"
                "[WARNING] human_takeover during capture."
            ),
        ),
        oracle,
        guarded=True,
        natural=True,
    )
    assert capture_tk["checks"]["no_takeover"] is False
    assert capture_tk["passed"] is False

    # 4. Retry without usage & normalized=None must NOT KeyError, must NOT zero-fill, and preserve task_verified.
    retry_res = ev.score(
        make_session(
            "s-retry",
            model_events=[
                {
                    "event_type": "model.exchange.finished",
                    "payload": {"request_model": "demo-model", "duration_ms": 50},
                },
                {
                    "event_type": "model.exchange.finished",
                    "payload": {"request_model": "demo-model", "duration_ms": 80, "usage": {"normalized": {}}},
                },
            ],
        ),
        oracle,
        guarded=True,
        natural=True,
    )
    assert retry_res["task_verified"] is True
    assert retry_res["passed"] is True
    assert retry_res["usage_complete"] is False
    assert retry_res["input_tokens"] is None and retry_res["total_tokens"] is None

    # compare() skips missing total_tokens cleanly instead of crashing.
    clean.update(mode="natural", fixed_path=False, helper_sha256="abc")
    retry_res.update(mode="natural", fixed_path=False, helper_sha256="abc")
    cmp_out = ev.compare(clean, retry_res)
    assert cmp_out["passed"] is True
    assert "total_tokens" not in cmp_out["change"] and "requests" in cmp_out["change"]

    # 5. Verified-check counter parses only the checks= token (never double-counting effect=checks_verified).
    assert ev._parse_result_checks("[RESULT] batch_complete=true ok=1/1 effect=checks_verified checks=verified") == [
        "verified"
    ]
    assert ev._parse_result_checks(
        "[RESULT] batch_complete=true ok=2/2 effect=checks_verified checks=verified,verified"
    ) == ["verified", "verified"]
    assert ev._parse_result_checks(
        "[RESULT] batch_complete=true ok=2/2 effect=checks_verified checks=verified,missing,unverified,verified"
    ) == ["verified", "missing", "unverified", "verified"]
    assert ev._parse_result_checks("[RESULT] batch_complete=true ok=1/1 effect=checks_verified") == []

    # Full score() replay with effect=checks_verified on two single-check receipts + one mixed multi-check receipt.
    sess_checks = make_session(
        "s-checks-count",
        extra_reply=(
            "[RESULT] batch_complete=true ok=2/2 unreported=0 effect=checks_verified "
            "checks=verified,missing,unverified,verified\n"
            '[VIEW]\n[e1] text "[RESULT] effect=checks_verified checks=verified"'
        ),
    )
    # Also rewrite the first two [RESULT] lines to include effect=checks_verified as egress.py emits in production.
    sess_json = sess_checks / "session.json"
    sess_json.write_text(
        sess_json.read_text(encoding="utf-8").replace(
            "ok=1/1 checks=verified",
            "ok=1/1 unreported=0 effect=checks_verified checks=verified",
        ),
        encoding="utf-8",
    )
    scored_checks = ev.score(sess_checks, oracle, guarded=True, natural=True)
    # 1 + 1 from the two single-check receipts + 2 exact 'verified' items from the mixed receipt = 4 (not 7/8).
    assert scored_checks["verified"] == 4
    assert scored_checks["passed"] is True


@pytest.mark.parametrize("separator", [" ", "\u2028", "\u2029"])
def test_jsonl_preserves_unicode_separators(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, separator: str) -> None:
    import importlib.util

    title = f"My{separator}Doc"
    frames = [
        {
            "id": 1,
            "ok": True,
            "result": {"version": "1", "state": {"permission_ok": True, "windows": [{"title": title}]}},
        },
        {"id": 2, "ok": True, "result": {"shutdown": True}},
    ]
    wire = "".join(json.dumps(frame, ensure_ascii=False) + "\n" for frame in frames)
    monkeypatch.setattr(setup_cli, "_run_handshake", lambda binary, *, timeout: (0, wire, ""))
    assert setup_cli._probe_helper(tmp_path / "helper")[0]

    build_wheel_path = Path(__file__).resolve().parents[1] / "scripts" / "build_wheel.py"
    spec = importlib.util.spec_from_file_location("_test_build_wheel_jsonl", build_wheel_path)
    assert spec is not None and spec.loader is not None
    build_wheel = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(build_wheel)

    artifact = {
        "reason": "compiler-artifact",
        "target": {"name": "icode-cua-helper", "kind": ["bin"]},
        "executable": title,
    }
    wrong_target = {
        "reason": "compiler-artifact",
        "target": {"name": "other-bin", "kind": ["bin"]},
        "executable": "/wrong/bin",
    }
    cargo_out = (
        "{not valid json\n"
        + json.dumps(wrong_target, ensure_ascii=False)
        + "\n"
        + json.dumps(artifact, ensure_ascii=False)
        + "\n"
    )
    assert setup_cli._parse_cargo_executable(cargo_out) == Path(title)
    assert build_wheel._parse_cargo_executable(cargo_out) == Path(title)
    assert build_wheel._parse_cargo_executable("{not valid json\n" + json.dumps(wrong_target) + "\n") is None


def test_uninstall_distinguishes_inaccessible_from_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    args = ["--uninstall", "--install-dir", str(tmp_path)]
    assert setup_cli.main(args) == 0
    assert "No helper binary present" in capsys.readouterr().out
    target = tmp_path / setup_cli._exe_name()
    target.write_bytes(b"installed")
    with monkeypatch.context() as patch:
        patch.setattr(Path, "exists", lambda path: False)

        def denied(path: Path) -> None:
            raise PermissionError("directory inaccessible")

        patch.setattr(Path, "unlink", denied)
        rc = setup_cli.main(args)
    assert rc == 1
    assert "directory inaccessible" in capsys.readouterr().err
    assert target.read_bytes() == b"installed"


@pytest.mark.parametrize("failure", ["cargo", "size"])
def test_build_expected_failures_leave_install_intact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, failure: str
) -> None:
    (tmp_path / "Cargo.toml").write_text("", encoding="utf-8")
    installed = tmp_path / setup_cli._exe_name()
    installed.write_bytes(b"old")
    artifact = tmp_path / "built"
    artifact.write_bytes(b"oversize")
    monkeypatch.setattr(setup_cli, "_MAX_BINARY_BYTES", 4)
    monkeypatch.setattr(setup_cli, "which_trusted", lambda name: "cargo")

    def build(cmd, *, cwd, stdin, stdout, text, encoding, errors, check):
        if failure == "cargo":
            raise PermissionError("cannot launch")
        row = {
            "reason": "compiler-artifact",
            "target": {"name": "icode-cua-helper", "kind": ["bin"]},
            "executable": str(artifact),
        }
        return setup_cli.subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(row))

    monkeypatch.setattr(setup_cli.subprocess, "run", build)
    assert setup_cli.main(["--build", "--source-dir", str(tmp_path), "--install-dir", str(tmp_path)]) == 1
    assert ("cannot launch" if failure == "cargo" else "exceeded") in capsys.readouterr().err
    assert installed.read_bytes() == b"old"


def test_install_from_distinguishes_local_permission_error_and_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    install_dir = tmp_path / "bin"
    missing = tmp_path / "does-not-exist"
    assert setup_cli.main(["--install-from", str(missing), "--install-dir", str(install_dir), "--no-probe"]) == 2
    assert "Local helper file not found" in capsys.readouterr().err

    assert setup_cli.main(["--install-from", str(tmp_path), "--install-dir", str(install_dir), "--no-probe"]) == 2
    assert "Local helper file not found" in capsys.readouterr().err

    unreadable = tmp_path / "helper.exe"
    unreadable.write_bytes(b"bin")
    real_open = builtins.open

    def deny_open(file: Any, *args: Any, **kwargs: Any) -> Any:
        if Path(file) == unreadable.resolve():
            raise PermissionError("access denied on source")
        return real_open(file, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", deny_open)
    rc = setup_cli.main(["--install-from", str(unreadable), "--install-dir", str(install_dir), "--no-probe"])
    assert rc == 1
    assert "access denied on source" in capsys.readouterr().err
