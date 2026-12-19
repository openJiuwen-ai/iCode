# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Headless ``icode plugin`` CLI for manifest validation, packaging, inspection, planning, and lifecycle."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from chrys.app.cli import headless
from chrys.app.cli.headless import EXIT_INTERRUPTED
from chrys.app.cli.launch_cwd import resolve_workspace_selector
from chrys.app.parsing import (
    WORKDIR_OPTIONS,
    SanitizingArgumentParser,
    WorkspaceHelpFormatter,
    add_help_option,
    normalize_plugin_argv,
)
from chrys.foundation.branding import APP_COMMAND, APP_DISPLAY_NAME
from chrys.foundation.i18n.formatting import sanitize_legacy_scalar
from chrys.foundation.models.plugins import CanonicalOrigin, PluginDiagnostic, ScopeKind, load_plugin_json
from chrys.foundation.platform import get_platform
from chrys.service.plugins.bindings import BindingEdit, model_reference, native_consumers, native_models
from chrys.service.plugins.errors import AuthorizationError, PluginError
from chrys.service.plugins.manifest import component_support_problem, parse_package_manifest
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
    read_plan_file,
    write_plan_file,
)
from chrys.service.plugins.resolver import resolve_scope_view, select_mount_source
from chrys.service.plugins.sources import FetchedSource, fetch_source
from chrys.service.plugins.state import load_state, recover_corrupted_state
from chrys.service.plugins.store import PluginStore, validate_export_path
from chrys.service.plugins.tree import pack_canonical_tree_to_zip, validate_relative_member_path
from chrys.service.workspaces.registry import WorkspaceRegistryError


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


def build_parser() -> argparse.ArgumentParser:
    """Build the ``icode plugin`` CLI parser."""
    parser = SanitizingArgumentParser(
        prog=f"{APP_COMMAND} plugin",
        description=f"Manage {APP_DISPLAY_NAME} plugins and bundles. With no subcommand, list plugins.",
        formatter_class=WorkspaceHelpFormatter,
        add_help=False,
    )
    add_help_option(parser)
    sub = parser.add_subparsers(dest="command", metavar="command", required=True, parser_class=SanitizingArgumentParser)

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


def _write_json(data: Any) -> None:
    sys.stdout.write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def _validate_scope_exclusivity(args: argparse.Namespace) -> None:
    scope_id = getattr(args, "scope_id", None)
    workdir = getattr(args, "workdir", None)
    workspace = getattr(args, "workspace", None)
    scope = getattr(args, "scope", None)
    if scope_id is not None and not scope_id.strip():
        raise PluginError("Option --scope-id requires a registered workdir.", code="invalid_arguments")
    if workdir is not None and not workdir.strip():
        raise PluginError("Option -C/--workdir requires a directory.", code="invalid_arguments")
    if getattr(args, "receipt", None) is not None and any(
        option is not None for option in (scope, scope_id, workdir, workspace)
    ):
        raise PluginError("A receipt identifies its own scope. Omit the scope options.", code="invalid_arguments")
    if scope == "user" and (workdir is not None or workspace is not None):
        raise PluginError("--scope user cannot target a workdir or workspace.", code="invalid_arguments")
    if workdir is not None and workspace is not None:
        raise PluginError("Options -C/--workdir and --workspace are mutually exclusive.", code="invalid_arguments")
    if scope_id and (scope or workdir is not None or workspace is not None):
        raise PluginError(
            "Option --scope-id is mutually exclusive with --scope, -C/--workdir, and --workspace.",
            code="invalid_arguments",
        )


def _resolve_primary_cwd(args: argparse.Namespace) -> Path:
    workdir = getattr(args, "workdir", None)
    workspace = getattr(args, "workspace", None)
    if workdir:
        return Path(workdir).expanduser()
    if workspace is not None:
        try:
            selected, _ = resolve_workspace_selector(workspace)
        except WorkspaceRegistryError as exc:
            raise PluginError(str(exc), code=exc.code) from exc
        return Path(selected.primary_cwd)
    return Path.cwd()


def _resolve_write_scope(args: argparse.Namespace, primary_cwd: Path | None) -> ScopeKind:
    scope = getattr(args, "scope", None)
    if scope in ("user", "workdir"):
        return scope
    if sys.stdin.isatty() and sys.stdout.isatty() and not getattr(args, "json", False):
        if args.workdir is not None or args.workspace is not None:
            return "workdir"
        sys.stdout.write(
            f"Select target scope:\n  [1] Current working directory ({primary_cwd})\n  [2] User global\nChoice [1/2]: "
        )
        sys.stdout.flush()
        choice = sys.stdin.readline().strip()
        if choice == "1":
            return "workdir"
        if choice == "2":
            return "user"
        raise AuthorizationError("Cancelled: no valid scope selected.", code="scope_not_selected")
    raise PluginError(
        "Non-interactive write commands require explicit --scope user|workdir.",
        code="missing_scope",
    )


def _show_diagnostics(diagnostics: tuple[PluginDiagnostic, ...]) -> None:
    for diagnostic in diagnostics:
        sys.stdout.write(f"  {diagnostic.severity} [{diagnostic.code}]: {sanitize_legacy_scalar(diagnostic.message)}\n")


def _show_plan(plan: PlanDocument) -> None:
    sys.stdout.write(
        f"Plan: {plan.action} {plan.plugin_id} (scope={plan.target_scope})\n"
        f"  digest: {plan.plan_digest}\n"
        f"  grants_to_revoke: {len(plan.grants_to_revoke)}\n"
        f"  runtime_effect: {plan.runtime_effect}\n"
    )
    if plan.scope_entity.primary_cwd:
        sys.stdout.write(f"  workdir: {plan.scope_entity.primary_cwd!r}\n")
    if (op := plan.operation) is None:
        sys.stdout.write("  No changes to plugin state.\n")
    else:
        for label, source in (
            ("current source", op.get("current_source")),
            ("installed here", op.get("local_source")),
            ("new source", op.get("target_revision", op if "origin" in op else None)),
        ):
            if source:
                origin = CanonicalOrigin.from_dict(source["origin"])
                scope = source.get("scope_key", plan.target_scope)
                version = sanitize_legacy_scalar(source["display_version"])
                sys.stdout.write(
                    f"  {label} ({scope}): {origin.canonical!r} version {version} at {source['revision']!r}\n"
                )
        if op.get("mask_inherited") or op.get("masked"):
            sys.stdout.write("  Disabled here. This workdir will block the user plugin.\n")
        elif op["op"] == "clear_override" and "choices" not in op:
            sys.stdout.write("  Remove workdir overrides and follow the user installation.\n")
        elif op["op"] == "uninstall":
            sys.stdout.write("  Remove this scope's plugin records.\n")
        elif op["op"] == "disable":
            sys.stdout.write("  Disable the plugin in this scope.\n")
        elif op["op"] == "configure" and not op["enabled"]:
            sys.stdout.write("  Save settings without enabling the plugin here.\n")
        elif op.get("enabled") is False:
            sys.stdout.write("  Leave the target installation inactive.\n")
        elif op.get("enabled"):
            selection = "inherited selection" if op.get("selection_inherited") else "selected components"
            sys.stdout.write(f"  {selection}: {', '.join(op['selected_roots'])}\n")
        if changed := op.get("changed_settings"):
            sys.stdout.write(f"  set overrides: {', '.join(changed)}\n")
        elif op["op"] != "configure" and (overrides := op.get("settings_overrides")):
            sys.stdout.write(f"  setting overrides after apply: {', '.join(sorted(overrides))}\n")
        if removed := op.get("removed_settings"):
            sys.stdout.write(f"  remove setting overrides: {', '.join(removed)}\n")
        for kind in ("inputs", "mounts", "hidden"):
            if removed := op.get(f"removed_{kind}"):
                sys.stdout.write(f"  remove {kind}: {', '.join(removed)}\n")
        graph = op.get("config_snapshot", {}).get("bindings", {})
        if (choices := op.get("choices")) and any(choices.values()):
            sys.stdout.write(
                f"  local bindings after apply: {sanitize_legacy_scalar(json.dumps(choices, ensure_ascii=False))}\n"
            )
        for node in graph.get("nodes", []):
            detail = {k: v for k, v in node.items() if k != "path"}
            sys.stdout.write(f"  binding: {sanitize_legacy_scalar(json.dumps(detail, ensure_ascii=False))}\n")
        for message in graph.get("skipped", []):
            sys.stdout.write(f"  skip optional: {sanitize_legacy_scalar(message)}\n")
    for grant in plan.grants_to_issue:
        component = grant["component_ref"]["component_id"]
        sys.stdout.write(f"  grant: {component} from {grant['origin']!r} at {grant['revision']!r}\n")
    _show_diagnostics(plan.diagnostics)


def _confirm_and_apply(
    config_dir: Path,
    plan: PlanDocument,
    *,
    fetched_source: FetchedSource | None = None,
    confirm_digest: str | None = None,
    as_json: bool = False,
) -> int:
    interactive_confirm = False
    if plan.requires_confirmation and confirm_digest is None:
        if sys.stdin.isatty() and sys.stdout.isatty() and not as_json:
            _show_plan(plan)
            sys.stdout.write("Apply this plan? [y/N]: ")
            sys.stdout.flush()
            answer = sys.stdin.readline().strip().lower()
            if answer not in ("y", "yes"):
                raise AuthorizationError("Aborted by user.", code="aborted")
            interactive_confirm = True
        else:
            if as_json:
                _write_json({"status": "confirmation_required", "plan": plan.to_dict()})
            else:
                _show_plan(plan)
                sys.stdout.write(f"Confirmation required. Re-run with: --confirm {plan.plan_digest}\n")
            return 2

    receipt = apply_plan(
        config_dir,
        plan,
        fetched_source=fetched_source,
        confirm_digest=confirm_digest,
        interactive_confirm=interactive_confirm,
    )
    if as_json:
        _write_json(
            {"status": "applied", "receipt": receipt.to_dict(), "diagnostics": [d.to_dict() for d in plan.diagnostics]}
        )
    else:
        if not interactive_confirm:
            _show_diagnostics(plan.diagnostics)
        sys.stdout.write(
            f"Applied: {receipt.summary}\n"
            f"  revision: {receipt.committed_revision}\n"
            f"  digest: {receipt.plan_digest}\n"
            f"  effect: {receipt.runtime_effect}\n"
        )
    return 0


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


def _show_plugins(config_dir: Path, args: argparse.Namespace, *, as_json: bool) -> None:
    """Show effective choices and records the next write would actually modify."""
    detail = args.command == "show"
    if detail and not args.plugin_id:
        raise PluginError("Provide a plugin_id or --receipt <digest>.", code="invalid_arguments")
    state = load_state(config_dir)
    cwd = None if args.scope_id or args.scope == "user" else _resolve_primary_cwd(args)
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
        if as_json:
            if detail and not offline and (target := local or inst):
                # A dormant directory install can differ from the running user package.
                manifest = current.manifest if current and current.installation == target else None
                if manifest is None:
                    try:
                        _, files = PluginStore(config_dir).read_verified_tree(target.tree_sha256)
                        manifest = parse_package_manifest(files)
                    except PluginError, OSError, ValueError:
                        manifest = None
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
            rows.append(row)
            continue
        roots = ", ".join(row["active_roots"]) or "-"
        if current and (mounts := current.bindings.get("mounts")):
            roots += f" attachments={len(mounts)}"
        version = sanitize_legacy_scalar(row["version"] or "-")
        sys.stdout.write(f"{pid}@{version} [{status}] scope={row['auth_scope'] or '-'} roots={roots}\n")
        if local is not None and inst is not local:
            sys.stdout.write(
                f"  installed here: {sanitize_legacy_scalar(local.display_version)} ({local.origin.canonical!r})\n"
            )
        if row["settings_pending_enable"]:
            sys.stdout.write("  settings saved here take effect after enable\n")
        if not offline and current is None and act:
            sys.stdout.write("  no installation remains. Use uninstall to remove this workdir record.\n")
        if detail:
            if current:
                for mid, record in current.bindings.get("mounts", {}).items():
                    notice = " [blocked, detach or reattach]" if record.get("status") == "stale" else ""
                    sys.stdout.write(f"  {mid}: {record['consumer']} -> {record['ref']}{notice}\n")
                for grant in current.active_grants:
                    sys.stdout.write(f"  grant: {grant.component_ref.component_id} ({grant.grant_id})\n")
                _show_diagnostics(current.diagnostics)
            if inst:
                sys.stdout.write(
                    f"  origin: {inst.origin.canonical!r}\n  revision: {inst.revision}\n  tree: {inst.tree_sha256}\n"
                )
            if act and act.settings_overrides:
                sys.stdout.write(f"  local settings: {', '.join(sorted(act.settings_overrides))}\n")
    if as_json:
        _write_json(
            rows[0]
            if detail
            else {
                "target_scope": key,
                "execution_scope": None if offline else key,
                "state_generation": state.generation if state.persisted else "",
                "state_revision": state.revision,
                "plugins": rows,
                "diagnostics": [d.to_dict() for d in diagnostics],
            }
        )
    elif not detail:
        _show_diagnostics(diagnostics)
        if not ids:
            sys.stdout.write("No plugins installed.\n")


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``icode plugin``."""
    headless.configure_logging()
    raw_argv = sys.argv[1:] if argv is None else argv
    argv, _ = normalize_plugin_argv(raw_argv)
    args = build_parser().parse_args(argv)
    as_json = bool(getattr(args, "json", False))

    try:
        headless.prepare_runtime()
        config_dir = get_platform().config_dir
        _validate_scope_exclusivity(args)
        cmd = args.command

        if cmd == "validate":
            fetched = fetch_source(args.source, ref=args.ref, subdir=args.subdir, allow_unsupported_api=False)
            payload = {
                "valid": True,
                "plugin_id": fetched.manifest.plugin_id,
                "version": fetched.display_version,
                "origin": fetched.origin.to_dict(),
                "revision": fetched.revision,
                "tree_sha256": fetched.tree.tree_sha256,
                "files": len(fetched.tree.entries),
                "diagnostics": [d.to_dict() for d in fetched.diagnostics],
            }
            if as_json:
                _write_json(payload)
            else:
                sys.stdout.write(
                    f"VALID {fetched.manifest.plugin_id}@{sanitize_legacy_scalar(fetched.display_version)} "
                    f"(tree={fetched.tree.tree_sha256[:12]}, files={len(fetched.tree.entries)})\n"
                )
                _show_diagnostics(fetched.diagnostics)
            return 0

        if cmd == "pack":
            fetched = fetch_source(args.source, carrier="dir", subdir=args.subdir, allow_unsupported_api=False)
            root = (Path(fetched.origin.locator) / fetched.origin.subdir).resolve()
            if args.out is None:
                filename = f"{fetched.manifest.publisher}-{fetched.manifest.package_name}-{fetched.display_version}.icode-plugin.zip"
                if len(validate_relative_member_path(filename)) != 1:
                    raise PluginError("Select an explicit bundle filename with --out.", code="invalid_output_path")
                out_path = root.parent / filename
            else:
                out_path = Path(args.out).expanduser()
            if out_path.suffix.lower() != ".zip":
                raise PluginError("Choose a .zip output filename.", code="invalid_output_path")
            validate_export_path(config_dir, out_path, fetched.origin)
            transport_sha256 = pack_canonical_tree_to_zip(fetched.tree, out_path)
            payload = {
                "plugin_id": fetched.manifest.plugin_id,
                "version": fetched.display_version,
                "output": str(out_path),
                "tree_sha256": fetched.tree.tree_sha256,
                "transport_sha256": transport_sha256,
            }
            if as_json:
                _write_json(payload)
            else:
                sys.stdout.write(
                    f"Packed {fetched.manifest.plugin_id}@{sanitize_legacy_scalar(fetched.display_version)} -> {out_path}\n"
                    f"  tree_sha256: {fetched.tree.tree_sha256}\n"
                    f"  transport_sha256: {transport_sha256}\n"
                )
            return 0

        if cmd == "inspect":
            fetched = fetch_source(args.source, ref=args.ref, subdir=args.subdir, allow_unsupported_api=True)
            payload = {
                "origin": fetched.origin.to_dict(),
                "revision": fetched.revision,
                "tree_sha256": fetched.tree.tree_sha256,
                "transport_sha256": fetched.transport_sha256,
                "manifest": fetched.manifest.to_summary_dict(),
                "diagnostics": [d.to_dict() for d in fetched.diagnostics],
            }
            if as_json:
                _write_json(payload)
            else:
                m = fetched.manifest
                sys.stdout.write(f"{m.plugin_id}@{sanitize_legacy_scalar(m.version)} ({fetched.origin.canonical!r})\n")
                sys.stdout.write(f"  revision: {fetched.revision}\n  tree: {fetched.tree.tree_sha256}\n")
                for comp in m.components.values():
                    support = "supported" if component_support_problem(m, comp) is None else "unsupported"
                    sys.stdout.write(f"  component {comp.component_id} ({support}, default={comp.default_enabled})\n")
                _show_diagnostics(fetched.diagnostics)
            return 0

        if cmd == "scopes":
            state = load_state(config_dir)
            items = []
            for sk, entity in sorted(state.scopes.items()):
                items.append(
                    {
                        "scope_key": sk,
                        "kind": entity.kind,
                        "primary_cwd": entity.primary_cwd,
                        "alive": state.scope_is_live(entity),
                        "installed_count": len(state.installations.get(sk, {})),
                    }
                )
            if as_json:
                generation = state.generation if state.persisted else ""
                _write_json({"generation": generation, "revision": state.revision, "scopes": items})
            else:
                for item in items:
                    health = "ok" if item["alive"] else "stale/missing"
                    loc = f" ({item['primary_cwd']})" if item["primary_cwd"] else ""
                    sys.stdout.write(
                        f"{item['scope_key']} [{item['kind']}] {health} installed={item['installed_count']}{loc}\n"
                    )
            return 0

        if cmd == "show" and args.receipt is not None:
            if args.plugin_id is not None:
                raise PluginError("Use either a plugin ID or --receipt.", code="invalid_arguments")
            receipt = load_state(config_dir).find_receipt(args.receipt)
            if receipt is None:
                raise PluginError(f"Receipt for digest {args.receipt!r} not found.", code="receipt_not_found")
            if as_json:
                _write_json(receipt.to_dict())
            else:
                sys.stdout.write(
                    f"Receipt {receipt.plan_digest}\n"
                    f"  revision: {receipt.committed_revision}\n"
                    f"  scope: {receipt.target_scope}\n"
                    f"  summary: {receipt.summary}\n"
                    f"  applied_at: {receipt.applied_at}\n"
                )
            return 0

        if cmd in ("list", "show"):
            _show_plugins(config_dir, args, as_json=as_json)
            return 0

        if cmd == "apply":
            plan = read_plan_file(config_dir, Path(args.plan_file).expanduser())
            return _confirm_and_apply(config_dir, plan, confirm_digest=args.confirm, as_json=as_json)

        if cmd == "recover":
            if not args.confirm_recover:
                raise AuthorizationError(
                    "State recovery creates a fresh generation and clears all prior grants. Re-run with --confirm-recover.",
                    code="recovery_confirmation_required",
                )
            recovered = recover_corrupted_state(config_dir)
            if as_json:
                _write_json({"status": "recovered", "generation": recovered.generation, "revision": recovered.revision})
            else:
                sys.stdout.write(
                    f"Recovered plugin state (generation={recovered.generation}, revision={recovered.revision}).\n"
                    "All prior grants have been cleared; re-enable desired plugins explicitly.\n"
                )
            return 0

        # Every lifecycle command shares one target selection and one commit path.
        scope_id = getattr(args, "scope_id", None)
        primary_cwd = None if scope_id or args.scope == "user" else _resolve_primary_cwd(args)
        scope = None if scope_id else _resolve_write_scope(args, primary_cwd)
        fetched = None
        if cmd in ("disable", "uninstall"):
            planner = plan_disable if cmd == "disable" else plan_uninstall
            plan = planner(config_dir, args.plugin_id, scope=scope, primary_cwd=primary_cwd, scope_id=scope_id)
        elif scope is None:
            raise PluginError("Select --scope user or workdir.", code="missing_scope")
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

        if cmd == "plan" or args.out is not None:
            write_plan_file(
                config_dir, plan, Path(args.out).expanduser() if args.out is not None else None, fetched_source=fetched
            )
            if as_json:
                _write_json(plan.to_dict())
            else:
                _show_plan(plan)
                if args.out:
                    sys.stdout.write(f"  written: {args.out}\n")
            return 0
        return _confirm_and_apply(
            config_dir, plan, fetched_source=fetched, confirm_digest=args.confirm, as_json=as_json
        )
    except KeyboardInterrupt:
        headless.write_error("Interrupted by user.", as_json=as_json, code="interrupted")
        return EXIT_INTERRUPTED
    except PluginError as exc:
        headless.write_error(str(exc), as_json=as_json, code=exc.code)
        return 1
    except Exception as exc:
        headless.write_error(headless.exception_message(exc), as_json=as_json)
        return 1


__all__ = ["build_parser", "main"]
