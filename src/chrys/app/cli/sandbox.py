# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``icode sandbox``: inspect the file-access sandbox from outside a session.

- ``status``: whether this machine can confine iCode and whether it would
  (settings, environment); ``--session ID`` adds that session's grants and its
  recent sandbox events from the audit log.
- ``grants``: durable grants (session and working directory); ``--revoke ID`` removes one.
- ``probe``: start a confined process and check every boundary for real.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from collections import deque
from pathlib import Path
from typing import Any, TypedDict

from chrys.foundation import guard as core_guard
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.platform import conventional_config_dir
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.foundation.sandbox.process import policy
from chrys.foundation.sandbox.process.bootstrap import settings_for
from chrys.foundation.sandbox.process.grants import GrantStore
from chrys.foundation.sandbox.process.runtime import confine
from chrys.foundation.sandbox.selection import SandboxBackend
from chrys.foundation.util.session_ids import (
    SESSION_SHORT_ID_LEN,
    normalized_session_id,
    session_id_key,
    session_short_id,
)


class BackendCapability(TypedDict):
    supported: bool
    works: bool | None
    live_check: str
    mechanism: str


class StatusReport(TypedDict, total=False):
    backend: str
    warnings: list[str]
    selected_backend: str
    selected_enabled: bool
    scope: str
    active_in_this_process: bool
    platform: str
    supported: bool
    mechanism: str
    works: bool | None
    live_check: str
    enabled_at_next_start: bool
    decided_by: str
    on_unavailable: str
    private_roots: list[str]
    floor: list[str]
    main_allow_extra: list[str]
    commands_allow_extra: list[str]
    commands_write_extra: list[str]
    write_floor: list[str]
    session: str
    grants: list[dict[str, Any]]
    events: list[dict[str, Any]]
    backends: dict[str, BackendCapability]


def _print_json(value: object) -> None:
    # Escape undecodable filename bytes after serialization so JSON readers
    # recover the original path even when stdout replaces encoding errors.
    print(surrogate_safe_text(json.dumps(value, indent=2, ensure_ascii=False)))


def _config_dir() -> Path:
    return Path(confine.real(str(conventional_config_dir())))


_LIVE_CHECK = (
    "import sys; sys.path.insert(0, sys.argv[1]); import confine; "
    "confine.apply(confine.Profile(mode='except', deny_roots=[sys.argv[2]])); confine.self_check(sys.argv[2])"
)


def _live_check() -> tuple[bool, str]:
    """Confine a throwaway process the way iCode would and check it took effect."""
    runtime_dir = str(Path(confine.__file__).resolve().parent)
    try:
        result = subprocess.run(
            [sys.executable, "-I", "-S", "-c", _LIVE_CHECK, runtime_dir, policy.home()],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=30,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return False, "live check timed out after 30s"
    except OSError as exc:
        return False, f"live check failed to start: {exc}"
    if result.returncode == 0:
        return True, "confinement works"
    return False, (result.stderr.strip().splitlines() or ["unknown failure"])[-1]


def _failure(args: argparse.Namespace, code: str, message: str, exit_code: int = 1) -> int:
    if args.json:
        _print_json({"code": code, "error": message})
    else:
        print(surrogate_safe_text(message), file=sys.stderr)
    return exit_code


def _status(args: argparse.Namespace) -> int:
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings import resolve_sessions_dir

    freeze_process_env()
    config_dir = _config_dir()
    sessions_dir = resolve_sessions_dir(config_dir, create=False)
    report: StatusReport = {}
    roots: list[str] = []
    if args.session:
        unreadable: set[Path] = set()
        store = GrantStore(config_dir / "sandbox", on_unreadable=unreadable.add)
        resolved = _resolve_session_scope(sessions_dir, args.session, store)
        session_id, workdir = resolved or (args.session.strip(), "")
        roots = [workdir] if workdir else []
        report["session"] = session_id
        report["grants"] = [g.__dict__ for g in store.entries(session_id, workdir)]
        _warn_unreadable(unreadable)
    try:
        _, decision = core_guard.decide(
            [], config_dir, resolve_launch_roots=(lambda _: roots) if args.session else None
        )
    except ValueError as exc:
        return _failure(args, "sandbox_config_error", str(exc), 2)
    ok, mechanism = confine.available()
    live_ok, live = _live_check() if ok else (False, mechanism)
    capabilities: dict[str, BackendCapability] = {
        SandboxBackend.PROCESS: {"supported": ok, "works": live_ok, "live_check": live, "mechanism": mechanism},
        SandboxBackend.JIUWENBOX: {
            "supported": sys.platform == "linux",
            "works": None,
            "live_check": "Not checked; the selected Shell backend starts on its first command.",
            "mechanism": SandboxBackend.JIUWENBOX,
        },
    }
    warnings = list(decision.configuration_warnings)
    if decision.settings_problem:
        warnings.append(f"settings not read: {decision.settings_problem}")
    report["backends"] = capabilities
    report["selected_backend"] = decision.backend
    report["selected_enabled"] = decision.selected_enabled
    if args.session:
        report["events"] = _session_events(config_dir, report["session"], limit=args.limit, resolve_id=resolved is None)
        if resolved is None and report["events"]:
            report["session"] = report["events"][-1]["scope"]
    if warnings:
        if args.json:
            report["warnings"] = warnings
        else:
            for warning in warnings:
                print(surrogate_safe_text(f"Warning: {warning}"), file=sys.stderr)
    if decision.backend == SandboxBackend.JIUWENBOX and not args.session:
        report.update(
            {
                "backend": decision.backend,
                "scope": "shell_commands",
                "enabled_at_next_start": decision.selected_enabled,
                "supported": capabilities[SandboxBackend.JIUWENBOX]["supported"],
                "active_in_this_process": False,
                "works": None,
                "live_check": capabilities[SandboxBackend.JIUWENBOX]["live_check"],
            }
        )
        if args.json:
            _print_json(report)
        else:
            print(f"Backend:        {decision.backend} (Shell commands only)")
            print(f"Next start:     {'sandbox ON' if decision.selected_enabled else 'sandbox off'}")
            print(f"Supported here: {report['supported']}")
            print(report["live_check"])
            print(f"process: supported={ok}, works={live_ok} ({mechanism}; {live})")
        return 0
    settings = settings_for(decision, config_dir)
    report.update(
        {
            "backend": SandboxBackend.PROCESS,
            "scope": "file_and_command_access",
            "active_in_this_process": core_guard.current().active,
            "platform": confine.PLATFORM,
            "supported": ok,
            "mechanism": mechanism,
            "works": live_ok,
            "live_check": live,
            "enabled_at_next_start": decision.selected_enabled,
            "decided_by": settings.source,
            "on_unavailable": settings.on_unavailable,
            "private_roots": policy.private_roots(),
            "floor": policy.floor(settings.floor_extra),
            "main_allow_extra": settings.main_allow,
            "commands_allow_extra": settings.shell_allow,
            "commands_write_extra": settings.shell_write,
            "write_floor": policy.write_floor(config_dir, (str(sessions_dir),)),
        }
    )
    if args.json:
        _print_json(report)
        return 0
    print(f"Backend:        {SandboxBackend.PROCESS} (file and command access)")
    selected_scope = " (Shell commands only)" if decision.backend == SandboxBackend.JIUWENBOX else ""
    print(f"Selected:       {decision.backend}{selected_scope}")
    print(
        f"Platform:       {report['platform']} ({'supported: ' + mechanism if ok else 'NOT supported: ' + mechanism})"
    )
    print(f"Live check:     {'OK' if live_ok else 'FAILED'} ({live})")
    state = "sandbox ON" if decision.selected_enabled else "sandbox off"
    print(f"Next start:     {state} ({decision.backend}, decided by {settings.source})")
    print(f"If unavailable: {settings.on_unavailable}")
    print("Private roots:  " + surrogate_safe_text(", ".join(report["private_roots"])))
    print("Never granted:  " + surrogate_safe_text(", ".join(report["floor"])))
    print("Never writable: " + surrogate_safe_text(", ".join(report["write_floor"])))
    if args.session:
        print(surrogate_safe_text(f"\nSession {report['session']} (process grants and events)"))
        for grant in report["grants"]:
            print(
                f"  grant {grant['id']}  {grant['kind']:8} {grant.get('access', 'read'):5} {surrogate_safe_text(grant['path'])}"
            )
        if not report["grants"]:
            print("  (no durable grants)")
        for event in report["events"]:
            name = event.get("event")
            label = name if isinstance(name, str) and name else "unknown"
            timestamp = event.get("t")
            when = "-" if timestamp is None else timestamp
            print(surrogate_safe_text(f"  {when}  {label:14} {event.get('path') or ''} {event.get('outcome') or ''}"))
    return 0


def _resolve_session_scope(sessions_dir: Path, selector: str, store: GrantStore) -> tuple[str, str] | None:
    """Resolve the canonical session ID and the primary used on restore."""
    from chrys.app.cli.launch_cwd import resolve_restored_workspace
    from chrys.service.state.store import AmbiguousSessionIdError, JsonFileStateStore

    cleaned = selector.strip()
    if not cleaned:
        return selector, ""
    if sessions_dir.is_dir():
        try:
            meta = JsonFileStateStore(sessions_dir).resolve_startup_session_sync(cleaned)
        except AmbiguousSessionIdError:
            return cleaned, ""
        except OSError, ValueError:
            meta = None
        if meta is not None:
            try:
                _, primary = resolve_restored_workspace(meta)
            except OSError:
                primary = ""
            return meta.session_id, primary
    # Only the sandbox records may remain. Inspect the session filenames
    # without loading every other session's grants or inferring a workspace.
    key = normalized_session_id(cleaned)
    if key is None:
        return cleaned, ""
    matches = [scope for scope in store.persisted_session_ids() if _matches_selector(scope, key)]
    if not matches:
        return None  # An unsaved session may have only audit events.
    return (matches[0] if len(matches) == 1 else cleaned), ""


def _matches_selector(scope: str, key: str) -> bool:
    candidate = normalized_session_id(scope)
    return candidate is not None and (candidate == key or candidate[:SESSION_SHORT_ID_LEN] == key)


def _session_events(config_dir: Path, session: str, *, limit: int, resolve_id: bool = False) -> list[dict[str, Any]]:
    """The session's own sandbox log when it has one, else its lines of the process-wide log."""
    if limit == 0:
        return []

    from chrys.foundation.config.settings import resolve_sessions_dir

    key = session_id_key(session)
    matched = None
    path = config_dir / "sandbox" / "audit.jsonl"
    try:
        folder = session_short_id(key if resolve_id else session)
        own = resolve_sessions_dir(config_dir, create=False) / folder / core_guard.SANDBOX_EVENTS_FILE
    except OSError:
        own = None
    if own is not None and own.is_file():
        path = own
    events: deque[dict[str, Any]] = deque(maxlen=min(limit, sys.maxsize))
    try:
        # Decode inside the per-record error handler. A partial final
        # write can end in the middle of a UTF-8 character.
        with path.open("rb") as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(record, dict) or not isinstance(scope := record.get("scope"), str):
                    continue
                if resolve_id:
                    if not _matches_selector(scope, key):
                        continue
                    # Keep the identity even when the deque drops earlier events.
                    identity = session_id_key(scope)
                    if matched is not None and matched != identity:
                        return []
                    matched = identity
                elif scope != session and session_id_key(scope) != key:
                    continue
                events.append(record)
    except OSError:
        return []
    return list(events)


def _warn_unreadable(paths: set[Path]) -> None:
    for path in sorted(paths):
        print(surrogate_safe_text(f"Skipping unreadable sandbox grant file: {path}"), file=sys.stderr)


def _grants(args: argparse.Namespace) -> int:
    unreadable: set[Path] = set()
    store = GrantStore(_config_dir() / "sandbox", on_unreadable=unreadable.add)
    if args.revoke is not None:
        try:
            grant = store.revoke_persisted(args.revoke)
        except (OSError, ValueError) as exc:
            return _failure(args, "grant_revoke_failed", f"Cannot revoke sandbox grant: {exc}")
        _warn_unreadable(unreadable)
        if grant is None:
            return _failure(args, "grant_not_found", f"No durable grant with id {args.revoke}")
        if args.json:
            print(json.dumps({"revoked": True, "id": grant.id}))
        else:
            print(surrogate_safe_text(f"Revoked {grant.kind} grant {grant.id}: {grant.path}"))
        return 0
    grants = store.list_persisted()
    _warn_unreadable(unreadable)
    if args.json:
        _print_json([g.__dict__ for g in grants])
        return 0
    if not grants and not unreadable:
        print("No durable sandbox grants.")
    for grant in grants:
        where = grant.workdir_root if grant.kind == "workdir" else grant.scope_key
        print(surrogate_safe_text(f"{grant.id}  {grant.kind:8} {grant.access:5} {grant.path}  ({where})"))
    return 0


_PROBE = r"""
import json, os, subprocess, sys
from pathlib import Path
ws, secret, floor_dir, config_dir = sys.argv[1:]
from chrys.foundation.sandbox.process import bootstrap, client, policy
_argv, status = bootstrap.install_at_startup(["--sandbox", "-C", ws], config_dir=Path(config_dir))
results = {"status": status.label(), "mechanism": status.mechanism, "checks": []}
def check(name, expect_ok, fn):
    try:
        fn(); ok = True; detail = ""
    except Exception as exc:
        ok = False; detail = type(exc).__name__
    results["checks"].append({"name": name, "expected": "allow" if expect_ok else "deny", "got": "allow" if ok else "deny", "pass": ok == expect_ok, "detail": detail})
def run(cmd):
    subprocess.run(cmd, capture_output=True, check=True)
check("main: read workspace file", True, lambda: open(os.path.join(ws, "f.txt")).read())
check("main: read private file outside workspace", False, lambda: open(os.path.join(secret, "f.txt")).read())
check("main: list home directory", False, lambda: os.listdir(os.path.expanduser("~")))
check("command: cat workspace file", True, lambda: run(["cat", os.path.join(ws, "f.txt")]))
check("command: cat private file", False, lambda: run(["cat", os.path.join(secret, "f.txt")]))
scope = policy.Scope(key="probe", roots=(ws,))
with client.scoped(scope):
    check("scope: read workspace file", True, lambda: open(os.path.join(ws, "f.txt")).read())
    check("scope: read outside workspace", False, lambda: open(os.path.join(secret, "f.txt")).read())
    check("scope: read iCode config dir", False, lambda: os.listdir(str(client.runtime().config_dir)))
    rt = client.runtime()
    rt.grant(scope, "turn", secret)
    check("scope: read after turn grant", True, lambda: open(os.path.join(secret, "f.txt")).read())
    check("scope: command after turn grant", True, lambda: run(["cat", os.path.join(secret, "f.txt")]))
    rt.end_turn("probe")
    check("scope: read after turn end", False, lambda: open(os.path.join(secret, "f.txt")).read())
    check("scope: grant a protected path", False, lambda: rt.grant(scope, "session", floor_dir))
    write = lambda path: run(["sh", "-c", f"echo x > {path!r}"])
    check("command: write workspace", True, lambda: write(os.path.join(ws, "w.txt")))
    check("command: write outside workspace", False, lambda: write(os.path.join(secret, "w.txt")))
    read_grant = rt.grant(scope, "session", secret)
    check("command: write after a read grant", False, lambda: write(os.path.join(secret, "w.txt")))
    rt.revoke(read_grant.id)
    write_grant = rt.grant(scope, "turn", secret, access="write")
    check("command: write after a write grant", True, lambda: write(os.path.join(secret, "w.txt")))
    rt.end_turn("probe")
    check("command: write after the turn ends", False, lambda: write(os.path.join(secret, "w2.txt")))
    check("scope: write grant on a startup file", False, lambda: rt.grant(scope, "turn", os.path.expanduser("~/.zshrc"), access="write"))
print(json.dumps(results))
"""


def _run_probe() -> subprocess.CompletedProcess[str]:
    with tempfile.TemporaryDirectory(
        prefix=".icode-sandbox-probe-", dir=policy.home(), ignore_cleanup_errors=True
    ) as base:
        ws, secret = os.path.join(base, "ws"), os.path.join(base, "secret")
        for directory in (ws, secret):
            os.makedirs(directory)
            Path(directory, "f.txt").write_text("probe\n", encoding="utf-8")
        floor_dir = os.path.join(base, ".ssh")
        config_dir = os.path.join(base, ".chrys")
        os.makedirs(config_dir)
        env = {
            **{key: value for key, value in os.environ.items() if not key.startswith("CHRYS_")},
            "HOME": base,
            "USERPROFILE": base,
            "APPDATA": base,
            "CHRYS_FILE_SANDBOX_ON_UNAVAILABLE": "refuse",
            "CHRYS_OTEL": "0",
        }
        return subprocess.run(
            [sys.executable, "-c", _PROBE, ws, secret, floor_dir, config_dir],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            env=env,
            cwd=ws,
            timeout=120,
            check=False,
        )


def _probe(args: argparse.Namespace) -> int:
    try:
        ok, mechanism = confine.available()
        if not ok:
            return _failure(args, "probe_unsupported", f"Sandbox not supported here: {mechanism}", 2)
        proc = _run_probe()
    except subprocess.TimeoutExpired as exc:
        return _failure(args, "probe_timeout", f"Probe timed out after {exc.timeout} seconds.")
    except (OSError, UnicodeError) as exc:
        return _failure(args, "probe_io", f"Probe failed to run: {exc}")
    if proc.returncode != 0:
        return _failure(args, "probe_exit", f"Probe failed to run (exit {proc.returncode}):\n{proc.stderr.strip()}")
    line = next((line for line in reversed(proc.stdout.splitlines()) if line.startswith("{")), "")
    try:
        results = json.loads(line)
        checks = results["checks"]
        if not isinstance(checks, list) or not checks or not all(isinstance(item["pass"], bool) for item in checks):
            raise ValueError
        lines = [f"Sandbox state: {results['status']} ({results['mechanism']})"]
        for item in checks:
            mark = "PASS" if item["pass"] else "FAIL"
            lines.append(f"  [{mark}] {item['name']:42} expected {item['expected']:5} got {item['got']}")
    except KeyError, TypeError, ValueError:
        return _failure(args, "probe_invalid", "Probe returned an invalid or incomplete report.")
    print(json.dumps(results, indent=2) if args.json else "\n".join(lines))
    return 0 if all(item["pass"] for item in checks) else 1


def _event_limit(value: str) -> int:
    limit = int(value)
    if limit < 0:
        raise argparse.ArgumentTypeError("event limit must be non-negative")
    return limit


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog=f"{APP_COMMAND} sandbox",
        description="Inspect sandbox selection; grants and probe inspect the process backend.",
    )
    sub = parser.add_subparsers(dest="action")
    status = sub.add_parser("status", help="Platform support, settings and (with --session) a session's grants")
    status.add_argument("--session", help="Show this session's grants and recent sandbox events")
    status.add_argument("--limit", type=_event_limit, default=20, help="Events with --session (default: 20, 0: none)")
    status.add_argument("--json", action="store_true")
    grants = sub.add_parser("grants", help="List durable grants, or revoke one")
    grants.add_argument("--revoke", metavar="ID")
    grants.add_argument("--json", action="store_true")
    probe = sub.add_parser("probe", help="Start a confined process and check every boundary")
    probe.add_argument("--json", action="store_true")
    args = parser.parse_args(argv or ["status"])

    from chrys.orchestration.startup import configure_utf8_stdio

    # Inspection must not migrate or rewrite the user's configuration.
    configure_utf8_stdio()
    if args.action in (None, "status"):
        if args.action is None:
            args = parser.parse_args(["status"])
        return _status(args)
    if args.action == "grants":
        return _grants(args)
    return _probe(args)
