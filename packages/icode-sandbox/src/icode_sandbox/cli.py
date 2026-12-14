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
import shutil
import subprocess
import sys
import tempfile
from collections import deque
from pathlib import Path
from typing import Any, TypedDict

from chrys.foundation import guard as core_guard
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.platform import conventional_config_dir
from chrys.foundation.sandbox.selection import SandboxBackend
from icode_sandbox import policy
from icode_sandbox.bootstrap import settings_for
from icode_sandbox.grants import GrantStore
from icode_sandbox.runtime import confine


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
        session_id, workdir = _resolve_session_scope(sessions_dir, args.session, store)
        roots = [workdir] if workdir else []
        report["session"] = session_id
        report["grants"] = [g.__dict__ for g in store.entries(session_id, workdir)]
        _warn_unreadable(unreadable)
    try:
        _, decision = core_guard.decide(
            [], config_dir, resolve_launch_roots=(lambda _: roots) if args.session else None
        )
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    ok, mechanism = confine.available()
    live_ok, live = _live_check() if ok else (False, mechanism)
    capabilities: dict[str, BackendCapability] = {
        "process": {"supported": ok, "works": live_ok, "live_check": live, "mechanism": mechanism},
        "jiuwenbox": {
            "supported": sys.platform == "linux",
            "works": None,
            "live_check": "Not checked; the selected Shell backend starts on its first command.",
            "mechanism": "jiuwenbox",
        },
    }
    warnings = list(decision.configuration_warnings)
    if decision.settings_problem:
        warnings.append(f"settings not read: {decision.settings_problem}")
    report["backends"] = capabilities
    report["selected_backend"] = decision.backend
    report["selected_enabled"] = decision.selected_enabled
    if args.session:
        report["events"] = _session_events(config_dir, report["session"], limit=args.limit)
    if warnings:
        if args.json:
            report["warnings"] = warnings
        else:
            for warning in warnings:
                print(f"Warning: {warning}", file=sys.stderr)
    if decision.backend == SandboxBackend.JIUWENBOX and not args.session:
        report.update(
            {
                "backend": decision.backend,
                "scope": "shell_commands",
                "enabled_at_next_start": decision.selected_enabled,
                "supported": capabilities["jiuwenbox"]["supported"],
                "active_in_this_process": False,
                "works": None,
                "live_check": capabilities["jiuwenbox"]["live_check"],
            }
        )
        if args.json:
            print(json.dumps(report, indent=2, ensure_ascii=False))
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
        print(json.dumps(report, indent=2, ensure_ascii=False))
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
    print("Private roots:  " + ", ".join(report["private_roots"]))
    print("Never granted:  " + ", ".join(report["floor"]))
    print("Never writable: " + ", ".join(report["write_floor"]))
    if args.session:
        print(f"\nSession {report['session']} (process grants and events)")
        for grant in report["grants"]:
            print(f"  grant {grant['id']}  {grant['kind']:8} {grant.get('access', 'read'):5} {grant['path']}")
        if not report["grants"]:
            print("  (no durable grants)")
        for event in report["events"]:
            print(f"  {event.get('t')}  {event.get('event'):14} {event.get('path', '')} {event.get('outcome', '')}")
    return 0


def _resolve_session_scope(sessions_dir: Path, selector: str, store: GrantStore) -> tuple[str, str]:
    """Resolve the canonical session ID and the primary used on restore."""
    from chrys.app.cli.launch_cwd import resolve_restored_workspace
    from chrys.foundation.util.session_ids import session_short_id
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
    # Fall back to persisted grant scope keys when only sandbox state exists.
    short = cleaned.lower()
    matches = {
        grant.scope_key
        for grant in store.list_persisted()
        if grant.kind == "session" and session_short_id(grant.scope_key).lower() == short
    }
    if len(matches) == 1:
        return next(iter(matches)), ""
    return cleaned, ""


def _session_events(config_dir: Path, session: str, *, limit: int) -> list[dict[str, Any]]:
    """The session's own sandbox log when it has one, else its lines of the process-wide log."""
    if limit == 0:
        return []

    from chrys.foundation.config.settings import resolve_sessions_dir
    from chrys.foundation.util.session_ids import session_short_id

    path = config_dir / "sandbox" / "audit.jsonl"
    try:
        own = (
            resolve_sessions_dir(config_dir, create=False) / session_short_id(session) / core_guard.SANDBOX_EVENTS_FILE
        )
    except OSError:
        own = None
    if own is not None and own.is_file():
        path = own
    events: deque[dict[str, Any]] = deque(maxlen=min(limit, sys.maxsize))
    try:
        with path.open(encoding="utf-8") as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict) and record.get("scope") == session:
                    events.append(record)
    except OSError:
        return []
    return list(events)


def _warn_unreadable(paths: set[Path]) -> None:
    for path in sorted(paths):
        print(f"Skipping unreadable sandbox grant file: {path}", file=sys.stderr)


def _grants(args: argparse.Namespace) -> int:
    unreadable: set[Path] = set()
    store = GrantStore(_config_dir() / "sandbox", on_unreadable=unreadable.add)
    if args.revoke:
        try:
            grant = store.revoke_persisted(args.revoke)
        except (OSError, ValueError) as exc:
            print(f"Cannot revoke sandbox grant: {exc}", file=sys.stderr)
            return 1
        _warn_unreadable(unreadable)
        if grant is None:
            print(f"No durable grant with id {args.revoke}", file=sys.stderr)
            return 1
        print(f"Revoked {grant.kind} grant {grant.id}: {grant.path}")
        return 0
    grants = store.list_persisted()
    _warn_unreadable(unreadable)
    if args.json:
        print(json.dumps([g.__dict__ for g in grants], indent=2, ensure_ascii=False))
        return 0
    if not grants and not unreadable:
        print("No durable sandbox grants.")
    for grant in grants:
        where = grant.workdir_root if grant.kind == "workdir" else grant.scope_key
        print(f"{grant.id}  {grant.kind:8} {grant.access:5} {grant.path}  ({where})")
    return 0


_PROBE = r"""
import json, os, subprocess, sys
from pathlib import Path
ws, secret, floor_dir, config_dir = sys.argv[1:]
from icode_sandbox import bootstrap, client, policy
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


def _probe(args: argparse.Namespace) -> int:
    ok, mechanism = confine.available()
    if not ok:
        print(f"Sandbox not supported here: {mechanism}")
        return 2
    home = policy.home()
    base = tempfile.mkdtemp(prefix=".icode-sandbox-probe-", dir=home)
    try:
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
        proc = subprocess.run(
            [sys.executable, "-c", _PROBE, ws, secret, floor_dir, config_dir],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            env=env,
            cwd=ws,
            timeout=120,
            check=False,
        )
    finally:
        shutil.rmtree(base, ignore_errors=True)
    lines = [line for line in proc.stdout.splitlines() if line.startswith("{")]
    if proc.returncode != 0 or not lines:
        print(f"Probe failed to run (exit {proc.returncode}):\n{proc.stderr.strip()}")
        return 1
    results = json.loads(lines[-1])
    if args.json:
        print(json.dumps(results, indent=2))
    else:
        print(f"Sandbox state: {results['status']} ({results['mechanism']})")
        for item in results["checks"]:
            mark = "PASS" if item["pass"] else "FAIL"
            print(f"  [{mark}] {item['name']:42} expected {item['expected']:5} got {item['got']}")
    return 0 if all(item["pass"] for item in results["checks"]) else 1


def _event_limit(value: str) -> int:
    limit = int(value)
    if limit < 0:
        raise argparse.ArgumentTypeError("event limit must be non-negative")
    return limit


def main(argv: list[str] | None = None) -> int:
    from chrys.orchestration.startup import bootstrap_runtime

    bootstrap_runtime(configure_stdio=True, setup_telemetry=False)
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
    if args.action in (None, "status"):
        if args.action is None:
            args = parser.parse_args(["status"])
        return _status(args)
    if args.action == "grants":
        return _grants(args)
    return _probe(args)
