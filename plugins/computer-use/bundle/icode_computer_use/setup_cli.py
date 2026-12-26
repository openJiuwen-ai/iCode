# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Standalone CLI (``icode-cua-setup``) to check, build, or install the native ``icode-cua-helper`` binary.

Security invariants:
- Single-pass copy+hash into a private staging file (held via ``mkstemp`` fd, never reopened by path),
  eliminating hash-vs-install TOCTOU races.
- Handshake probe (``hello`` + ``version`` + ``permission_ok`` + ``shutdown`` + exit code 0) runs on the
  staging binary BEFORE atomic ``os.replace()``, so a broken binary never overwrites a working install.
- Remote ``--install-from`` requires ``https://`` (including across redirects) and ``--sha256``.
- Scope: single-user local setup utility (not a concurrent package manager; callers must close active
  helper processes before replacing or uninstalling locked Windows executables).
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import urllib.request
from collections.abc import Sequence
from pathlib import Path
from typing import Any, BinaryIO, cast

from .helper._wire import CAPABILITIES, parse_capabilities
from .helper.process import (
    default_user_helper_dir,
    locate_helper,
    which_trusted,
    windows_hidden_kwargs,
    windows_system_exe,
)
from .policy import scrub_child_env
from .protocol import ComputerError

_MAX_BINARY_BYTES = 64 * 1024 * 1024  # 64 MiB ceiling for helper binaries
_MAX_STDERR_BYTES = 64 * 1024  # 64 KiB diagnostic retention cap while draining stderr to EOF


def _exe_name() -> str:
    return "icode-cua-helper.exe" if sys.platform == "win32" else "icode-cua-helper"


class _HttpsOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        if not newurl.startswith("https://"):
            raise ValueError(f"Refusing non-HTTPS redirect to {newurl!r}.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _stage_stream_and_hash(stream: BinaryIO, dest_dir: Path) -> tuple[Path, str]:
    """Read *stream* once into a private staging file inside *dest_dir*, returning ``(staged_path, sha256)``."""
    dest_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp_name = tempfile.mkstemp(prefix=".cua-helper-", suffix=".tmp", dir=str(dest_dir))
    staged = Path(tmp_name)
    digest = hashlib.sha256()
    total = 0
    try:
        with os.fdopen(fd, "wb") as out:
            while chunk := stream.read(65536):
                total += len(chunk)
                if total > _MAX_BINARY_BYTES:
                    raise ValueError(f"Helper binary exceeded {_MAX_BINARY_BYTES} bytes limit.")
                digest.update(chunk)
                out.write(chunk)
            out.flush()
        if sys.platform != "win32":
            os.chmod(staged, stat.S_IRWXU | stat.S_IRGRP | stat.S_IXGRP | stat.S_IROTH | stat.S_IXOTH)
        return staged, digest.hexdigest()
    except BaseException:
        staged.unlink(missing_ok=True)
        raise


def _kill_probe_tree(proc: subprocess.Popen[bytes]) -> None:
    if sys.platform == "win32":
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run(
                [windows_system_exe("System32", "taskkill.exe"), "/F", "/T", "/PID", str(proc.pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3.0,
                check=False,
                **windows_hidden_kwargs(),
            )
    else:
        posix_os = cast(Any, os)
        with contextlib.suppress(OSError):
            posix_os.killpg(proc.pid, 9)
    with contextlib.suppress(OSError):
        proc.kill()


def _run_handshake(binary: Path, *, timeout: float = 5.0) -> tuple[int, str, str]:
    """Run sequential ``hello`` -> reply -> ``shutdown`` -> reply -> exit handshake with bounded tree kill."""
    hidden = windows_hidden_kwargs()
    proc = subprocess.Popen(
        [str(binary)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=scrub_child_env(),
        start_new_session=sys.platform != "win32",
        creationflags=int(hidden.get("creationflags", 0)) if sys.platform == "win32" else 0,
        startupinfo=hidden.get("startupinfo") if sys.platform == "win32" else None,
    )
    result_box: list[tuple[int, str, str]] = []
    err_box: list[BaseException] = []
    stderr_chunks: list[bytes] = []
    stderr_kept = 0
    stderr_truncated = False

    def _stderr_worker() -> None:
        nonlocal stderr_kept, stderr_truncated
        if proc.stderr is None:
            return
        with contextlib.suppress(OSError, ValueError):
            while chunk := proc.stderr.read(8192):
                if stderr_kept < _MAX_STDERR_BYTES:
                    take = chunk[: _MAX_STDERR_BYTES - stderr_kept]
                    stderr_chunks.append(take)
                    stderr_kept += len(take)
                    if len(take) < len(chunk):
                        stderr_truncated = True
                else:
                    stderr_truncated = True

    stderr_thread = threading.Thread(target=_stderr_worker, name="cua-probe-stderr", daemon=True)
    stderr_thread.start()

    def _io_worker() -> None:
        lines: list[str] = []
        try:
            if proc.stdin is None or proc.stdout is None or proc.stderr is None:
                raise OSError("Helper stdio pipes were not created.")
            proc.stdin.write(b'{"id": 1, "method": "hello", "params": {}}\n')
            proc.stdin.flush()
            first = proc.stdout.readline(1024 * 1024)
            if first:
                if not first.endswith(b"\n"):
                    raise OSError("Helper hello reply was truncated or missing newline terminator.")
                lines.append(first.decode("utf-8", errors="replace"))
                proc.stdin.write(b'{"id": 2, "method": "shutdown", "params": {}}\n')
                proc.stdin.flush()
                second = proc.stdout.readline(1024 * 1024)
                if second:
                    if not second.endswith(b"\n"):
                        raise OSError("Helper shutdown reply was truncated or missing newline terminator.")
                    lines.append(second.decode("utf-8", errors="replace"))
            proc.stdin.close()
            rc = proc.wait(timeout=max(0.5, timeout))
            stderr_thread.join(timeout=0.5)
            stderr_text = b"".join(stderr_chunks).decode("utf-8", errors="replace")
            if stderr_truncated:
                stderr_text += "\n[stderr truncated]"
            result_box.append((rc, "".join(lines), stderr_text))
        except BaseException as exc:  # noqa: BLE001
            err_box.append(exc)

    worker = threading.Thread(target=_io_worker, name="cua-probe-io", daemon=True)
    worker.start()
    worker.join(timeout=timeout)
    if worker.is_alive():
        _kill_probe_tree(proc)
        worker.join(timeout=0.5)
        stderr_thread.join(timeout=0.5)
        pipes: list[Any] = []
        if not worker.is_alive():
            pipes.extend((proc.stdin, proc.stdout))
        if not stderr_thread.is_alive():
            pipes.append(proc.stderr)
        for pipe in pipes:
            if pipe is not None:
                with contextlib.suppress(OSError, ValueError):
                    pipe.close()
        raise subprocess.TimeoutExpired([str(binary)], timeout)
    if err_box and proc.poll() is None:
        _kill_probe_tree(proc)
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            proc.wait(timeout=1.0)
    stderr_thread.join(timeout=0.5)
    close_pipes: list[Any] = [proc.stdin, proc.stdout]
    if not stderr_thread.is_alive():
        close_pipes.append(proc.stderr)
    for pipe in close_pipes:
        if pipe is not None:
            with contextlib.suppress(OSError, ValueError):
                pipe.close()
    if err_box:
        raise err_box[0]
    if not result_box:
        raise OSError("Helper handshake produced no result.")
    return result_box[0]


def _probe_helper(binary: Path) -> tuple[bool, str]:
    """Run a strict ``hello`` + ``shutdown`` JSONL handshake and verify version, permission_ok, and exit 0."""
    try:
        rc, stdout_text, stderr_text = _run_handshake(binary, timeout=5.0)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"Failed to execute helper {binary}: {exc}"
    if rc != 0:
        err_out = stderr_text.strip()
        return False, f"Helper exited with non-zero code {rc}: {err_out}"

    replies: dict[int, dict[str, Any]] = {}
    for ln in stdout_text.split("\n"):
        if not ln.strip():
            continue
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError as exc:
            return False, f"Helper returned invalid JSONL line: {exc}"
        if not isinstance(obj, dict):
            return False, "Helper returned non-object JSONL reply."
        if "id" in obj:
            raw_id = obj["id"]
            if not isinstance(raw_id, int) or isinstance(raw_id, bool):
                return False, f"Helper returned invalid non-integer reply id: {raw_id!r}"
            replies[raw_id] = obj

    hello = replies.get(1)
    if not hello or hello.get("ok") is not True:
        return False, f"Helper hello failed: {hello}"
    result = hello.get("result")
    if not isinstance(result, dict):
        return False, f"Helper hello returned malformed result: {hello}"
    raw_version = result.get("version")
    version = raw_version.strip() if isinstance(raw_version, str) else ""
    if not version:
        return False, "Helper hello omitted required string 'version' field."
    state = result.get("state")
    if not isinstance(state, dict):
        return False, "Helper hello omitted required 'state' object."
    raw_platform = state.get("platform")
    platform_name = raw_platform.strip() if isinstance(raw_platform, str) and raw_platform.strip() else "unknown"
    if state.get("permission_ok") is not True:
        hint = str(state.get("permission_hint") or "platform backend unavailable")
        return False, f"Helper reported permission_ok!=true on {platform_name}: {hint}"

    shutdown = replies.get(2)
    if not shutdown or shutdown.get("ok") is not True or not isinstance(shutdown.get("result"), dict):
        return False, f"Helper shutdown handshake failed: {shutdown}"
    if shutdown["result"].get("shutdown") is not True:
        return False, f"Helper did not confirm shutdown: {shutdown}"

    try:
        caps = parse_capabilities(result)
    except ComputerError as exc:
        return False, exc.message
    protocol = result.get("protocol_version", "legacy")
    missing = sorted(set(CAPABILITIES) - set(caps))
    status = "missing=" + ",".join(missing) + " (upgrade helper)" if missing else "all capabilities available"
    return True, f"platform={platform_name} version={version} protocol={protocol} {status}"


def _file_op_error(action: str, target: Path, exc: OSError) -> int:
    print(
        f"FAIL: Cannot {action} {target}: {exc}. Close any running icode-cua-helper process and retry.",
        file=sys.stderr,
    )
    return 1


def _install_from_staged(
    staged: Path,
    actual_sha256: str,
    expected_sha256: str,
    install_dir: Path,
    *,
    skip_probe: bool = False,
) -> int:
    """Verify hash & probe on *staged* BEFORE atomically replacing the live helper binary."""
    dest = install_dir / _exe_name()
    try:
        if expected_sha256 and actual_sha256 != expected_sha256:
            print(
                f"FAIL: SHA-256 mismatch: expected {expected_sha256}, got {actual_sha256}",
                file=sys.stderr,
            )
            return 1
        detail = ""
        if not skip_probe:
            ok, detail = _probe_helper(staged)
            if not ok:
                print(
                    f"FAIL: Staged helper failed handshake probe (existing install untouched): {detail}",
                    file=sys.stderr,
                )
                return 1
        try:
            os.replace(staged, dest)
        except OSError as exc:
            return _file_op_error("replace", dest, exc)
    finally:
        # Clean up staged file on any error/mismatch/probe failure (no-op after successful os.replace).
        with contextlib.suppress(OSError):
            staged.unlink(missing_ok=True)
    if detail:
        print(f"Installed & verified: {dest} ({detail}, sha256={actual_sha256})")
    else:
        print(f"Installed: {dest} (sha256={actual_sha256})")
    return 0


def _cmd_check(configured_path: str) -> int:
    helper, source = locate_helper(configured_path)
    if helper is None:
        print(
            "icode-cua-helper NOT found.\n"
            "Install one via:\n"
            "  icode-cua-setup --build [--source-dir <path-to-cua-helper>]\n"
            "  icode-cua-setup --install-from <path-or-https-url> --sha256 <hex>\n"
            "Or point ICODE_CUA_HELPER=/path/to/icode-cua-helper",
            file=sys.stderr,
        )
        return 2
    ok, detail = _probe_helper(helper)
    if not ok:
        print(f"FAIL: Found helper at {helper}, but probe failed: {detail}", file=sys.stderr)
        return 1
    try:
        resolved = helper.resolve()
        with helper.open("rb") as binary:
            digest = hashlib.file_digest(binary, "sha256").hexdigest()
    except OSError as exc:
        return _file_op_error("read", helper, exc)
    print(f"OK: {resolved} (source={source}, {detail}, sha256={digest})")
    return 0


def _find_manifest(source_dir: str) -> Path | None:
    if source_dir:
        candidate = Path(source_dir).expanduser().resolve()
        if candidate.is_file() and candidate.name == "Cargo.toml":
            return candidate
        for sub in (candidate / "Cargo.toml", candidate / "native" / "cua-helper" / "Cargo.toml"):
            if sub.is_file():
                return sub
        return None
    ext_root = Path(__file__).resolve().parents[2]
    for candidate in (
        ext_root / "native" / "cua-helper" / "Cargo.toml",
        Path.cwd() / "native" / "cua-helper" / "Cargo.toml",
        Path.cwd() / "plugins" / "computer-use" / "native" / "cua-helper" / "Cargo.toml",
    ):
        if candidate.is_file():
            return candidate
    return None


def _parse_cargo_executable(stdout: str, *, bin_name: str = "icode-cua-helper") -> Path | None:
    """Extract the built binary path from ``cargo build --message-format=json-render-diagnostics``."""
    found: Path | None = None
    for line in stdout.split("\n"):
        raw = line.strip()
        if not raw or not raw.startswith("{"):
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if not isinstance(msg, dict) or msg.get("reason") != "compiler-artifact":
            continue
        exe = msg.get("executable")
        target = msg.get("target")
        if not isinstance(exe, str) or not exe or not isinstance(target, dict):
            continue
        kind = target.get("kind")
        if not isinstance(kind, list) or "bin" not in kind:
            continue
        if target.get("name") == bin_name:
            found = Path(exe)
    return found


def _cmd_build(source_dir: str, install_dir: Path, *, skip_probe: bool = False) -> int:
    manifest = _find_manifest(source_dir)
    if manifest is None:
        print(
            "FAIL: Could not locate native/cua-helper/Cargo.toml. "
            "Pure-Python wheel installs do not bundle Rust sources; pass --source-dir <path-to-cua-helper> "
            "or use --install-from <binary-or-https-url>.",
            file=sys.stderr,
        )
        return 2
    cargo = which_trusted("cargo")
    if cargo is None:
        print("FAIL: Rust toolchain ('cargo') not found on PATH. Install from https://rustup.rs/.", file=sys.stderr)
        return 2
    cmd = [
        cargo,
        "build",
        "--release",
        "--manifest-path",
        str(manifest),
        "--message-format=json-render-diagnostics",
    ]
    if (manifest.parent / "Cargo.lock").is_file():
        cmd.append("--locked")
    print(f"Building native helper from {manifest} ...")
    try:
        res = subprocess.run(
            cmd,
            cwd=str(manifest.parent),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
    except OSError as exc:
        print(f"FAIL: Cannot start Cargo ({cargo}): {exc}", file=sys.stderr)
        return 1
    if res.returncode != 0:
        return res.returncode
    built = _parse_cargo_executable(res.stdout or "")
    if built is None or not built.is_file():
        print(
            f"FAIL: Build succeeded but cargo did not report an existing 'icode-cua-helper' binary (got: {built})",
            file=sys.stderr,
        )
        return 1
    try:
        with open(built, "rb") as src:
            staged, digest = _stage_stream_and_hash(src, install_dir)
    except (OSError, ValueError) as exc:
        print(f"FAIL: Cannot stage {built} in {install_dir}: {exc}", file=sys.stderr)
        return 1
    return _install_from_staged(staged, digest, "", install_dir, skip_probe=skip_probe)


def _cmd_install_from(source: str, expected_sha256: str, install_dir: Path, *, skip_probe: bool = False) -> int:
    expected = expected_sha256.strip().lower()
    is_url = source.startswith(("https://", "http://"))
    if is_url:
        if not source.startswith("https://"):
            print("FAIL: Remote helper downloads must use https:// URLs.", file=sys.stderr)
            return 2
        if not expected:
            print(
                "FAIL: Remote --install-from downloads require --sha256 <hex> for integrity verification.",
                file=sys.stderr,
            )
            return 2
        opener = urllib.request.build_opener(_HttpsOnlyRedirectHandler)
        req = urllib.request.Request(source, headers={"User-Agent": "icode-cua-setup/0.1"})
        try:
            with opener.open(req, timeout=60) as resp:
                staged, actual = _stage_stream_and_hash(resp, install_dir)
        except (OSError, ValueError) as exc:
            print(f"FAIL: Download error: {exc}", file=sys.stderr)
            return 1
    else:
        try:
            local_path = Path(source).expanduser().resolve()
            if local_path.is_dir():
                print(f"FAIL: Local helper file not found: {local_path}", file=sys.stderr)
                return 2
            with open(local_path, "rb") as src:
                if not stat.S_ISREG(os.fstat(src.fileno()).st_mode):
                    print(f"FAIL: Local helper path is not a regular file: {local_path}", file=sys.stderr)
                    return 2
                staged, actual = _stage_stream_and_hash(src, install_dir)
        except FileNotFoundError, IsADirectoryError:
            print(f"FAIL: Local helper file not found: {source}", file=sys.stderr)
            return 2
        except (OSError, ValueError) as exc:
            print(f"FAIL: Failed reading local helper file: {exc}", file=sys.stderr)
            return 1
    return _install_from_staged(staged, actual, expected, install_dir, skip_probe=skip_probe)


def _cmd_uninstall(install_dir: Path) -> int:
    target = install_dir / _exe_name()
    try:
        target.unlink()
    except FileNotFoundError:
        print(f"No helper binary present at {target}")
        return 0
    except OSError as exc:
        return _file_op_error("remove", target, exc)
    print(f"Removed {target}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="icode-cua-setup",
        description="Manage the standalone native icode-cua-helper binary for icode-computer-use.",
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--check", action="store_true", help="Locate and handshake-probe the active native helper")
    group.add_argument("--build", action="store_true", help="Compile native/cua-helper with cargo and install it")
    group.add_argument("--install-from", metavar="PATH_OR_HTTPS_URL", help="Install a prebuilt helper binary")
    group.add_argument("--uninstall", action="store_true", help="Remove the user-installed helper binary")
    parser.add_argument("--source-dir", default="", help="Path to native/cua-helper directory (with --build)")
    parser.add_argument("--sha256", default="", help="Expected SHA-256 hex digest (required for https:// URLs)")
    parser.add_argument(
        "--install-dir",
        default="",
        help=f"Target directory (default: {default_user_helper_dir()})",
    )
    parser.add_argument(
        "--no-probe", action="store_true", help="Skip hello/shutdown handshake verification after install"
    )
    args = parser.parse_args(list(argv) if argv is not None else None)
    install_dir = Path(args.install_dir).expanduser() if args.install_dir else default_user_helper_dir()

    if args.build:
        return _cmd_build(args.source_dir, install_dir, skip_probe=args.no_probe)
    if args.install_from:
        return _cmd_install_from(args.install_from, args.sha256, install_dir, skip_probe=args.no_probe)
    if args.uninstall:
        return _cmd_uninstall(install_dir)
    return _cmd_check(os.environ.get("ICODE_CUA_HELPER", ""))


if __name__ == "__main__":
    sys.exit(main())
