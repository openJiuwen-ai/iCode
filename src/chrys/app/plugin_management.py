# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared plugin arguments, inventory, lifecycle plans and session confirmation."""

from __future__ import annotations

import argparse
import asyncio
import secrets
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Never

from chrys.app.parsing import (
    WORKDIR_OPTIONS,
    SanitizingArgumentParser,
    WorkspaceHelpFormatter,
    add_help_option,
    default_to_list,
)
from chrys.foundation.branding import APP_COMMAND, APP_DISPLAY_NAME
from chrys.foundation.models.plugins import PluginDiagnostic, ScopeKind, load_plugin_json
from chrys.service.plugins.bindings import BindingEdit, model_reference, native_consumers, native_models
from chrys.service.plugins.errors import PluginError
from chrys.service.plugins.manifest import parse_package_manifest
from chrys.service.plugins.plan import (
    PlanDocument,
    apply_plan,
    plan_configure,
    plan_disable,
    plan_enable,
    plan_install,
    plan_rollback,
    plan_uninstall,
    plan_update,
    write_plan_file,
)
from chrys.service.plugins.resolver import EffectivePluginStatus, resolve_scope_view, select_mount_source
from chrys.service.plugins.sources import FetchedSource, fetch_source
from chrys.service.plugins.state import ActivationRecord, InstallationRecord, load_state
from chrys.service.plugins.store import PluginStore


def _add_target_args(parser: argparse.ArgumentParser, *, allow_scope_id: bool = False) -> None:
    parser.formatter_class = WorkspaceHelpFormatter
    parser.add_argument(
        "--scope",
        choices=("user", "workdir"),
        default=None,
        help="Target scope: 'user' (global) or 'workdir' (current primary working directory)",
    )
    if allow_scope_id:
        parser.add_argument(
            "--scope-id",
            dest="scope_id",
            default=None,
            help="Registered scope key for offline management (mutually exclusive with --scope/-C/--workspace)",
        )
    parser.add_argument(
        *WORKDIR_OPTIONS,
        dest="workdir",
        metavar="DIR",
        default=None,
        help="Target working directory for workdir scope",
    )
    parser.add_argument(
        "--workspace",
        dest="workspace",
        metavar="WORKSPACE",
        default=None,
        help="Select primary working directory from a named workspace",
    )


def _add_write_args(parser: argparse.ArgumentParser, *, allow_scope_id: bool = False) -> None:
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--out", "-o", help="Save a plan without applying it")
    output.add_argument("--confirm", help="Confirm the previewed digest non-interactively")
    _add_target_args(parser, allow_scope_id=allow_scope_id)
    _add_json_arg(parser)


def _add_json_arg(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--json", action="store_true", help="Emit JSON output")


def _add_source_args(parser: argparse.ArgumentParser, *, directory_only: bool = False) -> None:
    parser.add_argument(
        "source", help="Plugin directory" if directory_only else "Directory, ZIP, HTTPS ZIP URL, or Git repository"
    )
    parser.add_argument("--subdir", help="Subdirectory containing icode.plugin.yaml")
    if not directory_only:
        parser.add_argument("--ref", help="Git branch, tag or commit")


def build_parser(parser_class: type[SanitizingArgumentParser] = SanitizingArgumentParser) -> argparse.ArgumentParser:
    """Build the ``icode plugin`` CLI parser."""
    parser = parser_class(
        prog=f"{APP_COMMAND} plugin",
        description=f"Manage {APP_DISPLAY_NAME} plugins and bundles. With no subcommand, list plugins.",
        formatter_class=WorkspaceHelpFormatter,
        add_help=False,
    )
    add_help_option(parser)
    sub = parser.add_subparsers(dest="command", metavar="command", required=True, parser_class=parser_class)

    # list
    p_list = sub.add_parser("list", help="List installed and active plugins for the effective scope", add_help=False)
    add_help_option(p_list)
    _add_target_args(p_list, allow_scope_id=True)
    _add_json_arg(p_list)

    # show
    p_show = sub.add_parser("show", help="Show detailed plugin status, grants, and settings", add_help=False)
    add_help_option(p_show)
    p_show.add_argument("plugin_id", nargs="?", default=None, help="Plugin ID ('publisher/name')")
    p_show.add_argument("--receipt", default=None, help="Look up a commit receipt by plan digest")
    _add_target_args(p_show, allow_scope_id=True)
    _add_json_arg(p_show)

    # scopes
    p_scopes = sub.add_parser("scopes", help="List registered plugin scopes and directory health", add_help=False)
    add_help_option(p_scopes)
    _add_json_arg(p_scopes)

    for name, help_text in (
        ("validate", "Statically validate a plugin directory, archive, or repository"),
        ("inspect", "Inspect a plugin source without executing code"),
        ("pack", "Build a deterministic .icode-plugin.zip bundle"),
    ):
        child = sub.add_parser(name, help=help_text, add_help=False)
        add_help_option(child)
        _add_source_args(child, directory_only=name == "pack")
        if name == "pack":
            child.add_argument("--out", "-o", help="Output ZIP file outside the source tree")
        _add_json_arg(child)

    p_export = sub.add_parser("export", help="Share a pinned plugin selection or offline archive", add_help=False)
    add_help_option(p_export)
    p_export.add_argument("plugin_id")
    p_export.add_argument("--setting", action="append", default=[], help="Include an ordinary setting by name")
    p_export.add_argument("--offline", action="store_true", help="Include the plugin and all pinned dependencies")
    p_export.add_argument("--out", "-o", required=True, help="Destination YAML file or offline ZIP")
    _add_target_args(p_export)
    _add_json_arg(p_export)

    p_import = sub.add_parser("import", help="Preview a project suggestion or shared plugin", add_help=False)
    add_help_option(p_import)
    p_import.add_argument("plugin_id")
    p_import.add_argument("--from", dest="document", help="YAML file or offline ZIP (default: .chrys/plugins.yaml)")
    p_import.add_argument("--source", help="Authorize the exact remote URL in an exported file")
    p_import.add_argument("--bind-input", action="append", default=[], help="Supply a local key=<JSON reference>")
    p_import.add_argument("--inactive", action="store_true", help="Register without enabling")
    _add_write_args(p_import)

    p_verify = sub.add_parser("verify", help="Check an offline origin against an independent fetch", add_help=False)
    add_help_option(p_verify)
    p_verify.add_argument("plugin_id")
    p_verify.add_argument("source", help="Original remote URL")
    p_verify.add_argument("--subdir", help="Original remote subdirectory")
    _add_target_args(p_verify)
    _add_json_arg(p_verify)

    # plan
    p_plan = sub.add_parser("plan", help="Create a verifiable install plan without applying it", add_help=False)
    add_help_option(p_plan)
    p_plan.add_argument("--out", "-o", default=None, help="Write plan JSON to file")
    _add_target_args(p_plan)
    _add_json_arg(p_plan)

    # apply
    p_apply = sub.add_parser("apply", help="Apply a saved plan JSON file", add_help=False)
    add_help_option(p_apply)
    p_apply.add_argument("plan_file", help="Path to plan JSON file")
    p_apply.add_argument("--confirm", default=None, help="Expected plan digest to confirm non-interactively")
    _add_json_arg(p_apply)

    p_inst = sub.add_parser("install", help="Fetch, plan, confirm, and install a plugin", add_help=False)
    add_help_option(p_inst)
    _add_write_args(p_inst)
    for source_parser in (p_plan, p_inst):
        _add_source_args(source_parser)
        selection = source_parser.add_mutually_exclusive_group()
        selection.add_argument("--inactive", action="store_true", help="Install without activating components")
        selection.add_argument("--select", action="append", help="Component ID to activate (repeatable)")

    for command, help_text in (
        ("enable", "Enable an installed plugin in the target scope"),
        ("disable", "Disable a plugin or mask it in a workdir"),
        ("update", "Update from the recorded origin"),
        ("uninstall", "Remove a plugin from the target scope"),
        ("rollback", "Restore the previous installed revision"),
    ):
        child = sub.add_parser(command, help=help_text, add_help=False)
        add_help_option(child)
        child.add_argument("plugin_id", help="Plugin ID ('publisher/name')")
        if command == "enable":
            child.add_argument("--select", action="append", help="Component ID to activate (repeatable)")
        if command == "update":
            child.add_argument("--ref", help="Git ref to track on this and subsequent updates")
        _add_write_args(child, allow_scope_id=command in ("disable", "uninstall"))

    # configure
    p_cfg = sub.add_parser("configure", help="Configure declared plugin settings in a scope", add_help=False)
    add_help_option(p_cfg)
    p_cfg.add_argument("plugin_id", help="Plugin ID ('publisher/name')")
    p_cfg.add_argument("--set", dest="set_items", action="append", default=[], help="Set key=<JSON> (repeatable)")
    p_cfg.add_argument("--unset", dest="unset_keys", action="append", default=[], help="Unset key (repeatable)")
    p_cfg.add_argument("--reset-settings", action="store_true", help="Clear all setting overrides in this scope")
    p_cfg.add_argument("--consumer", default="", help="Main agent name or consumer path from show --json")
    for flag, description in (
        ("bind-input", "Bind key=<JSON reference>"),
        ("unset-input", "Restore an inherited input by key"),
        ("clear-input", "Mask an inherited or default input by key"),
        ("attach", "Attach mcp=mcp/<id> or extensions=extension/<id> to the selected agent"),
        ("detach", "Remove a local attachment by ID"),
        ("hide-binding", "Hide an inherited attachment by ID"),
        ("unhide-binding", "Restore an inherited attachment by ID"),
    ):
        p_cfg.add_argument(f"--{flag}", action="append", default=[], help=f"{description} (repeatable)")
    _add_write_args(p_cfg)

    test = sub.add_parser("test", help="Preview or confirm an MCP or Workflow probe", add_help=False)
    add_help_option(test)
    test.add_argument("plugin_id")
    test.add_argument("component_id", help="mcp/<id> or workflow/<id>")
    test.add_argument("--confirm", help="Confirm this test digest and run once")
    test.add_argument(*WORKDIR_OPTIONS, dest="workdir", help="Execution directory")
    test.add_argument("--workspace", help="Workspace providing the execution directory")
    _add_json_arg(test)

    # recover
    p_rec = sub.add_parser(
        "recover", help="Explicitly recover corrupted plugin state with a fresh generation", add_help=False
    )
    add_help_option(p_rec)
    p_rec.add_argument(
        "--confirm-recover", action="store_true", help="Confirm creating a new state generation (clears grants)"
    )
    _add_json_arg(p_rec)

    return parser


def _parse_set_items(raw_items: list[str], option: str = "--set") -> dict[str, Any]:
    parsed: dict[str, Any] = {}
    for item in raw_items:
        if "=" not in item:
            raise PluginError(f"Expected {option} key=<JSON>.", code="invalid_set_argument")
        key, raw_val = item.split("=", 1)
        key = key.strip()
        if not key:
            raise PluginError(f"Empty key for {option}.", code="invalid_set_argument")
        if key in parsed:
            raise PluginError(f"Duplicate {option} for {key!r}.", code="conflicting_settings")
        try:
            parsed[key] = load_plugin_json(raw_val)
        except (ValueError, RecursionError) as exc:
            raise PluginError(
                f"Value for {option} {key}=... must be valid JSON.",
                code="invalid_set_value",
            ) from exc
    return parsed


@dataclass
class Listing:
    data: dict[str, Any]
    entries: list[
        tuple[dict[str, Any], EffectivePluginStatus | None, InstallationRecord | None, ActivationRecord | None]
    ]
    diagnostics: tuple[PluginDiagnostic, ...]


def list_plugins(config_dir: Path, args: argparse.Namespace, cwd: Path | None, *, candidates: bool = True) -> Listing:
    """Show effective choices and records the next write would actually modify."""
    detail = args.command == "show"
    if detail and not args.plugin_id:
        raise PluginError("Provide a plugin_id or --receipt <digest>.", code="invalid_arguments")
    state = load_state(config_dir)
    scope = state.resolve_scope("workdir" if cwd is not None else args.scope, cwd, scope_id=args.scope_id)
    key = scope.scope_key
    offline = args.scope_id is not None
    view = (
        None if offline else resolve_scope_view(config_dir, state, key, only_plugin=args.plugin_id if detail else None)
    )
    effective = {p.plugin_id: p for p in view.plugins} if view else {}
    diagnostics = view.diagnostics if view else ()
    installs = state.installations.get(key, {})
    activations = state.activations.get(key, {})
    ids = effective.keys() | installs.keys() | activations.keys()
    if detail:
        if args.plugin_id not in ids:
            raise PluginError(f"Plugin {args.plugin_id!r} not found.", code="plugin_not_found")
        ids = {args.plugin_id}

    rows = []
    entries = []
    for pid in sorted(ids):
        current = effective.get(pid)
        inst = current.installation if current else None
        local = installs.get(pid)
        act = activations.get(pid)
        if offline:
            status = "offline"
        elif current:
            status = current.status
        else:
            status = "masked" if act and act.masked else "blocked"
        row: dict[str, Any] = {
            "plugin_id": pid,
            "status": status,
            "auth_scope": current.auth_scope if current else None,
            "version": inst.display_version if inst else None,
            "revision": inst.revision if inst else None,
            "active_roots": list(current.active_roots) if current else [],
            "installed_version": local.display_version if local else None,
            "settings_pending_enable": bool(not offline and act and act.settings_overrides and not act.enabled),
        }
        if detail:
            row.update(
                bindings=current.bindings if current else {},
                binding_grants=[g.to_dict() for g in current.binding_grants] if current else [],
                target_scope=key,
                effective_scope=None if offline else key,
                active_grants=[grant.to_dict() for grant in current.active_grants] if current else [],
                installation=inst.to_dict() if inst else None,
                activation=current.activation.to_dict() if current and current.activation else None,
                effective_settings=current.effective_settings if current else {},
                diagnostics=[d.to_dict() for d in current.diagnostics] if current else [],
                target_installation=local.to_dict() if local else None,
                target_activation=act.to_dict() if act else None,
            )
        rows.append(row)
        entries.append((row, current, local, act))
        if candidates and detail and not offline and (target := local or inst):
            # A dormant directory install can differ from the running user package.
            manifest = current.manifest if current and current.installation == target else None
            if manifest is None:
                try:
                    _, files = PluginStore(config_dir).read_verified_tree(target.tree_sha256)
                    manifest = parse_package_manifest(files)
                except PluginError, OSError, ValueError:
                    manifest = None
            if manifest:
                row["manifest"] = manifest.to_summary_dict()
            if manifest and any(c.kind in ("mcp", "extension") for c in manifest.components.values()):
                consumers = native_consumers()
                parent = None if local else state.activations.get(target.scope_key, {}).get(pid)
                selection = select_mount_source(act, parent)
                for cid in selection.selected_roots if selection else ():
                    if cid.startswith("agent/") and cid in manifest.components:
                        name = f"chat:{pid}:{cid}"
                        consumers[name] = {"root": name, "hops": [], "slots": ["mcp", "extensions"]}
                row["consumers"] = consumers
            if manifest and any(i.input_type == "host_ref" and i.kind == "model" for i in manifest.inputs.values()):
                row["model_refs"] = [model_reference(m) for m in native_models().values()]
    project = {}
    if not detail and not offline and cwd:
        from chrys.service.plugins.sharing import PROJECT_FILE

        folder = cwd / ".chrys"
        if not folder.is_symlink() and not folder.is_junction() and (cwd / PROJECT_FILE).is_file(follow_symlinks=False):
            project["project_suggestions"] = PROJECT_FILE
    return Listing(
        rows[0]
        if detail
        else {
            "target_scope": key,
            "execution_scope": None if offline else key,
            "state_generation": state.generation if state.persisted else "",
            "state_revision": state.revision,
            "plugins": rows,
            **project,
            "diagnostics": [d.to_dict() for d in diagnostics],
        },
        entries,
        diagnostics,
    )


def preview_change(
    config_dir: Path, args: argparse.Namespace, scope: ScopeKind | None, primary_cwd: Path | None
) -> tuple[PlanDocument, FetchedSource | None]:
    cmd = args.command
    scope_id = getattr(args, "scope_id", None)
    fetched = None
    if cmd in ("disable", "uninstall"):
        planner = plan_disable if cmd == "disable" else plan_uninstall
        plan = planner(config_dir, args.plugin_id, scope=scope, primary_cwd=primary_cwd, scope_id=scope_id)
    elif scope is None:
        raise PluginError("Select --scope user or workdir.", code="missing_scope")
    elif cmd == "import":
        from chrys.service.plugins.sharing import plan_import

        plan, fetched = plan_import(
            config_dir,
            args.plugin_id,
            scope=scope,
            primary_cwd=primary_cwd,
            document=Path(args.document).expanduser() if args.document is not None else None,
            inputs=_parse_set_items(args.bind_input, "--bind-input"),
            inactive=args.inactive,
            url=args.source,
        )
    elif cmd in ("plan", "install"):
        plan, fetched = plan_install(
            config_dir,
            args.source,
            scope=scope,
            primary_cwd=primary_cwd,
            ref=args.ref,
            subdir=args.subdir,
            inactive=args.inactive,
            selected_roots=tuple(args.select) if args.select else None,
        )
    elif cmd == "enable":
        plan = plan_enable(
            config_dir,
            args.plugin_id,
            scope=scope,
            primary_cwd=primary_cwd,
            selected_roots=tuple(args.select) if args.select else None,
        )
    elif cmd == "update":
        plan, fetched = plan_update(config_dir, args.plugin_id, scope=scope, primary_cwd=primary_cwd, ref=args.ref)
    elif cmd == "rollback":
        plan = plan_rollback(config_dir, args.plugin_id, scope=scope, primary_cwd=primary_cwd)
    elif cmd == "configure":
        plan = plan_configure(
            config_dir,
            args.plugin_id,
            scope=scope,
            primary_cwd=primary_cwd,
            set_values=_parse_set_items(args.set_items),
            unset_keys=tuple(args.unset_keys),
            reset_settings=args.reset_settings,
            bindings=BindingEdit(
                inputs=_parse_set_items(args.bind_input, "--bind-input"),
                unset=tuple(args.unset_input),
                clear=tuple(args.clear_input),
                consumer=args.consumer,
                attach=tuple(args.attach),
                detach=tuple(args.detach),
                hide=tuple(args.hide_binding),
                unhide=tuple(args.unhide_binding),
            ),
        )
    else:
        raise PluginError(f"Unknown plugin subcommand: {cmd!r}.", code="unknown_command")

    return plan, fetched


def describe_source(fetched: FetchedSource) -> dict[str, Any]:
    return {
        "origin": fetched.origin.to_dict(),
        "revision": fetched.revision,
        "tree_sha256": fetched.tree.tree_sha256,
        "transport_sha256": fetched.transport_sha256,
        "manifest": fetched.manifest.to_summary_dict(),
        "diagnostics": [d.to_dict() for d in fetched.diagnostics],
    }


class _SessionParser(SanitizingArgumentParser):
    """Embedded clients own their output stream and process lifetime."""

    def error(self, message: str) -> Never:
        raise PluginError(message, code="invalid_arguments")

    def print_help(self, file: object = None) -> Never:
        raise PluginError(self.format_help(), code="help")


@dataclass(frozen=True)
class Preview:
    """The host keeps the exact operation. Clients can only confirm its digest."""

    cwd: Path
    operation: PlanDocument | tuple[str, str]
    payload: dict[str, Any]
    handle: str = field(default_factory=lambda: secrets.token_urlsafe(24))
    expires: float = field(default_factory=lambda: time.monotonic() + 300)

    @property
    def purpose(self) -> str:
        return "apply" if isinstance(self.operation, PlanDocument) else "test"

    @property
    def digest(self) -> str:
        return self.operation.plan_digest if isinstance(self.operation, PlanDocument) else self.payload["digest"]

    async def confirm(self, config_dir: Path) -> dict[str, Any]:
        if time.monotonic() >= self.expires:
            raise PluginError("Preview expired. Preview again.", code="expired_preview")
        if isinstance(self.operation, PlanDocument):
            receipt = await asyncio.to_thread(apply_plan, config_dir, self.operation, confirm_digest=self.digest)
            return {"receipt": receipt.to_dict()}
        from chrys.orchestration.plugin_test import run_test

        return await run_test(config_dir, self.cwd, *self.operation, self.digest)


def preview_command(config_dir: Path, cwd: Path, argv: list[str]) -> Preview | dict[str, Any]:
    """Preview a command in a host-selected session. Never take paths to a plan or trust argv confirmation."""
    args = build_parser(_SessionParser).parse_args(default_to_list(argv))
    if any(vars(args).get(k) is not None for k in ("workdir", "workspace", "scope_id", "confirm", "out")):
        raise PluginError(
            "The session selects the execution directory and handles confirmation.", code="invalid_arguments"
        )
    cmd = args.command
    target = None if vars(args).get("scope") == "user" else cwd
    if cmd in ("list", "show"):
        if cmd == "show" and args.receipt is not None:
            if args.plugin_id is not None or args.scope is not None:
                raise PluginError("Use --receipt by itself.", code="invalid_arguments")
            receipt = load_state(config_dir).find_receipt(args.receipt)
            if receipt is None:
                raise PluginError("Receipt not found.", code="receipt_not_found")
            return receipt.to_dict()
        return list_plugins(config_dir, args, target).data
    if cmd == "test":
        from chrys.orchestration.plugin_test import preview_test

        test = (args.plugin_id, args.component_id)
        return Preview(cwd, test, preview_test(config_dir, cwd, *test))
    if cmd in ("install", "plan", "inspect"):
        source = args.source
        if "://" not in source and not (source.startswith("git@") and ":" in source):
            args.source = str(cwd / Path(source).expanduser())
        if cmd == "inspect":
            return describe_source(
                fetch_source(args.source, ref=args.ref, subdir=args.subdir, allow_unsupported_api=True)
            )
    if cmd == "import" and args.document:
        args.document = str(cwd / Path(args.document).expanduser())
    if cmd not in ("install", "import", "plan", "enable", "disable", "configure", "uninstall", "update", "rollback"):
        raise PluginError("Use the CLI for this command.", code="unsupported_command")
    plan, fetched = preview_change(config_dir, args, args.scope, target)
    if cmd == "plan":
        return plan.to_dict()
    if fetched is not None:
        write_plan_file(config_dir, plan, None, fetched_source=fetched)
    return Preview(cwd, plan, plan.to_dict())
