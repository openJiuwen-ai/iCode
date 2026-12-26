# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Inspect and plan plugin extension mounts for a saved chat agent."""

from __future__ import annotations

import shlex
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Literal

from chrys.app.plugin_management import (
    ExtensionTools,
    Preview,
    ToolClaim,
    ToolContext,
    active_extensions,
    active_tools,
    agent_extension_mounts,
    agent_issues,
    declared_tools,
    installed_manifest,
    mcp_claims,
    reauthorization_reason,
    tool_conflicts,
)
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.models.plugins import USER_SCOPE_KEY, ScopeKind
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.command_line import join_windows_command_line
from chrys.service.plugins.bindings import BindingEdit, Choices, consumer_name, mount_record, native_consumers
from chrys.service.plugins.errors import PluginError
from chrys.service.plugins.managed_extensions import extension_load_issue
from chrys.service.plugins.manifest import component_support_problem
from chrys.service.plugins.plan import (
    compatible_settings,
    needs_workdir_grant,
    plan_configure,
    plan_enable,
    unavailable_mounts,
)
from chrys.service.plugins.resolver import (
    EffectivePluginStatus,
    compute_effective_settings,
    overrides_user_activation,
    resolve_scope_view,
)
from chrys.service.plugins.state import load_state
from chrys.service.plugins.store import PluginStore

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.service.plugins.manifest import PluginManifest
    from chrys.service.plugins.plan import PlanDocument
    from chrys.service.plugins.resolver import ResolvedPluginView
    from chrys.service.plugins.state import ActivationRecord, InstallationRecord, PluginState
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile


type MountStatus = Literal[
    "effective",
    "global_only",
    "needs_global",
    "inactive",
    "disabled",
    "needs_attachment",
    "stale",
    "stale_global",
    "blocked",
    "reconfirm",
    "corrupted",
    "source_changed",
]


@dataclass(frozen=True, slots=True)
class ExtensionMount:
    plugin: str
    plugin_name: str
    title: str
    description: str
    shortcuts: tuple[str, ...]
    exports: dict[str, Any]
    uses_model: bool
    version: str
    component: str
    installed_globally: bool
    checked: bool
    edit: BindingEdit | None
    reset: BindingEdit | None = None
    load_issue: str | None = None
    child_users: tuple[str, ...] = ()
    problem: str = ""
    status: MountStatus = "effective"
    replaces: tuple[str, ...] = ()
    previous_version: str = ""
    dependents: tuple[tuple[str, str], ...] = ()

    @property
    def hidden(self) -> bool:
        return bool((self.edit and self.edit.unhide) or (self.reset and self.reset.unhide))

    @property
    def inherited(self) -> bool:
        return bool(self.edit and self.edit.hide and not self.edit.detach)

    @property
    def reset_mount(self) -> ExtensionMount | None:
        """Preview the secondary action independently of the main toggle."""
        if not self.reset:
            return None
        return replace(self, edit=self.reset, status="inactive" if self.reset.detach else "effective", reset=None)

    def restored_extensions(self, agent: str, restored: EffectivePluginStatus | None) -> list[str]:
        if not restored or restored.status != "active":
            return []
        return [
            mount["ref"]
            for mount in restored.bindings.get("mounts", {}).values()
            if mount["consumer"] == f"chat:{agent}" and mount["slot"] == "extensions" and mount.get("status") != "stale"
        ]

    def action(
        self, agent: str, restored: EffectivePluginStatus | None = None
    ) -> Literal["remove", "hide", "restore", "detach", "attach", "fallback", "reconfirm"]:
        if self.status == "reconfirm":
            return "reconfirm"
        # Detaching a live extra binding leaves the same installation's global
        # tools running. Clearing a blocked override can instead resume them.
        if (
            self.edit
            and self.edit.detach
            and not (self.installed_globally and self.checked)
            and self.restored_extensions(agent, restored)
        ):
            return "fallback"
        if self.status in ("inactive", "disabled", "stale"):
            return "remove"
        if self.edit and self.edit.unhide:
            return "restore"
        if self.edit and self.edit.hide:
            return "hide"
        if self.edit and self.edit.detach:
            return "remove" if self.status == "corrupted" else "detach"
        return "attach"


@dataclass(frozen=True, slots=True)
class ExtensionListing:
    scope: ScopeKind
    key: str
    generation: str
    revision: int
    consumer: str
    profile_id: str
    has_global: bool
    rows: list[ExtensionMount]
    problems: list[str]
    blockers: dict[str, list[str]]
    tools: ExtensionTools
    conflicts: list[str]
    context: ToolContext


class ToolNameConflict(ValueError):
    """The proposed binding would add an already claimed tool name."""


def _toggle_edit(consumer: str, ref: str, local_id: str, parent_id: str, hidden: tuple[str, ...]) -> BindingEdit:
    # A local and inherited attachment can have the same id.
    if local_id:
        hide = (parent_id,) if parent_id and parent_id not in hidden else ()
        return BindingEdit(detach=(local_id,), hide=hide)
    if parent_id:
        return BindingEdit(unhide=(parent_id,)) if parent_id in hidden else BindingEdit(hide=(parent_id,))
    return BindingEdit(consumer=consumer, attach=(f"extensions={ref}",))


def _extension_scopes(state: PluginState) -> list[str]:
    """A global edit can revoke directory grants while retaining local mounts."""
    keys = {grant.auth_scope for grant in state.grants.values() if grant.component_ref.kind in {"extension", "mcp"}}
    keys.update(
        key
        for key, records in state.activations.items()
        for act in records.values()
        if act.enabled and any(m["slot"] in {"extensions", "mcp"} for m in act.choices.mounts.values())
    )
    return [key for key in sorted(keys) if state.scope_is_live(state.scopes[key])]


def planned_bindings(
    config: Path, plan: PlanDocument, state: PluginState | None = None
) -> tuple[dict[str, Any], ResolvedPluginView | None]:
    """A plan that resumes global grants has no new binding snapshot."""
    op = plan.operation or {}
    if (op.get("op") == "clear_override" and not op.get("masked")) or any(
        d.code == "restore_user_inheritance" for d in plan.diagnostics
    ):
        # Keep other directory overrides in effect without changing the shared snapshot.
        if state is None:
            state = load_state(config)
        key = plan.target_scope
        local = state.activations.get(key, {}).copy()
        local.pop(plan.plugin_id, None)
        preview = replace(state, activations=state.activations | {key: local})
        view = resolve_scope_view(config, preview, key, only_plugin=plan.plugin_id)
        if view.plugins and view.plugins[0].status not in ("inactive", "masked"):
            return view.plugins[0].bindings, view
    return op.get("config_snapshot", {}).get("bindings", {}), None


def _scope_tools(config: Path, state: PluginState, key: str) -> ExtensionTools:
    """Check active tools and those the directory can recover by reauthorizing."""
    view = resolve_scope_view(config, state, key, bindings_only=True)
    tools = active_tools(view, include_workflows=True)
    for item in view.plugins:
        if item.status != "blocked":
            continue
        # Only directory inheritance can be blocked. Preview the effective graph,
        # including inherited tools even if this directory has only opt-outs.
        try:
            renewal = plan_enable(config, item.plugin_id, scope="workdir", primary_cwd=state.scopes[key].primary_cwd)
        except PluginError:
            # An unrelated plugin that cannot be reauthorized has no confirmed tool names.
            continue
        graph, _ = planned_bindings(config, renewal, state)
        tools[item.plugin_id] = declared_tools(graph, include_workflows=True)
    return tools


@dataclass(frozen=True)
class ProfileToolSnapshot:
    generation: str
    revision: int
    scopes: list[tuple[str, ExtensionTools]]


def profile_extension_tools(cwd: Path, cached: ProfileToolSnapshot | None = None) -> ProfileToolSnapshot:
    """Reuse the off-thread check only if no plugin writer committed while waiting for the profile lock."""
    config = get_platform().config_dir
    state = load_state(config)
    generation = state.generation if state.persisted else ""
    if cached and (cached.generation, cached.revision) == (generation, state.revision):
        return cached
    keys = _extension_scopes(state)
    if not keys:
        return ProfileToolSnapshot(generation, state.revision, [])
    current = state.resolve_scope("workdir", cwd).scope_key
    # An unregistered directory inherits the exact global graph. Verify it once
    # and still check both session-specific and global tool reservations.
    inherits_all = current not in state.scopes
    if USER_SCOPE_KEY in keys and not inherits_all and current not in keys:
        keys.append(current)
    scopes = []
    for key in keys:
        other = "" if key == current else state.scopes[key].primary_cwd or "--scope user"
        tools = _scope_tools(config, state, key)
        if any(tools.values()):
            scopes.append((other, tools))
            if key == USER_SCOPE_KEY and inherits_all:
                scopes.append(("", tools))
    return ProfileToolSnapshot(generation, state.revision, scopes)


def profile_tool_conflicts(
    scopes: list[tuple[str, ExtensionTools]],
    registry: AgentProfileRegistry,
    profiles: list[AgentProfile],
    context: ToolContext | None,
) -> list[str]:
    """Check the entire staged profile graph, including changed child aliases and inherited models."""
    from copy import deepcopy

    staged = deepcopy(registry)
    for profile in profiles:
        staged.register(profile)
    context = context or ToolContext()
    fixed = context.without_session()
    added = set()
    for other, tools in scopes:
        session = fixed if other else context
        after = tool_conflicts(tools, session, agents=staged)
        if after:
            for name, tool in after - tool_conflicts(tools, session, agents=registry):
                label = f"{name.removeprefix('chat:')} · {tool}"
                added.add(f"{label} ({other})" if other else label)
    return sorted(added)


def bound_plugins(
    config: Path,
    name: str,
    profile_id: str,
    *,
    identity_changed: bool,
    loses_chat: bool = False,
    removed_children: set[str] | None = None,
) -> list[tuple[str, str]]:
    """Match both names and IDs. A child mount also depends on the parent identity."""
    state = load_state(config)

    def depends_on_profile(mount: dict[str, Any]) -> bool:
        if mount.get("status") == "stale":
            return False
        role, _, consumer = mount["consumer"].partition(":")
        parent, _, child = consumer.partition("/sub_agents:")
        if parent == name and mount["parent"] == profile_id:
            return (
                identity_changed
                or (loses_chat and role == "chat")
                or (removed_children is not None and child in removed_children)
            )
        return identity_changed and child == name and mount["profile"] == profile_id

    bindings = []
    for key, records in state.activations.items():
        scope = state.scopes[key]
        for pid, activation in records.items():
            if pid not in state.installations.get(key, {}) and pid not in state.installations.get(USER_SCOPE_KEY, {}):
                continue
            if not any(depends_on_profile(mount) for mount in activation.choices.mounts.values()):
                continue
            label = f"{pid}  ·  {scope.primary_cwd or '--scope user'}"
            command = "" if state.scope_is_live(scope) else f"{APP_COMMAND} plugin uninstall {pid} --scope-id {key}"
            bindings.append((label, command))
    return sorted(bindings)


def _dependent_commands(config: Path, state: PluginState, view: ResolvedPluginView) -> dict[str, list[tuple[str, str]]]:
    """A dependent pins the provider's exact activation, including its scope and generation."""
    commands: dict[str, list[tuple[str, str]]] = {}

    def collect(current: ResolvedPluginView) -> None:
        key = current.execution_scope
        scope = "user" if key == USER_SCOPE_KEY else "workdir"
        local = {p.plugin_id for p in current.plugins if p.installation.scope_key == key}
        reconfirmed: set[str] = set()
        # Each pin set includes all transitive providers, so each prerequisite
        # has strictly fewer pins than any plugin that depends on it.
        for plugin in sorted(current.plugins, key=lambda p: len(p.bindings.get("providers", {}))):
            if plugin.status != "active" or (current is not view and plugin.auth_scope != key):
                continue
            for pid, pin in plugin.bindings.get("providers", {}).items():
                if current is not view:
                    if pid in local:
                        continue
                    # A directory grant on the global provider goes stale before its consumers.
                    if pin["authorization"]["scope"] == key and pid not in reconfirmed:
                        commands.setdefault(pid, []).append(
                            (
                                key,
                                f"{state.scopes[key].primary_cwd} · {APP_COMMAND} plugin enable {pid} --scope workdir",
                            )
                        )
                        reconfirmed.add(pid)
                users = sorted(
                    {m["consumer"].removeprefix("chat:") for m in plugin.bindings.get("mounts", {}).values()}
                )
                command = f"{APP_COMMAND} plugin enable {plugin.plugin_id} --scope {scope}"
                if users:
                    command = f"{', '.join(users)} → {command}"
                if current is not view:
                    command = f"{state.scopes[key].primary_cwd} · {command}"
                commands.setdefault(pid, []).append((key, command))

    collect(view)
    if view.execution_scope == USER_SCOPE_KEY and any(p.manifest and p.manifest.public for p in view.plugins):
        for key, records in state.activations.items():
            if key == USER_SCOPE_KEY or not any(a.enabled and a.has_bindings for a in records.values()):
                continue
            if state.scope_is_live(state.scopes[key]):
                collect(resolve_scope_view(config, state, key, bindings_only=True))
    return commands


@dataclass(frozen=True, slots=True)
class _MountAction:
    status: MountStatus
    edit: BindingEdit | None = None
    problem: str = ""
    reset: BindingEdit | None = None


def _mount_action(
    listing: ExtensionListing,
    current: EffectivePluginStatus,
    manifest: PluginManifest,
    inst: InstallationRecord,
    target: InstallationRecord,
    local: ActivationRecord | None,
    parent: ActivationRecord | None,
    ref: str,
    local_id: str,
    parent_id: str,
    *,
    checked: bool,
    can_clear: bool,
) -> _MountAction:
    """Classify one attachment. Preserve cleanup actions even if the agent cannot run."""
    component = manifest.components.get(ref)
    problem = (component_support_problem(manifest, component) or "") if component else ""
    agent_blocked = bool(listing.blockers or listing.conflicts)
    if inst != target:
        return _MountAction("blocked" if agent_blocked else "global_only", problem=problem)

    pid = current.plugin_id
    inherited = target.scope_key != listing.key
    same_origin = not local or local.inherited_origin in (None, target.origin.canonical)
    if inherited and local and not local.is_empty and not same_origin:
        return _MountAction("source_changed", problem=f"{APP_COMMAND} plugin uninstall {pid} --scope workdir")

    choices = local.choices if local else Choices()
    blocked = inst == current.installation and current.status in ("blocked", "corrupted")
    reconfirm = inst == current.installation and reauthorization_reason(current, parent)
    # The planner permits clearing the last override without renewing a stale grant.
    last_override = can_clear and local_id and choices == Choices(mounts={local_id: choices.mounts[local_id]})
    stale = component is None or (
        local_id and (component.unsupported or choices.mounts[local_id].get("status") == "stale")
    )
    if local and local_id and (not local.enabled or (inherited and not parent and last_override)):
        status: MountStatus = "inactive" if inherited and not parent else "disabled"
        return _MountAction("stale" if stale else status, BindingEdit(detach=(local_id,)), problem)
    # A hidden mount can outlive its global binding. Keep the option to
    # follow the default even when there is also a local enable button.
    reset = None
    if inherited and choices.hidden and not parent_id and not local_id:
        mid, _ = mount_record(
            pid, inst.origin.canonical, listing.consumer, "extensions", ref, listing.profile_id, listing.profile_id
        )
        if mid in choices.hidden:
            reset = BindingEdit(unhide=(mid,))
    if inherited and not parent:
        # With the global plugin off, a stale override can only be cleared in full.
        last_hide = can_clear and reset and choices == Choices(hidden=reset.unhide)
        if blocked and not last_hide:
            return _MountAction("blocked", problem=" ".join(d.message for d in current.diagnostics))
        return _MountAction("needs_global", problem=problem, reset=reset)

    if not (local and local.masked):
        if not local_id and parent_id and parent and parent.choices.mounts[parent_id].get("status") == "stale":
            return _MountAction("stale_global", problem=problem)
        if reconfirm and can_clear and parent_id and choices == Choices(hidden=(parent_id,)):
            return _MountAction("blocked" if agent_blocked else "effective", BindingEdit(unhide=(parent_id,)), problem)
        if stale and (not reconfirm or (last_override and not parent_id)):
            return _MountAction(
                "stale", _toggle_edit(listing.consumer, ref, local_id, parent_id, choices.hidden), problem
            )
        if reconfirm and not stale and not problem:
            # Reauthorization covers the entire plugin, even for an agent with no local mount.
            return _MountAction("reconfirm", reset=BindingEdit(detach=(local_id,)) if last_override else None)

    if local and (local.masked or (local.has_dormant_selection and not parent_id)):
        configure = f"{APP_COMMAND} plugin configure {pid} --scope {listing.scope}"
        if parent_id and parent_id in choices.hidden:
            return _MountAction("needs_attachment", problem=f"{configure} --unhide-binding {parent_id}")
        # A masked directory can have hidden every inherited attachment.
        selection = parent if parent and not local.has_local_selection else local
        mounts = choices.effective_mounts(parent.choices) if parent else choices.mounts
        roots = selection.selected_roots
        if not parent and not selection.explicit_empty_selection and not roots:
            roots = manifest.default_enabled_roots()
        if not (mounts or roots or manifest.public or problem):
            name = listing.consumer.removeprefix("chat:")
            join = join_windows_command_line if get_platform().is_windows else shlex.join
            consumer = listing.consumer if name.startswith("-") else name
            args = join(["--consumer", consumer, "--attach", f"extensions={ref}"])
            return _MountAction("needs_attachment", problem=f"{configure} {args}")
        return _MountAction("disabled", problem=problem)
    edit = None if problem else _toggle_edit(listing.consumer, ref, local_id, parent_id, choices.hidden)
    if blocked:
        details = " ".join(d.message for d in current.diagnostics) or problem
        if current.status == "blocked":
            return _MountAction("blocked", problem=details)
        # A missing input can invalidate the graph. Keep only the owning
        # scope's removal action, including hiding a matching global mount.
        cleanup = edit if current.auth_scope == listing.key and edit and (edit.detach or edit.hide) else None
        return _MountAction("corrupted", cleanup, details)

    if edit and local_id and not checked:
        return _MountAction("inactive", edit, problem)
    if agent_blocked:
        return _MountAction("blocked", None if edit and (edit.attach or edit.unhide) else edit, problem)
    return _MountAction("effective", edit, problem, reset=reset)


def list_extension_mounts(
    config: Path, cwd: Path, scope: ScopeKind, name: str, profile_id: str, *, context: ToolContext | None = None
) -> ExtensionListing:
    """Read verified declarations, including packages with no active roots or grants."""
    state = load_state(config)
    key = state.resolve_scope(scope, cwd if scope == "workdir" else None).scope_key
    consumer = consumer_name(name)
    view = resolve_scope_view(config, state, key, include_manifests=True)
    context = context or ToolContext()
    tools = active_tools(view, include_workflows=True)
    blockers, conflicts = agent_issues(view, consumer, profile_id, tools, context)
    listing = ExtensionListing(
        scope,
        key,
        state.generation,
        state.revision,
        consumer,
        profile_id,
        bool(state.installations.get(USER_SCOPE_KEY)),
        [],
        [],
        blockers,
        tools,
        conflicts,
        context,
    )
    active, children = active_extensions(view, consumer, profile_id)
    dependents = _dependent_commands(config, state, view)
    for current in view.plugins:
        pid = current.plugin_id
        # Configure always edits the local install if present. A dormant copy can
        # coexist with a different global version that still supplies the tools.
        target = state.installations.get(key, {}).get(pid, current.installation)
        local = state.activations.get(key, {}).get(pid)
        choices = local.choices if local else Choices()
        parent = state.activations.get(USER_SCOPE_KEY, {}).get(pid) if target.scope_key != key else None
        parent_active = bool(parent and parent.enabled and not parent.masked)
        inherited = parent.choices if parent_active and parent else Choices()
        local_ids = agent_extension_mounts(choices.mounts, consumer, profile_id)
        parent_ids = agent_extension_mounts(inherited.mounts, consumer, profile_id)
        mounts = current.bindings.get("mounts", {}) if current.status == "active" else {}
        installations = [target]
        replaced = ()
        if target != current.installation and current.status == "active":
            # Enabling a directory copy replaces the entire global selection here.
            replaced = (
                *(f"/{pid}:{ref}" if ref.startswith("shortcut/") else ref for ref in current.active_roots),
                *(
                    f"{m['consumer'].removeprefix('chat:')} → {m['ref']}"
                    for m in mounts.values()
                    if m.get("status") != "stale"
                ),
            )
        if target != current.installation:
            installations.append(current.installation)
        for inst in installations:
            effective = inst == current.installation
            manifest = current.manifest if effective else None
            try:
                if manifest is None:
                    manifest = installed_manifest(config, inst)
                manifest.check_host_features()
                # Match plan_configure: a directory provider still needs its own authorization.
                can_clear = bool(
                    local
                    and not local.settings_overrides
                    and not local.has_local_selection
                    and not (
                        parent
                        and current.status == "blocked"
                        and needs_workdir_grant(state, PluginStore(config), key, parent)
                    )
                )
            except (PluginError, OSError, ValueError) as exc:
                listing.problems.append(f"{pid} · {exc}")
                continue
            refs = {ref for ref, comp in manifest.components.items() if comp.kind == "extension"}
            if inst == target:
                # An update may have removed the component. Its saved binding
                # still blocks the consumer until the user removes it.
                refs.update(local_ids)
                refs.update(ref for ref, mid in parent_ids.items() if mid not in choices.hidden)
            for ref in sorted(refs):
                component = manifest.components.get(ref)
                checked = effective and (pid, ref) in active
                action = _mount_action(
                    listing,
                    current,
                    manifest,
                    inst,
                    target,
                    local,
                    parent if parent_active else None,
                    ref,
                    local_ids.get(ref, ""),
                    parent_ids.get(ref, ""),
                    checked=checked,
                    can_clear=can_clear,
                )
                title = manifest.name or pid
                if len(refs) > 1 or not component:
                    title = f"{title} / {ref.removeprefix('extension/')}"
                shortcuts = [
                    cmd
                    for cmd in manifest.components.values()
                    if cmd.kind == "shortcut"
                    and cmd.text is not None
                    and any(use["ref"] == ref and not use.get("as") for use in cmd.raw.get("uses", ()))
                ]
                description = next(
                    (cmd.text.description for cmd in shortcuts if cmd.text and cmd.text.description),
                    manifest.description,
                )
                listing.rows.append(
                    ExtensionMount(
                        pid,
                        manifest.name or pid,
                        title,
                        description,
                        tuple(
                            f"/{pid}:{cmd.component_id}"
                            for cmd in shortcuts
                            if effective and cmd.component_id in current.active_roots
                        ),
                        (component.exports or {}) if component else {},
                        bool(component and component.raw.get("uses_model")),
                        inst.display_version,
                        ref,
                        installed_globally=inst.scope_key == USER_SCOPE_KEY,
                        checked=checked,
                        edit=action.edit,
                        reset=action.reset,
                        load_issue=extension_load_issue(inst, ref),
                        child_users=tuple(children.get((pid, ref), ())) if effective else (),
                        problem=action.problem,
                        status=action.status,
                        replaces=replaced if not effective else (),
                        dependents=tuple(dependents.get(pid, ()))
                        if action.status not in ("inactive", "disabled")
                        else (),
                        previous_version=current.installation.display_version
                        if not effective and current.status == "active"
                        else "",
                    )
                )
    return listing


def _retained_tools(
    manifest: PluginManifest, mounts: dict[str, dict[str, str]], parent: ActivationRecord, override: ActivationRecord
) -> list[ToolClaim]:
    """Resolve the direct attachments that will return when the global plugin is reenabled."""
    # Renewal drops overrides made obsolete by an update and reports them in its own plan.
    settings = compute_effective_settings(
        manifest, parent.settings_overrides, compatible_settings(override, manifest, [])
    )
    proposed: list[ToolClaim] = []
    # Match plan_enable after a same-source reinstall, including unsupported endpoints.
    unavailable = set(unavailable_mounts(manifest, mounts))
    for mid, binding in mounts.items():
        if mid in unavailable or binding.get("status") == "stale":
            continue
        ref = binding["ref"]
        component = manifest.components[ref]
        if binding["slot"] == "mcp" and (server := component.profile):
            # An unset binding has no known prefix yet. An empty prefix uses the server default.
            source = manifest.bindings.get(ref, {}).get("tool_name_prefix")
            prefix = settings.get(source["setting"]) if source else server.get("tool_name_prefix") or ""
            proposed.extend(mcp_claims(binding["consumer"], server, prefix))
        else:
            names = (component.exports or {}).get("tools", ())
            proposed.extend((binding["consumer"], name) for name in names)
    return proposed


def _global_tool_checks(
    config: Path,
    cwd: Path,
    state: PluginState,
    listing: ExtensionListing,
    row: ExtensionMount,
    graph: dict[str, Any],
    updated: ExtensionTools,
    manifest: PluginManifest | None,
) -> list[tuple[ExtensionTools, ToolContext, ExtensionTools, str]]:
    """Collect global and inheriting directory checks for both preview and confirmation."""
    from chrys.service.tools.builtins.web.hosted import HOSTED_WEB_TOOL_NAMES

    global_context = listing.context.without_session()
    checks = [(updated, global_context, listing.tools, "")]
    added = set(updated[row.plugin]).difference(listing.tools.get(row.plugin, ()))
    mount = agent_extension_mounts(graph.get("mounts", {}), listing.consumer, listing.profile_id).get(row.component)

    def inherits_mount(key: str) -> bool:
        if not overrides_user_activation(state, key, row.plugin):
            return True
        # Hiding the last mount deactivates the directory, but it can still
        # inherit a different mount on reauthorization.
        override = state.activations[key][row.plugin]
        return (
            not override.masked
            and row.plugin not in state.installations.get(key, {})
            and mount is not None
            and mount not in override.choices.hidden
            and mount not in override.choices.mounts
        )

    parent = state.activations.get(USER_SCOPE_KEY, {}).get(row.plugin)
    current = ""
    session = listing.context
    if manifest or session.mcp_tools or any(name in HOSTED_WEB_TOOL_NAMES for _, name in added):
        current = state.resolve_scope("workdir", cwd).scope_key
        if session.mcp_tools:
            # The global graph omits servers mounted only in this directory.
            view = resolve_scope_view(config, state, current, bindings_only=True)
            session = replace(session, directory_tools=session.connected_plugin_tools(active_tools(view)))
        if inherits_mount(current):
            checks.append((updated, session, listing.tools, ""))

    # Directory grants are protected by the plan revision. Only the profiles
    # need to be re-read at confirmation.
    for key in _extension_scopes(state) if added or manifest else ():
        if key == USER_SCOPE_KEY:
            continue
        override = state.activations.get(key, {}).get(row.plugin)
        if (
            manifest
            and parent
            and override
            and override.enabled
            and row.plugin not in state.installations.get(key, {})
            and override.inherited_origin == state.installations[USER_SCOPE_KEY][row.plugin].origin.canonical
        ):
            # plan_enable cannot see the new global activation yet. Merge by mount ID
            # just as renewal will, including retained extensions for other agents.
            mounts = override.choices.effective_mounts(Choices(mounts=graph["mounts"]))
            proposed = _retained_tools(manifest, mounts, parent, override)
            local = _scope_tools(config, state, key)
            context = session if key == current else global_context
            checks.append((local | {row.plugin: proposed}, context, local, state.scopes[key].primary_cwd))
        elif added and inherits_mount(key):
            local = _scope_tools(config, state, key)
            if conflicts := added.intersection(pair for names in local.values() for pair in names):
                raise ToolNameConflict(f"{_tool_labels(conflicts)} ({state.scopes[key].primary_cwd})")
    return checks


def _affected_agents(plugin: str, mounts: dict[str, dict[str, str]], roots: tuple[str, ...] | list[str]) -> list[str]:
    if any(ref.startswith("hook/") for ref in roots):
        return ["*"]
    agents = {m["consumer"] for m in mounts.values() if m.get("status") != "stale"}
    agents.update(consumer_name(f"{plugin}:{ref}") for ref in roots if ref.startswith("agent/"))
    return sorted(agents)


def preview_extension_mount(
    config: Path, cwd: Path, listing: ExtensionListing, row: ExtensionMount
) -> tuple[Preview, EffectivePluginStatus | None]:
    """Keep the scope, saved consumer and plugin revision the user saw."""
    if (row.edit is None and row.status != "reconfirm") or not listing.profile_id:
        raise ValueError("This attachment cannot be edited.")
    state = load_state(config)
    if (state.generation, state.revision) != (listing.generation, listing.revision):
        raise ValueError("Plugin configuration changed. Review the refreshed list.")
    if row.status == "reconfirm":
        plan = plan_enable(config, row.plugin, scope="workdir", primary_cwd=cwd)
    else:
        plan = plan_configure(
            config,
            row.plugin,
            scope=listing.scope,
            primary_cwd=cwd if listing.scope == "workdir" else None,
            bindings=row.edit,
        )
    target = native_consumers().get(listing.consumer)
    if (
        (plan.target_scope, plan.state_generation, plan.state_revision)
        != (listing.key, listing.generation, listing.revision)
        or not target
        or target["profile"] != listing.profile_id
        or target["parent"] != listing.profile_id
    ):
        raise ValueError("Plugin or agent configuration changed. Review the refreshed list.")
    # A plan replaces this plugin's entire binding graph, including on a return to global defaults.
    # Let users remove conflicting bindings even when another conflict remains.
    graph, restored_view = planned_bindings(config, plan, state)
    restored = restored_view.plugins[0] if restored_view else None
    updated = listing.tools | {row.plugin: declared_tools(graph, include_workflows=True)}
    manifest = None
    if listing.scope == "user":
        parent = state.activations.get(USER_SCOPE_KEY, {}).get(row.plugin)
        if parent and not parent.enabled and row.edit and row.edit.attach:
            manifest = installed_manifest(config, state.installations[USER_SCOPE_KEY][row.plugin])
        checks = _global_tool_checks(config, cwd, state, listing, row, graph, updated, manifest)
    else:
        checks = [(updated, listing.context, listing.tools, "")]

    profiles = None
    if any(consumer.startswith(f"chat:{row.plugin}:") for consumer, _ in updated[row.plugin]):
        from chrys.service.plugins.runtime import catalog_from_view, preview_agent_profiles

        if restored_view:
            profiles = catalog_from_view(restored_view)
        elif row.status == "reconfirm":
            from chrys.service.plugins.composition import verify_graph

            installation = state.installations[USER_SCOPE_KEY][row.plugin]
            package = installed_manifest(config, installation)
            providers = verify_graph(package, state, PluginStore(config), listing.key, graph)
            profiles = preview_agent_profiles(graph, listing.key, package, installation.origin.canonical, providers)

    def check_tools() -> set[ToolClaim]:
        warnings: set[ToolClaim] = set()
        for proposed_tools, context, previous, directory in checks:
            if conflicts := tool_conflicts(
                proposed_tools, context, previous, profiles=profiles, workflow_warnings=warnings
            ):
                location = f" ({directory})" if directory else ""
                raise ToolNameConflict(_tool_labels(conflicts) + location)
        return warnings

    def check_agents() -> None:
        # The local plan may be empty while the resumed global graph binds other agents.
        # Re-read those identities under the same profile lock as the commit.
        if native_consumers().get(listing.consumer) != target:
            raise ValueError("Agent configuration changed. Review the refreshed list.")
        if restored:
            _, fresh_view = planned_bindings(config, plan, state)
            fresh = fresh_view.plugins[0] if fresh_view else None
            if not fresh or (fresh.status, fresh.bindings) != (restored.status, restored.bindings):
                raise ValueError("Global bindings changed. Review the refreshed list.")
        check_tools()

    workflow_warnings = check_tools()
    reauthorization = {}
    provider_overrides = {}
    if listing.scope == "user":
        origin = state.installations[USER_SCOPE_KEY][row.plugin].origin.canonical
        for diagnostic in plan.diagnostics:
            if diagnostic.code != "workdir_reconfirmation_required":
                continue
            key = diagnostic.scope
            local_activation = state.activations.get(key, {}).get(row.plugin)
            if not local_activation or not local_activation.enabled:
                continue
            directory = state.scopes[key]
            if local_activation.inherited_origin != origin or not state.scope_is_live(directory):
                # Keep the plan warning, but don't promise a Reauthorize action here.
                continue
            mounts = local_activation.choices.effective_mounts(Choices(mounts=graph.get("mounts", {})))
            agents = _affected_agents(row.plugin, mounts, local_activation.selected_roots)
            if agents:
                if manifest is None:
                    manifest = installed_manifest(config, state.installations[USER_SCOPE_KEY][row.plugin])
                missing = sorted({mounts[mid]["ref"] for mid in unavailable_mounts(manifest, mounts)})
                reauthorization[key] = (directory.primary_cwd, agents, missing)
        # A new global binding can inherit a different provider even in a directory
        # that has never issued a grant for this plugin.
        if plan.operation and row.edit and row.edit.attach and (providers := graph.get("providers")):
            agents = _affected_agents(row.plugin, graph["mounts"], plan.operation["selected_roots"])
            for key, directory in state.scopes.items():
                if key == USER_SCOPE_KEY or overrides_user_activation(state, key, row.plugin):
                    continue
                local = sorted(pid for pid in providers if overrides_user_activation(state, key, pid))
                if local and state.scope_is_live(directory):
                    provider_overrides[directory.primary_cwd] = (agents, local)
    return Preview(
        cwd,
        plan,
        plan.to_dict(),
        check_agents=check_agents,
        reauthorization=reauthorization,
        provider_overrides=provider_overrides,
        workflow_warnings=_tool_labels(workflow_warnings),
    ), restored


def _tool_labels(conflicts: set[ToolClaim]) -> str:
    return ", ".join(sorted(f"{who.removeprefix('chat:')} · {tool}" for who, tool in conflicts))
