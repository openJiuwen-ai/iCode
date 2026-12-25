# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Owned Chrome/Edge discovery, isolated temporary profile launch, and DevTools endpoint probing."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import shutil
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from ..protocol import BrowserError
from .process import ChildProcess, spawn_browser, which_trusted

logger = logging.getLogger(__name__)

_POLL_INTERVAL: Final = 0.05
_HTTP_TIMEOUT: Final = 5.0
_WHICH_NAMES: Final = (
    "google-chrome",
    "google-chrome-stable",
    "chrome",
    "chromium",
    "chromium-browser",
    "msedge",
    "microsoft-edge",
)


@dataclass(frozen=True)
class LaunchResult:
    """One launched browser process, its loopback DevTools WS URL, and its isolated temp profile."""

    endpoint: str
    browser_ws: str
    child: ChildProcess
    profile_dir: Path


def _fixed_candidates() -> list[str]:
    if sys.platform == "win32":
        candidates: list[str] = []
        for root in (
            os.environ.get("ProgramFiles"),
            os.environ.get("ProgramFiles(x86)"),
            os.environ.get("LOCALAPPDATA"),
        ):
            if root:
                candidates.append(str(Path(root) / "Google" / "Chrome" / "Application" / "chrome.exe"))
        for edge_root in (os.environ.get("ProgramFiles(x86)"), os.environ.get("ProgramFiles")):
            if edge_root:
                path = str(Path(edge_root) / "Microsoft" / "Edge" / "Application" / "msedge.exe")
                if path not in candidates:
                    candidates.append(path)
        prog = os.environ.get("ProgramFiles")
        if prog:
            candidates.append(str(Path(prog) / "Chromium" / "Application" / "chrome.exe"))
        return candidates
    if sys.platform == "darwin":
        return [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
    return [
        "/usr/bin/google-chrome-stable",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/microsoft-edge",
    ]


def _win_registry_chrome() -> str | None:
    if sys.platform != "win32":
        return None
    try:
        import winreg
    except ImportError:
        return None
    key_path = r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key_path) as key:
            value, _ = winreg.QueryValueEx(key, "")
    except OSError:
        return None
    candidate = str(value).strip().strip('"')
    return candidate if candidate and os.path.isfile(candidate) else None


def discover_chrome(configured: str = "") -> str | None:
    """Find Chrome/Chromium/Edge: configured path -> standard locations -> HKLM registry -> trusted PATH."""
    if configured:
        return configured if os.path.isfile(configured) else None
    for candidate in _fixed_candidates():
        if os.path.isfile(candidate):
            return candidate
    if registered := _win_registry_chrome():
        return registered
    for name in _WHICH_NAMES:
        if found := which_trusted(name):
            return found
    return None


def chrome_argv(exe: str, profile: Path, *, headless: bool) -> list[str]:
    """Owned Chrome flags (ephemeral port, isolated profile, no ``--remote-allow-origins``)."""
    argv = [
        exe,
        "--remote-debugging-port=0",
        f"--user-data-dir={profile}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-popup-blocking",
        "--hide-crash-restore-bubble",
        "--window-size=1280,900",
    ]
    if headless:
        argv.append("--headless=new")
    argv.append("about:blank")
    return argv


_STALE_PROFILE_MAX_AGE_SECONDS = 86400.0
_stale_sweep_done = False


_PROFILE_LOCK = ".icode-owner"
_RETIREMENT = ".icode-retired"


def sweep_stale_profiles(
    *,
    base_dir: Path | None = None,
    exclude: Path | None = None,
    max_age_seconds: float = _STALE_PROFILE_MAX_AGE_SECONDS,
) -> int:
    """Retry only disposals authorized by the owner after process-tree exit.

    A profile has one owner (exclusive mkdtemp, never reopened). Even a dead
    owner is insufficient evidence of browser exit. Leave unmarked profiles
    alone, including legacy profiles and those orphaned during a crash.
    """
    root = base_dir if base_dir is not None else Path(tempfile.gettempdir())
    cutoff = time.time() - max(0.0, max_age_seconds)
    removed = 0
    try:
        entries = list(root.glob("icode-chrome-*"))
    except OSError:
        return 0
    for entry in entries:
        if exclude is not None and entry == exclude:
            continue
        try:
            if entry.is_symlink() or entry.is_junction() or not entry.is_dir():
                continue
            if entry.stat().st_mtime > cutoff:
                continue
            receipt = entry / _RETIREMENT
            if receipt.is_symlink() or not receipt.is_file():
                continue
            # mkdir is a cross-process exclusive claim. A crashed holder
            # cannot transfer ownership just by losing a process handle.
            (entry / _PROFILE_LOCK).mkdir()
            try:
                receipt.unlink()
            except OSError:
                with contextlib.suppress(OSError):
                    (entry / _PROFILE_LOCK).rmdir()
                raise
            cleanup_profile(entry, retries=1)
            if not entry.exists():
                removed += 1
        except OSError:
            continue
    return removed


def cleanup_profile(profile_dir: Path, *, retries: int = 12, delay: float = 0.08) -> None:
    """Best-effort recursive deletion of a temporary Chrome profile (retries brief Windows file locks)."""
    resolved = profile_dir.resolve()
    if resolved == resolved.parent or resolved == Path.cwd().resolve() or (resolved / ".git").exists():
        return
    for attempt in range(max(1, retries)):
        if not profile_dir.exists():
            return
        try:
            shutil.rmtree(profile_dir)
            return
        except OSError:
            if attempt + 1 < retries:
                time.sleep(delay)
    with contextlib.suppress(OSError):
        # Only called after confirmed exit (or before any child was spawned).
        # Publish last: rmtree may have deleted only part of the tree.
        (profile_dir / _RETIREMENT).touch(exist_ok=False)
    with contextlib.suppress(OSError):
        (profile_dir / _PROFILE_LOCK).rmdir()


def _read_port_file(port_file: Path) -> int | None:
    try:
        text = port_file.read_text(encoding="utf-8")
    except OSError:
        return None
    if "\n" not in text:
        return None
    first = text.splitlines()[0].strip() if text.strip() else ""
    try:
        port = int(first)
    except ValueError:
        return None
    return port if 1 <= port <= 65535 else None


async def _await_devtools_port(port_file: Path, child: ChildProcess, ready_timeout: float) -> int:
    deadline = asyncio.get_running_loop().time() + ready_timeout
    while True:
        if (port := _read_port_file(port_file)) is not None:
            return port
        if not child.alive:
            raise BrowserError("unavailable", "Browser process exited before DevTools became ready.")
        if asyncio.get_running_loop().time() >= deadline:
            raise BrowserError("timeout", f"Timed out waiting for DevToolsActivePort after {ready_timeout:g}s.")
        await asyncio.sleep(_POLL_INTERVAL)


async def _read_http_body(reader: asyncio.StreamReader) -> bytes:
    status_line = await reader.readline()
    if not status_line:
        raise BrowserError("unavailable", "Empty HTTP response from DevTools /json/version.")
    parts = status_line.decode("latin-1", "replace").split()
    status = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
    headers: dict[str, str] = {}
    while True:
        line = await reader.readline()
        if not line or line in (b"\r\n", b"\n"):
            break
        text = line.decode("latin-1", "replace").rstrip("\r\n")
        if ":" in text:
            name, value = text.split(":", 1)
            headers[name.strip().lower()] = value.strip()
    if status != 200:
        raise BrowserError("unavailable", f"DevTools /json/version returned HTTP {status}.")
    length = int(headers.get("content-length", "0") or "0")
    return await reader.readexactly(length) if length else await reader.read()


async def _fetch_browser_ws(host: str, port: int) -> str:
    reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), _HTTP_TIMEOUT)
    host_header = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
    try:
        request = (
            "GET /json/version HTTP/1.1\r\n"
            f"Host: {host_header}\r\n"
            "Accept: application/json\r\n"
            "Connection: close\r\n\r\n"
        )
        writer.write(request.encode("ascii"))
        await asyncio.wait_for(writer.drain(), _HTTP_TIMEOUT)
        body = await asyncio.wait_for(_read_http_body(reader), _HTTP_TIMEOUT)
    finally:
        with contextlib.suppress(Exception):
            writer.close()
            await asyncio.wait_for(writer.wait_closed(), timeout=2.0)
    payload = json.loads(body.decode("utf-8"))
    url = str(payload.get("webSocketDebuggerUrl", ""))
    if not url:
        raise BrowserError("unavailable", "DevTools /json/version omitted webSocketDebuggerUrl.")
    return url


async def _browser_ws_endpoint(port: int, *, retry_seconds: float = 3.0) -> str:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.0, retry_seconds)
    last_error = "unknown"
    while True:
        for host in ("127.0.0.1", "::1"):
            try:
                return await _fetch_browser_ws(host, port)
            except Exception as exc:  # noqa: BLE001 — try next loopback address
                last_error = f"{host}: {exc!r}"
        if loop.time() >= deadline:
            break
        await asyncio.sleep(_POLL_INTERVAL)
    raise BrowserError("unavailable", f"Could not probe DevTools /json/version ({last_error}).")


async def launch_chrome(
    *,
    executable: str = "",
    headless: bool = True,
    ready_timeout: float = 20.0,
    on_spawn: Callable[[LaunchResult], None] | None = None,
    should_abort: Callable[[], bool] | None = None,
) -> LaunchResult:
    """Launch an owned Chrome instance with an isolated temporary profile and wait for its CDP endpoint."""
    exe = discover_chrome(executable)
    if not exe:
        hint = f" ({executable})" if executable else ""
        raise BrowserError("unavailable", f"No Chrome/Chromium/Edge executable found{hint}.")
    global _stale_sweep_done
    if not _stale_sweep_done:
        try:
            await asyncio.to_thread(sweep_stale_profiles)
        except OSError:
            pass
        else:
            _stale_sweep_done = True
    if should_abort is not None and should_abort():
        raise BrowserError("cancelled", "Browser launch aborted before process spawn.")
    profile_dir = Path(tempfile.mkdtemp(prefix="icode-chrome-"))
    if sys.platform != "win32":
        with contextlib.suppress(OSError):
            os.chmod(profile_dir, 0o700)
    child: ChildProcess | None = None
    try:
        (profile_dir / _PROFILE_LOCK).mkdir()
        if should_abort is not None and should_abort():
            raise BrowserError("cancelled", "Browser launch aborted before process spawn.")
        argv = chrome_argv(exe, profile_dir, headless=headless)
        child = spawn_browser(argv, log_path=profile_dir / "chrome.log", headless=headless)
        if on_spawn is not None:
            on_spawn(LaunchResult(endpoint="", browser_ws="", child=child, profile_dir=profile_dir))
        port = await _await_devtools_port(profile_dir / "DevToolsActivePort", child, ready_timeout)
        browser_ws = await _browser_ws_endpoint(port)
        result = LaunchResult(
            endpoint=f"http://127.0.0.1:{port}",
            browser_ws=browser_ws,
            child=child,
            profile_dir=profile_dir,
        )
        if on_spawn is not None:
            on_spawn(result)
        return result
    except BaseException:
        if on_spawn is not None and child is not None:
            # Ownership transferred synchronously via on_spawn; caller is the sole terminator.
            raise
        if child is not None:
            try:
                await child.terminate_tree(timeout=2.0)
            except asyncio.CancelledError:
                child.terminate_tree_sync(timeout=2.0)
                if not child.alive:
                    cleanup_profile(profile_dir)
                raise
        if child is None or not child.alive:
            try:
                await asyncio.to_thread(cleanup_profile, profile_dir)
            except asyncio.CancelledError:
                cleanup_profile(profile_dir)
                raise
        raise
