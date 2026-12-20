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
from chrys.app.parsing import normalize_plugin_argv
from chrys.app.plugin_management import build_parser, describe_source, list_plugins, preview_change
from chrys.app.plugin_summary import PluginSummary
from chrys.foundation.i18n.formatting import sanitize_legacy_scalar
from chrys.foundation.models.plugins import CanonicalOrigin, PluginDiagnostic, ScopeKind
from chrys.foundation.platform import get_platform
from chrys.service.plugins.errors import AuthorizationError, PluginError
from chrys.service.plugins.manifest import component_support_problem
from chrys.service.plugins.plan import (
    PlanDocument,
    apply_plan,
    read_plan_file,
    write_plan_file,
)
from chrys.service.plugins.sharing import PROJECT_FILE, export_plugin, verify_origin
from chrys.service.plugins.sources import FetchedSource, fetch_source
from chrys.service.plugins.state import load_state, recover_corrupted_state
from chrys.service.plugins.store import validate_export_path
from chrys.service.plugins.tree import pack_canonical_tree_to_zip, validate_relative_member_path
from chrys.service.workspaces.registry import WorkspaceRegistryError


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
        if op.get("selected_roots"):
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
        if bindings := PluginSummary().bindings(op, plan.plugin_id):
            sys.stdout.write(bindings.plain + "\n")
    providers = (op or {}).get("config_snapshot", {}).get("bindings", {}).get("providers", {})
    for grant in plan.grants_to_issue:
        ref = grant["component_ref"]
        component = ref["component_id"]
        source = grant
        if ref["plugin_id"] != plan.plugin_id:
            component = f"{ref['plugin_id']}:{component}"
            source = providers[ref["plugin_id"]]["authorization"]
        sys.stdout.write(f"  grant: {component} from {source['origin']!r} at {source['revision']!r}\n")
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


def _show_plugins(config_dir: Path, args: argparse.Namespace, *, as_json: bool) -> None:
    cwd = None if args.scope_id or args.scope == "user" else _resolve_primary_cwd(args)
    listing = list_plugins(config_dir, args, cwd, candidates=as_json)
    if as_json:
        _write_json(listing.data)
        return
    offline = args.scope_id is not None
    detail = args.command == "show"
    for row, current, local, act in listing.entries:
        pid, status = row["plugin_id"], row["status"]
        inst = current.installation if current else None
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
    if not detail:
        if listing.data.get("project_suggestions"):
            sys.stdout.write(f"Project suggestions in {PROJECT_FILE}. Review before running plugin import.\n")
        _show_diagnostics(listing.diagnostics)
        if not listing.entries:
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

        if cmd == "test":
            import asyncio

            from chrys.orchestration.plugin_test import preview_test, run_test

            headless.report_sandbox(as_json=as_json)
            cwd = _resolve_primary_cwd(args).absolute()
            digest = args.confirm
            if digest is None:
                preview = preview_test(config_dir, cwd, args.plugin_id, args.component_id)
                if as_json:
                    _write_json({"status": "confirmation_required", "test": preview})
                    return 2
                sys.stdout.write(PluginSummary().probe(preview, args.plugin_id).plain + "\n")
                if not (sys.stdin.isatty() and sys.stdout.isatty()):
                    sys.stdout.write(f"Confirm this test with --confirm {preview['digest']}\n")
                    return 2
                if input("Run this test once? [y/N] ").strip().lower() not in ("y", "yes"):
                    raise AuthorizationError("Aborted by user.", code="aborted")
                digest = preview["digest"]
            result = asyncio.run(run_test(config_dir, cwd, args.plugin_id, args.component_id, digest))
            if as_json:
                _write_json(result)
            else:
                sys.stdout.write(PluginSummary().result(result, cwd).plain + "\n")
            return 0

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

        if cmd in ("export", "verify"):
            cwd = None if args.scope == "user" else _resolve_primary_cwd(args)
            if cmd == "export":
                result = export_plugin(
                    config_dir,
                    args.plugin_id,
                    Path(args.out).expanduser(),
                    scope=args.scope or "workdir",
                    primary_cwd=cwd,
                    settings=args.setting,
                    offline=args.offline,
                )
                if as_json:
                    _write_json(result)
                else:
                    sys.stdout.write(
                        f"Exported to {result['output']!r}\nImport order: {', '.join(result['import_order'])}\n"
                        f"  transport_sha256: {result['transport_sha256']}\n"
                    )
            else:
                result = verify_origin(
                    config_dir,
                    args.plugin_id,
                    scope=args.scope or "workdir",
                    primary_cwd=cwd,
                    source=args.source,
                    subdir=args.subdir,
                )
                if as_json:
                    _write_json(result)
                else:
                    sys.stdout.write(
                        f"Verified {args.plugin_id} at {result['revision']}. Offline data and bindings are unchanged.\n"
                    )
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
            payload = describe_source(fetched)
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
        plan, fetched = preview_change(config_dir, args, scope, primary_cwd)

        if cmd == "plan" or args.out is not None:
            if cmd == "import":
                document = (
                    Path(args.document).expanduser()
                    if args.document is not None
                    else Path(plan.scope_entity.primary_cwd) / PROJECT_FILE
                )
                validate_export_path(
                    config_dir, Path(args.out).expanduser(), CanonicalOrigin("zip", str(document.resolve()))
                )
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
