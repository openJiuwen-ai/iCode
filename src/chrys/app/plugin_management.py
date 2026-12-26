# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared plugin arguments, inventory, lifecycle plans and session confirmation."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import secrets
import time
from collections import Counter
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, Never

from chrys.app.parsing import (
    WORKDIR_OPTIONS,
    SanitizingArgumentParser,
    WorkspaceHelpFormatter,
    add_help_option,
    default_to_list,
)
from chrys.foundation.branding import APP_COMMAND, APP_DISPLAY_NAME
from chrys.foundation.models.plugins import USER_SCOPE_KEY, PluginDiagnostic, ScopeKind, load_plugin_json
from chrys.service.plugins.bindings import BindingEdit, consumer_name, model_reference, native_consumers, native_models
from chrys.service.plugins.errors import PluginError
from chrys.service.plugins.managed_extensions import extension_load_issue
from chrys.service.plugins.manifest import PluginManifest, parse_package_manifest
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
from chrys.service.plugins.resolver import (
    EffectivePluginStatus,
    ResolvedPluginView,
    resolve_scope_view,
    select_mount_source,
)
from chrys.service.plugins.sources import FetchedSource, fetch_source
from chrys.service.plugins.state import ActivationRecord, InstallationRecord, load_state
from chrys.service.plugins.store import PluginStore

if TYPE_CHECKING:
    from collections.abc import Callable

    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.types import RuntimeExtensionDetails
    from chrys.service.plugins.runtime import Catalog
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.profiles.models.registry import ModelProfileRegistry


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


def installed_manifest(config: Path, installation: InstallationRecord) -> PluginManifest:
    """Read declarations when there is no active grant, without running the plugin."""
    _, files = PluginStore(config).read_verified_tree(installation.tree_sha256)
    manifest = parse_package_manifest(files)
    if manifest.plugin_id != installation.plugin_id:
        raise ValueError("Installed plugin ID mismatch")
    return manifest


def agent_extension_mounts(mounts: dict[str, dict[str, Any]], consumer: str, profile_id: str) -> dict[str, str]:
    """Index only direct chat attachments for this exact saved profile."""
    return {
        mount["ref"]: key
        for key, mount in mounts.items()
        if mount["slot"] == "extensions"
        and mount["consumer"] == consumer
        and mount["profile"] == mount["parent"] == profile_id
    }


def _saved_mounts(item: EffectivePluginStatus) -> dict[str, dict[str, Any]]:
    # Reconfirmation may stop resolution before a binding graph is available.
    if item.status == "blocked" and item.activation and not item.bindings:
        return item.activation.choices.mounts
    return item.bindings.get("mounts", {})


@dataclass(frozen=True)
class MCPServerName:
    """MCP server names must be unique independently of their exported tools."""

    name: str
    # Catalog settings affect the connected tool list, never server name uniqueness.
    catalog_key: str | None = field(default=None, compare=False)

    def __str__(self) -> str:
        return f"MCP · {self.name}"


type ToolClaim = tuple[str, str | MCPServerName]
type ExtensionTools = dict[str, list[ToolClaim]]


def mcp_claims(consumer: str, server: dict[str, Any], prefix: str | None) -> list[ToolClaim]:
    from chrys.service.mcp.adapter import mcp_catalog_key, progressive_control_names

    catalog = mcp_catalog_key(server, prefix) if prefix is not None else None
    claims: list[ToolClaim] = [(consumer, MCPServerName(server["name"], catalog))]
    if server.get("use_progressive_disclosure") and prefix is not None:
        names = progressive_control_names(server["name"], prefix)
        claims.extend((consumer, name) for name in names)
    return claims


def declared_tools(bindings: dict[str, Any], *, include_workflows: bool = False) -> list[ToolClaim]:
    """Count both sides of a collision, even when only the MCP server is newly restored."""
    roles = ("chat:", "workflow:") if include_workflows else ("chat:",)
    tools: list[ToolClaim] = []
    for node in bindings.get("nodes", ()):
        consumer = node["consumer"]
        if not consumer.startswith(roles):
            continue
        if node["component"].startswith("extension/"):
            tools.extend((consumer, tool) for tool in node["exports"].get("tools", ()))
        elif server := node.get("server"):
            tools.extend(mcp_claims(consumer, server, server.get("tool_name_prefix") or ""))
    return tools


def active_tools(view: ResolvedPluginView, *, include_workflows: bool = False) -> ExtensionTools:
    return {
        p.plugin_id: declared_tools(p.bindings, include_workflows=include_workflows)
        for p in view.plugins
        if p.status == "active"
    }


@dataclass(frozen=True)
class ToolContext:
    """Check known tool names without importing extensions or connecting to MCP servers."""

    settings: Settings | None = None
    models: ModelProfileRegistry | None = None
    extensions: dict[str, RuntimeExtensionDetails] = field(default_factory=dict)
    active_agent: AgentProfile | None = field(default=None, repr=False)
    mcp_tools: dict[str, list[str]] = field(default_factory=dict)
    mcp_catalog_keys: dict[str, str] = field(default_factory=dict)
    directory_tools: set[str] | None = None

    def connected_tools(self, server: MCPServerName) -> list[str]:
        """Only reuse tools from the same runtime endpoint and catalog filters."""
        if server.catalog_key is None or server.catalog_key != self.mcp_catalog_keys.get(server.name):
            return []
        return self.mcp_tools.get(server.name, [])

    def connected_plugin_tools(self, tools: ExtensionTools) -> set[str]:
        """Only the current chat has a live catalog, and only for its mounted servers."""
        if not self.active_agent or not self.mcp_tools:
            return set()
        consumer = consumer_name(self.active_agent.name)
        return {
            tool
            for claims in tools.values()
            for who, server in claims
            if who == consumer and isinstance(server, MCPServerName)
            for tool in self.connected_tools(server)
        }

    def without_session(self) -> ToolContext:
        """Elsewhere only explicit profile settings and bound models reserve web tools."""
        from chrys.foundation.config.settings import Settings

        return ToolContext(Settings(web_search_mode="off", web_fetch_mode="off"), self.models, self.extensions)


def tool_conflicts(
    tools: ExtensionTools,
    context: ToolContext,
    previous: ExtensionTools | None = None,
    *,
    agents: AgentProfileRegistry | None = None,
    profiles: Catalog | None = None,
    workflow_warnings: set[ToolClaim] | None = None,
) -> set[ToolClaim]:
    """Compare claims per agent so an existing conflict never prevents removing a binding."""
    from chrys.service.plugins.runtime import available_web_tool_names, registered_sub_agent_tools
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.tools.builtins.web.hosted import HOSTED_WEB_TOOL_NAMES
    from chrys.service.tools.names import chrys_reserved_tool_names

    def count_claims(graph: ExtensionTools) -> Counter[ToolClaim]:
        counts = Counter(pair for names in graph.values() for pair in names)
        if context.active_agent and context.mcp_tools:
            consumer = consumer_name(context.active_agent.name)
            remote = context.directory_tools
            if remote is None:
                remote = context.connected_plugin_tools(graph)
            counts.update((consumer, name) for name in remote)
        return counts

    counts = count_claims(tools)
    added = counts - count_claims(previous) if previous is not None else counts
    if not added:
        return set()
    reserved = chrys_reserved_tool_names()
    if agents is None:
        agents = AgentProfileRegistry()
        agents.load_all_readonly()
        if profiles:
            context, _ = _include_plugin_profiles(profiles, agents, context)
    conflicts = {pair for pair in added if counts[pair] > 1 or pair[1] in reserved}
    for consumer in {name for name, _ in added}:
        parent, _, child = consumer.partition(":")[2].partition("/sub_agents:")
        agent = agents.get(child or parent)
        if not agent:
            continue
        taken: set[str | MCPServerName] = set()
        if not child:
            taken.update(registered_sub_agent_tools(agent, agents))
        active = context.active_agent
        connected = {}
        if (
            active
            and consumer == consumer_name(agent.name)
            and agents.get_by_id(active.id, disambiguating_name=active.name) is agent
        ):
            connected = {server.name: server for server in active.tools.mcp}
        for server in agent.tools.mcp:
            if not server.enabled:
                continue
            original = connected.get(server.name)
            for _, claim in mcp_claims(consumer, vars(server), server.tool_name_prefix):
                taken.add(claim)
                # Native credentials are available for comparison here, never in runtime metadata.
                if (
                    isinstance(claim, MCPServerName)
                    and original
                    and original.enabled
                    and original.env == server.env
                    and original.headers == server.headers
                    and original.resolve_header_templates == server.resolve_header_templates
                ):
                    taken.update(context.connected_tools(claim))
        for extension_id in agent.extensions:
            details = context.extensions.get(extension_id)
            if details and details.binding_id is None:
                taken.update(details.tools)
        if any((consumer, name) in added for name in HOSTED_WEB_TOOL_NAMES):
            from chrys.foundation.config.settings_store import load_settings
            from chrys.service.profiles.models.resolver import resolve_for_agent, resolve_selection_for_agent

            settings = context.settings or load_settings().settings
            main = agents.get(parent) if child else None
            fallback = resolve_for_agent(context.models, settings, main) if main else None
            selection = resolve_selection_for_agent(context.models, settings, agent, fallback=fallback)
            web = available_web_tool_names(agent, settings, selection.profile)
            # A workflow node can override its own model, but not a child's independent binding.
            if (
                profiles
                and consumer_name(parent) in profiles.workflow_agents
                and (not child or selection.source == "inherited")
                and workflow_warnings is not None
            ):
                workflow_warnings.update((consumer, tool) for tool in web if (consumer, tool) in added)
            else:
                taken.update(web)
        conflicts.update((consumer, tool) for tool in taken if (consumer, tool) in added)
    return conflicts


def _include_plugin_profiles(
    catalog: Catalog, agents: AgentProfileRegistry, context: ToolContext
) -> tuple[ToolContext, set[str]]:
    """Include private children and models from the resolved plugin graph."""
    catalog.publish(agents, None)
    agents.managed.update({alias.removeprefix("chat:"): profile for alias, profile in catalog.workflow_agents.items()})
    for child in catalog.private_agents.values():
        agents.managed.setdefault(child.name, child)
    if catalog.private_models:
        from copy import copy

        from chrys.service.profiles.models.registry import ModelProfileRegistry

        models = copy(context.models) if context.models else ModelProfileRegistry()
        models.managed = models.managed | catalog.private_models
        context = replace(context, models=models)
    return context, set(catalog.private_agents)


def agent_issues(
    view: ResolvedPluginView, consumer: str, profile_id: str, tools: ExtensionTools, context: ToolContext
) -> tuple[dict[str, list[str]], list[str]]:
    """Check the selected agent and its registered children in this scope."""
    from chrys.service.plugins.runtime import blocked_consumers, catalog_from_view
    from chrys.service.profiles.agents.registry import AgentProfileRegistry, is_managed_agent_name

    targets = {consumer, "*"}
    blockers = {}
    agents = None
    if is_managed_agent_name(consumer):
        bound = tuple(p for p in view.plugins if p.binding_grants and consumer.startswith(f"chat:{p.plugin_id}:"))
        agents = AgentProfileRegistry()
        context, children = _include_plugin_profiles(catalog_from_view(replace(view, plugins=bound)), agents, context)
        targets.update(name for name in children if name.startswith(f"{consumer}/sub_agents:"))
    if view.execution_scope == USER_SCOPE_KEY:
        context = context.without_session()
    conflicts = tool_conflicts(tools, context, agents=agents)
    affected = [(item, blocked_consumers(item)) for item in view.plugins]
    prefix = f"{consumer}/sub_agents:"
    if any(name.startswith(prefix) for name, _ in conflicts) or any(
        name.startswith(prefix) for _, names in affected for name in names
    ):
        targets.update(
            name
            for name, target in native_consumers().items()
            if name.startswith(prefix) and target["parent"] == profile_id
        )
    for item, names in affected:
        if targets.isdisjoint(names):
            continue
        stale = []
        for key, mount in _saved_mounts(item).items():
            name = mount["consumer"]
            if name not in targets or mount.get("status") != "stale":
                continue
            ref = mount["ref"]
            if name != consumer or mount["slot"] != "extensions" or mount["profile"] != profile_id:
                local = item.activation and key in item.activation.choices.mounts
                scope = "workdir" if local and item.auth_scope != USER_SCOPE_KEY else "user"
                guidance = next(
                    (d.message for d in item.diagnostics if d.code == "inherited_generation_stale"),
                    f"{APP_COMMAND} plugin configure {item.plugin_id} --scope {scope} --detach {key}",
                )
                ref = f"{name} → {ref} · {guidance}"
            stale.append(ref)
        blockers[item.plugin_id] = stale
    return blockers, sorted(f"{name.removeprefix('chat:')} · {tool}" for name, tool in conflicts if name in targets)


def active_extensions(
    view: ResolvedPluginView, consumer: str, profile_id: str
) -> tuple[set[tuple[str, str]], dict[tuple[str, str], list[str]]]:
    """A child can require a restart without enabling the extension on its parent."""
    from chrys.service.profiles.agents.registry import is_managed_agent_name

    active = set()
    children: dict[tuple[str, str], list[str]] = {}
    managed = is_managed_agent_name(consumer)
    prefix = f"{consumer}/sub_agents:"
    for plugin in view.plugins:
        if plugin.status != "active":
            continue
        if not managed:
            mounts = plugin.bindings.get("mounts", {})
            for ref, key in agent_extension_mounts(mounts, consumer, profile_id).items():
                if mounts[key].get("status") != "stale":
                    active.add((plugin.plugin_id, ref))
        for node in plugin.bindings.get("nodes", ()):
            if not node["component"].startswith("extension/"):
                continue
            provider = node["path"]["hops"][-1]["provider_ref"]["plugin_id"]
            identity = (provider, node["component"])
            if managed and node["consumer"] == consumer:
                active.add(identity)
            elif node["consumer"].startswith(prefix):
                children.setdefault(identity, []).append(node["consumer"].removeprefix(prefix))
    return active, children


def reauthorization_reason(current: EffectivePluginStatus, parent: ActivationRecord | None) -> str:
    """Offer directory renewal only for a stale grant from the same live global source."""
    local = current.activation
    if (
        current.status == "blocked"
        and local
        and local.inherited_origin == current.installation.origin.canonical
        and parent
        and parent.enabled
        and not parent.masked
    ):
        return next((d.message for d in current.diagnostics if d.code == "inherited_generation_stale"), "")
    return ""


def list_plugins(
    config_dir: Path,
    args: argparse.Namespace,
    cwd: Path | None,
    *,
    candidates: bool = True,
    agent: tuple[str, str] | None = None,
    context: ToolContext | None = None,
) -> Listing:
    """Show effective choices and records the next write would actually modify."""
    detail = args.command == "show"
    if detail and not args.plugin_id:
        raise PluginError("Provide a plugin_id or --receipt <digest>.", code="invalid_arguments")
    state = load_state(config_dir)
    scope = state.resolve_scope("workdir" if cwd is not None else args.scope, cwd, scope_id=args.scope_id)
    key = scope.scope_key
    offline = args.scope_id is not None
    view = (
        None
        if offline
        else resolve_scope_view(
            config_dir,
            state,
            key,
            only_plugin=args.plugin_id if detail else None,
            include_manifests=agent is not None and not detail,
        )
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

    active = set()
    children = {}
    blockers = {}
    conflicts = []
    if agent is not None and agent[0] and not detail and view:
        consumer = consumer_name(agent[0])
        active, children = active_extensions(view, consumer, agent[1])
        context = context or ToolContext()
        blockers, conflicts = agent_issues(view, consumer, agent[1], active_tools(view), context)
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
        if agent is not None and not detail and current:
            # The TUI needs the running version, even when a different local copy is installed.
            if local and local != inst:
                with contextlib.suppress(PluginError, OSError, ValueError):
                    local_manifest = installed_manifest(config_dir, local)
                    row["local_extensions"] = [
                        c.local_id for c in local_manifest.components.values() if c.kind == "extension"
                    ]
            parent = state.activations.get(USER_SCOPE_KEY, {}).get(pid)
            if act and (reason := reauthorization_reason(current, parent)):
                row["reconfirm"] = reason
                row["has_hidden_mounts"] = bool(act.choices.hidden)
                row["restart_required"] = extension_load_issue(current.installation) == "restart"
            manifest = current.manifest
            if manifest is None:
                with contextlib.suppress(PluginError, OSError, ValueError):
                    manifest = installed_manifest(config_dir, current.installation)
            if manifest:
                row["agent_blocked"] = bool(blockers or conflicts)
                if pid in blockers:
                    mounts = _saved_mounts(current)
                    row["stale_extensions"] = [
                        ref
                        for ref, key in agent_extension_mounts(mounts, consumer_name(agent[0]), agent[1]).items()
                        if mounts[key].get("status") == "stale"
                    ]
                row["extension_agent"] = agent[0]
                row["name"] = manifest.name
                row["description"] = manifest.description
                row["shortcuts"] = {
                    cid: (comp.alias or comp.local_id, comp.text.description if comp.text else "")
                    for cid, comp in manifest.components.items()
                    if comp.kind == "shortcut" and cid in current.active_roots
                }
                extensions = {}
                issues = {}
                child_issues = {}
                for cid, comp in manifest.components.items():
                    if comp.kind != "extension":
                        continue
                    enabled = (pid, cid) in active
                    extensions[comp.local_id] = enabled
                    users = children.get((pid, cid), ())
                    if (enabled or users) and (issue := extension_load_issue(current.installation, cid)):
                        if enabled:
                            issues[comp.local_id] = issue
                        else:
                            child_issues.update(dict.fromkeys(users, issue))
                row["extensions"] = extensions
                if issues:
                    row["extension_issues"] = issues
                if child_issues:
                    row["child_extension_issues"] = child_issues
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
                    manifest = installed_manifest(config_dir, target)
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
            **({"agent_blockers": blockers} if blockers else {}),
            **({"tool_conflicts": conflicts} if conflicts else {}),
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
    check_agents: Callable[[], None] | None = field(default=None, repr=False, compare=False)
    reauthorization: dict[str, tuple[str, list[str], list[str]]] = field(default_factory=dict)
    provider_overrides: dict[str, tuple[list[str], list[str]]] = field(default_factory=dict)
    workflow_warnings: str = ""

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
            plan = self.operation

            def commit() -> dict[str, Any]:
                from chrys.service.profiles.agents.serializer import profile_directory_lock

                # A profile editor can change tool aliases while the confirmation is open.
                lock = profile_directory_lock(config_dir / "agents") if self.check_agents else contextlib.nullcontext()
                with lock:
                    if self.check_agents:
                        self.check_agents()
                    return apply_plan(config_dir, plan, confirm_digest=self.digest).to_dict()

            return {"receipt": await asyncio.to_thread(commit)}
        from chrys.orchestration.plugin_test import run_test

        return await run_test(config_dir, self.cwd, *self.operation, self.digest)


def preview_command(
    config_dir: Path,
    cwd: Path,
    argv: list[str],
    *,
    agent: tuple[str, str] | None = None,
    context: ToolContext | None = None,
) -> Preview | dict[str, Any]:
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
        return list_plugins(config_dir, args, target, agent=agent, context=context).data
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
