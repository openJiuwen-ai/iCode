# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User-owned remembered approval management."""

from __future__ import annotations

import argparse
import json
import re
import shlex
import stat
import sys
from pathlib import Path

from chrys.app.cli.display import escaped, one_line
from chrys.app.cli.headless import configure_logging, write_error, write_warning
from chrys.app.cli.launch_cwd import resolve_workspace_selector
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.config.warnings import trust_conflict_warning
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_scalar
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import Blocker, BlockerKind, secure_open_owner_verified_binary
from chrys.foundation.util.session_ids import (
    SESSION_SHORT_ID_LEN,
    normalized_session_id,
    same_session_id,
    session_id_key,
    session_short_id,
)
from chrys.orchestration.startup import bootstrap_runtime
from chrys.service.approval.grant_store import (
    GRANTS_FILE,
    ApprovalGrantStore,
    grant_matches_scope,
    session_grants_path,
)
from chrys.service.approval.reuse import ApprovalGrant, CommandKey, workdir_path
from chrys.service.state._session_files import (
    SESSION_BACKUP_FILE_NAME,
    SESSION_FILE_NAME,
    SESSION_RECOVERY_FILE_NAME,
    validated_checkpoint,
)
from chrys.service.workspaces.registry import WorkspaceRegistryError, is_workspace_id

_SESSION_META_FILES = (SESSION_FILE_NAME, SESSION_BACKUP_FILE_NAME, SESSION_RECOVERY_FILE_NAME)

_SESSION_ARGUMENT_SAFE = re.compile(r"[A-Za-z0-9._-]+\Z")
"""Characters a ``--session`` argument can carry without shell quoting.

``shlex.quote`` follows POSIX rules, so its output is not portable to ``cmd.exe``:
a quoted name with a space splits into two arguments there. A hint is only
offered when the name needs no quoting on any shell.
"""


def _candidate_session_dirs(sessions_dir: Path, selector: str) -> list[Path]:
    short_raw = session_short_id(selector)
    if short_raw in {"", ".", ".."}:
        raise ValueError("A session ID is required")
    if not sessions_dir.is_dir():
        return []
    normalized = normalized_session_id(selector)
    short_lower = short_raw.lower()
    raw_candidates: list[Path] = []
    try:
        entries = sorted((entry for entry in sessions_dir.iterdir() if entry.is_dir()), key=lambda entry: entry.name)
    except OSError:
        entries = []
    if normalized is not None:
        raw_candidates.extend(entry for entry in entries if entry.name.lower() == short_lower)
        probe_names = (short_lower, short_raw) if short_raw != short_lower else (short_lower,)
    else:
        raw_candidates.extend(entry for entry in entries if entry.name == short_raw)
        probe_names = (short_raw,)
    raw_candidates.extend(sessions_dir / name for name in probe_names if name)
    discovered: list[Path] = []
    seen_inodes: set[tuple[int, int]] = set()
    seen_resolved: set[Path] = set()
    for candidate in raw_candidates:
        try:
            info = candidate.stat()
        except OSError:
            continue
        if not stat.S_ISDIR(info.st_mode):
            continue
        if info.st_ino:
            location = (info.st_dev, info.st_ino)
            if location in seen_inodes:
                continue
            seen_inodes.add(location)
        else:
            resolved = candidate.resolve()
            if resolved in seen_resolved:
                continue
            seen_resolved.add(resolved)
        discovered.append(candidate)
    return discovered


def _valid_grants(store: ApprovalGrantStore) -> list[ApprovalGrant]:
    grants: list[ApprovalGrant] = []
    for record in store.load():
        try:
            grants.append(ApprovalGrant.model_validate(record))
        except ValueError, TypeError, RecursionError:
            continue
    return grants


def _is_full_session_selector(selector: str, normalized: str | None) -> bool:
    if normalized is not None:
        return len(normalized) > SESSION_SHORT_ID_LEN
    return len(selector) > SESSION_SHORT_ID_LEN or selector != session_short_id(selector)


def _matches_short_selector(selector: str, normalized: str | None, identity: str) -> bool:
    if normalized is not None:
        return session_short_id(identity).lower() == normalized
    return session_short_id(identity) == session_short_id(selector)


def _folder_session_identities(folder: Path) -> set[str]:
    identities: set[str] = set()
    for filename in _SESSION_META_FILES:
        path = folder / filename
        if not path.is_file():
            continue
        try:
            with secure_open_owner_verified_binary(path) as handle:
                payload = json.loads(handle.read().decode("utf-8"))
        except OSError, ValueError, RecursionError:
            continue
        envelope = validated_checkpoint(payload)
        if envelope is None:
            continue
        sid = envelope["meta"].get("session_id")
        if isinstance(sid, str) and sid.strip():
            identities.add(sid.strip())
    grants_path = folder / GRANTS_FILE
    if grants_path.is_file():
        for grant in _valid_grants(ApprovalGrantStore(grants_path)):
            if grant.scope == "SESSION":
                scope_id = grant.scope_id.strip()
                if scope_id:
                    identities.add(scope_id)
    return identities


def _diagnostic(message: str, *, as_json: bool) -> str:
    """Escaped on the text line; raw in JSON, where ``json.dumps`` already spells both.

    A path spelled for display cannot be read back: ``\\x0a`` is four characters, so
    two different stores would arrive as the same string and neither would name a
    real path. ``json.dumps`` escapes the backslash and the control character
    losslessly, so the structured branch passes the path through untouched.
    """
    return message if as_json else escaped(message)


def _repair_hint(blocker: Blocker) -> str:
    """The repair advice for *blocker*, chosen from the kind the preflight observed.

    Re-probing the entry here would answer a different question than the check did:
    ``is_dir`` is False for a directory this process may not search, and true for a
    junction that no permission change can clear.  So a container is never suggested
    for removal, a link or reparse point must be replaced rather than repaired, and an
    entry the check could not classify gets advice that mentions neither.

    A reparse point that holds data gets advice that never mentions removal either:
    a cloud placeholder, a deduplicated file and a WOF-compressed file all carry the
    reparse attribute, and deleting one throws away the data it stands for.
    """
    if blocker.kind is BlockerKind.CONTAINER:
        # The path stays last so the end of the line delimits it: a directory whose own
        # name reads like prose would otherwise hide where the name starts and ends.
        return (
            "Restore access to this directory by hand (the path is escaped for display; "
            f"it cannot be replaced automatically): {blocker.entry}"
        )
    if blocker.kind is BlockerKind.UNKNOWN:
        return (
            "Check or restore access to this by hand (the path is escaped for display; "
            f"it cannot be replaced automatically): {blocker.entry}"
        )
    if blocker.kind is BlockerKind.REPARSE_DATA:
        return (
            "A reparse point holds data here, a cloud placeholder for example; permissions cannot "
            "clear it and removing it can lose what it stands for. Inspect this by hand "
            f"(the path is escaped for display): {blocker.entry}"
        )
    return (
        "Fix or remove this by hand (the path is escaped for display; "
        f"it cannot be replaced automatically): {blocker.entry}"
    )


def _stores(config_dir: Path, session: str | None, *, shared_only: bool) -> list[ApprovalGrantStore]:
    if session is not None:
        selector = session.strip()
        if not selector:
            raise ValueError("Session ID must not be empty")
        projected = session_grants_path(config_dir, selector).parent
        sessions_dir = resolve_sessions_dir(config_dir, create=False)
        named = sessions_dir / selector
        if named.is_dir():
            # A selector such as `abcdef012345-backup` names a real directory while its
            # short projection points at `abcdef012345`: a missing identity on the
            # projected store would make it the sole candidate and let `clear` rewrite
            # another session's grants, so a real directory that is not the projection
            # is a conflict regardless of what identities either side holds.
            try:
                same = projected.is_dir() and named.samefile(projected)
            except OSError:
                same = False
            if not same:
                raise ValueError(f"Ambiguous session ID {selector!r}; pass the full session UUID")
        candidates = _candidate_session_dirs(sessions_dir, selector)
        if not candidates:
            raise ValueError("Session directory does not exist")
        normalized = normalized_session_id(selector)
        folder_ids = [(folder, _folder_session_identities(folder)) for folder in candidates]
        is_full_id = _is_full_session_selector(selector, normalized)
        if is_full_id:
            for _, identities in folder_ids:
                if len({session_id_key(ident) for ident in identities}) > 1 and any(
                    same_session_id(ident, selector) for ident in identities
                ):
                    raise ValueError("Session directory has conflicting session identities")
            explicit = [
                folder
                for folder, identities in folder_ids
                if any(same_session_id(ident, selector) for ident in identities)
            ]
            if len(explicit) == 1:
                return [ApprovalGrantStore(explicit[0] / GRANTS_FILE)]
            if len(explicit) > 1:
                raise ValueError(f"Multiple session directories match {selector!r}")
            if len(candidates) == 1 and not folder_ids[0][1]:
                return [ApprovalGrantStore(candidates[0] / GRANTS_FILE)]
            raise ValueError("Session directory does not match requested session ID")
        distinct_ids = {session_id_key(ident) for _, identities in folder_ids for ident in identities}
        if len(candidates) > 1 or len(distinct_ids) > 1:
            raise ValueError(f"Ambiguous session ID {selector!r}; pass the full session UUID")
        identities = folder_ids[0][1]
        if identities and not all(_matches_short_selector(selector, normalized, ident) for ident in identities):
            raise ValueError("Session directory does not match requested session ID")
        return [ApprovalGrantStore(candidates[0] / GRANTS_FILE)]
    if shared_only:
        return [ApprovalGrantStore(config_dir / GRANTS_FILE)]
    sessions = resolve_sessions_dir(config_dir, create=False)
    paths = [config_dir / GRANTS_FILE, *sorted(sessions.glob(f"*/{GRANTS_FILE}"))]
    return [ApprovalGrantStore(path) for path in paths]


def _session_hint_refusal(config_dir: Path, name: str, path: Path) -> str | None:
    """Why ``--session`` cannot be offered for this directory name, or None when it can.

    A hint is only safe when the CLI maps this name back to *path* and the name can
    be typed verbatim: an accepted-but-wrong hint is worse than a longer repair line.
    """
    if one_line(name) != name:
        # The hint is printed on one line, so a control character would reach the
        # shell as a different name and could select another session's store.
        return "the directory name cannot be written on one line"
    if session_short_id(name) != name:
        return "the directory name is not a session ID"
    if _SESSION_ARGUMENT_SAFE.fullmatch(name) is None:
        return "the directory name would need shell quoting"
    try:
        maps_back = session_grants_path(config_dir, name) == path
    except ValueError:
        return "the directory name is not a session ID"
    if not maps_back:
        return "the directory name does not resolve to this store"
    try:
        # `clear` resolves a selector through the same store selection: on a
        # case-sensitive filesystem a sibling folder differing only in case still
        # collides on the normalized short ID, so path projection alone would offer
        # a command that `clear --session` then rejects as ambiguous.
        selected = _stores(config_dir, name, shared_only=False)
    except ValueError:
        return "the session ID does not uniquely select this store"
    if len(selected) != 1 or selected[0].path != path:
        return "the session ID does not uniquely select this store"
    return None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog=f"{APP_COMMAND} approval",
        description="Manage remembered approvals. Use 'approval baseline --help' for personalized rules.",
    )
    parser.add_argument(
        "action", nargs="?", choices=["list", "revoke", "clear"], default="list", help="What to do (default: list)"
    )
    parser.add_argument("id", nargs="?", help="Full grant ID for revoke")
    parser.add_argument("--session", help="Select one saved session (full or short ID)")
    parser.add_argument("--workdir", metavar="DIR", help="Filter grants by working directory")
    parser.add_argument("--project", dest="workdir", help=argparse.SUPPRESS)
    parser.add_argument("--workspace", metavar="WORKSPACE", help="Filter shared grants by workspace name or ID")
    parser.add_argument("--all", action="store_true", help="Explicitly clear all shared, workdir and session grants")
    parser.add_argument("--json", action="store_true", help="List structured records")
    return parser


def main(argv: list[str] | None = None) -> int:
    actual = argv if argv is not None else sys.argv[1:]
    if actual[:1] == ["baseline"]:
        from chrys.app.cli.approval_baselines import main as baseline_main

        return baseline_main(actual[1:])
    parser = build_parser()
    args = parser.parse_args(argv)
    if (args.action == "revoke") != bool(args.id):
        parser.error("revoke requires a grant ID; other commands do not accept one")
    if args.workdir == "":
        parser.error("--workdir requires a non-empty directory")
    if args.session is not None and not args.session.strip():
        parser.error("--session requires a non-empty session ID")
    workspace = args.workspace
    if workspace is not None:
        if not workspace.strip():
            parser.error("--workspace requires a non-empty workspace name or ID")
        if args.workdir is not None or args.session is not None:
            parser.error("--workspace cannot be combined with --workdir or --session")
    filtered = args.session is not None or args.workdir is not None or workspace is not None
    if args.action == "clear" and not (args.all or filtered):
        parser.error("clear requires --all, --session, --workdir or --workspace")
    if args.all and (args.action != "clear" or filtered):
        parser.error("--all is only valid with an unfiltered clear")
    if args.json:
        # Structured output must stay one JSON value per line: library logs would
        # otherwise reach stderr through the last-resort handler and break parsing.
        configure_logging()
    bootstrap = bootstrap_runtime(configure_stdio=True, setup_telemetry=False)
    for warning in bootstrap.warnings:
        write_warning(warning.message, code=warning.code, as_json=args.json)
    if bootstrap.loaded.trust_conflicts:
        warning = trust_conflict_warning(bootstrap.loaded.trust_conflicts)
        write_warning(warning.message, code=warning.code, as_json=args.json)
    config_dir = get_platform().config_dir
    scope_key = None
    if workspace is not None:
        # A full ID always means that workspace, including a deleted one whose grants remain.
        if not is_workspace_id(workspace):
            try:
                selected, _ = resolve_workspace_selector(workspace)
            except WorkspaceRegistryError as error:
                # CLI entry-point output stays English (AGENTS.md).
                write_error(format_message(error.display_message), as_json=args.json, code=error.code)
                return 1
            workspace = selected.id
        scope_key = ("WORKSPACE", workspace)
    elif args.workdir is not None:
        scope_key = ("WORKDIR", workdir_path(args.workdir))
    try:
        stores = _stores(config_dir, args.session, shared_only=workspace is not None)
    except ValueError as error:
        parser.error(str(error))
    if args.action == "clear":
        failed: list[tuple[ApprovalGrantStore, str]] = []
        if args.all:
            # The shared store goes first and alone: if it cannot be repaired there is
            # no point destroying the session grants that still work.
            reason = stores[0].clear_or_reason()
            if reason is not None:
                failed.append((stores[0], reason))
            else:
                failed.extend(
                    (store, reason) for store in stores[1:] if (reason := store.clear_or_reason()) is not None
                )
        else:
            failed.extend(
                (store, reason)
                for store in stores
                if (reason := store.clear_or_reason(scope_key=scope_key)) is not None
            )
        if failed:
            for store, reason in failed:
                write_error(
                    _diagnostic(f"Approval store could not be cleared: {store.path} ({reason})", as_json=args.json),
                    as_json=args.json,
                    code="approval_store_not_cleared",
                )
            return 1
        sys.stdout.write("Cleared selected grants.\n")
        return 0
    rows: list[tuple[ApprovalGrantStore, ApprovalGrant]] = []
    unreadable_sessions: list[ApprovalGrantStore] = []
    shared_store: ApprovalGrantStore | None = None
    for store in stores:
        for record in store.load():
            try:
                grant = ApprovalGrant.model_validate(record)
            except ValueError, TypeError, RecursionError:
                continue
            if scope_key is None or grant_matches_scope(grant.scope, grant.scope_id, grant.workdir, scope_key):
                rows.append((store, grant))
        if store.unreadable:
            if store.path.parent == config_dir:
                shared_store = store
            else:
                unreadable_sessions.append(store)
    unreadable = shared_store is not None or bool(unreadable_sessions)
    if unreadable and args.json:
        # One structured record per store, so a batch runner never has to parse prose.
        for store in ([shared_store] if shared_store is not None else []) + unreadable_sessions:
            write_error(
                _diagnostic(f"Approval store could not be read: {store.path}", as_json=True),
                as_json=True,
                code="approval_store_unreadable",
            )
    elif unreadable:
        # A store that cannot be read must not look like a store that holds nothing,
        # and the suggested repair must match the store that actually failed. Paths and
        # reasons come from the filesystem, so each line spells its odd characters out
        # instead of flattening them: one diagnostic stays one line, and two different
        # names never print the same. Every path below is escaped at most once — a
        # second pass would spell the backslash of the first.
        sys.stderr.write(escaped("Some approval stores could not be read:") + "\n")
        if shared_store is not None:
            sys.stderr.write(escaped(f"  shared store: {shared_store.path}") + "\n")
        for store in unreadable_sessions:
            sys.stderr.write(escaped(f"  session store: {store.path.parent.name}") + "\n")
        for store in unreadable_sessions:
            name = store.path.parent.name
            blocker = store.target_blocker()
            if blocker is not None:
                # Naming the command here would suggest a repair that cannot work, and
                # this line is prose rather than a command, so the path is neither
                # shell-quoted nor left free to look pastable. The preflight already
                # said what the entry is; `_repair_hint` only chooses the wording.
                sys.stderr.write(escaped(f"  reason: {blocker.reason}") + "\n")
                sys.stderr.write(escaped(_repair_hint(blocker)) + "\n")
            else:
                refusal = _session_hint_refusal(config_dir, name, store.path)
                if refusal is None:
                    sys.stderr.write(
                        escaped(
                            f"Run `{APP_COMMAND} approval clear --session {shlex.quote(name)}` "
                            "to reset this session's approvals."
                        )
                        + "\n"
                    )
                else:
                    # The name cannot be typed as a `--session` argument: either it does
                    # not project back to this store, or it cannot survive a shell. Naming
                    # the path is then the only repair that is certain to hit this store.
                    sys.stderr.write(
                        escaped(
                            "Repair this by hand (the path is escaped for display; "
                            f"{refusal}, so `clear --session` would not reach this store): {store.path}"
                        )
                        + "\n"
                    )
        if shared_store is not None:
            blocker = shared_store.target_blocker()
            if blocker is None:
                sys.stderr.write(
                    escaped(
                        f"Run `{APP_COMMAND} approval clear --all` to reset all workspace, workdir "
                        "and session approvals."
                    )
                    + "\n"
                )
            else:
                # Naming `clear --all` here would suggest a repair that cannot work.
                # The shared store's parent is often a directory the user does not own,
                # so the preflight's kind decides whether removing it is advice at all.
                sys.stderr.write(escaped(f"  reason: {blocker.reason}") + "\n")
                sys.stderr.write(escaped(_repair_hint(blocker)) + "\n")
    if args.action == "revoke":
        for store, grant in rows:
            if grant.id == args.id:
                if store.revoke(grant.id):
                    sys.stdout.write(f"Revoked {grant.id}.\n")
                    return 0
                write_error("Grant could not be revoked.", as_json=args.json, code="approval_grant_not_revoked")
                return 1
        if unreadable:
            # A store that could not be read may hold the id, so "not found" would be a guess.
            write_error(
                "No matching grant in the readable stores; some stores could not be read.",
                as_json=args.json,
                code="approval_grant_lookup_incomplete",
            )
        else:
            write_error("No matching grant.", as_json=args.json, code="approval_grant_not_found")
        return 1
    if args.json:
        sys.stdout.write(
            json.dumps(
                [grant.model_dump(mode="json", exclude_none=True) for _, grant in rows], ensure_ascii=True, indent=2
            )
            + "\n"
        )
    else:
        for _, grant in rows:
            if isinstance(grant.key, CommandKey):
                command = grant.key.command
                target = shlex.join(command) if isinstance(command, tuple) else command
            else:
                target = grant.key.path
            scope_label = "workspace" if grant.scope == "WORKSPACE" else "workdir"
            scope_value = grant.workdir if grant.scope == "SESSION" else grant.scope_id
            sys.stdout.write(
                sanitize_legacy_scalar(
                    f"{grant.id}  {grant.scope} {grant.scope_id}  {scope_label}={scope_value}  {'prefix' if grant.prefix else 'exact'} {target}"
                )
                + "\n"
            )
        if not rows and not unreadable:
            sys.stdout.write("No remembered approvals.\n")
    return 1 if unreadable else 0
