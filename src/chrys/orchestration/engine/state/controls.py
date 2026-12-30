# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Engine-internal profile, settings, workspace, and approval controls."""

from __future__ import annotations

import asyncio
import copy
import dataclasses
import functools
import logging
from collections.abc import Awaitable, Callable, Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any

from chrys.foundation import guard
from chrys.foundation.config.context import EvalContext
from chrys.foundation.config.errors import RELOAD_SESSION_CHANGED, ConfigError, ConfigValueError
from chrys.foundation.config.process_settings import reattribute_command_line, route_restart_settings
from chrys.foundation.config.runtime_pointer import ModelFileChange, get_model_pointer
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings, SettingsHandle, load_settings
from chrys.foundation.config.spec import Apply, SettingOrigin, Source, specs_by_field
from chrys.foundation.config.warnings import settings_warning_events
from chrys.foundation.errors import clean_error_message
from chrys.foundation.events.types import (
    AgentProfileSwitch,
    ApprovalDefaultWrite,
    ApprovalModeResult,
    Error,
    ModelProfileSwitched,
    ProfileSwitched,
    SessionOnlySwitch,
    SessionRestore,
    SetApprovalMode,
    SetModelProfile,
    SettingsReload,
    SettingsReloaded,
    Warning,
    WorkspaceChange,
    WorkspaceOperation,
    WorkspaceUpdated,
)
from chrys.foundation.i18n import DisplayPath, DisplaySequence, MessageRef, msg
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.workspace import Workspace, same_directory
from chrys.foundation.platform import safe_getcwd
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.foundation.sandbox.selection import SANDBOX_KEYS
from chrys.foundation.util.abandonable import run_abandonable
from chrys.foundation.util.once_close import finish_close
from chrys.orchestration.engine.reload_resources import (
    ReloadResources,
    hook_trust_failure,
    hooks_kept_report,
    mcp_refresh_report,
)
from chrys.orchestration.engine.state.active_session import session_pin_overrides
from chrys.orchestration.engine.state.lifecycle_permits import RebuildControlToken, RebuildPermit, RebuildPermitDenied
from chrys.orchestration.engine.transitions import (
    transition_committed,
    transition_complete,
    transition_exception,
    transition_workspace_update,
)
from chrys.orchestration.engine.workspaces import (
    LEAVE_MEMBERSHIP_WRITE_FAILED,
    LeaveConfirmationRequired,
    MembershipWrite,
    StaleWorkspacePlan,
    WorkspacePlan,
    stoppable_workspace_change,
    workspace_error_display,
    workspace_left_warning,
    workspace_updated_event,
)
from chrys.orchestration.session_hooks import read_hooks_strict
from chrys.service.approval.policy import ApprovalMode
from chrys.service.profiles.agents.registry import (
    is_managed_agent_name,
    is_managed_agent_selector,
    resolve_launch_profile,
)
from chrys.service.profiles.models.resolver import (
    active_model_profile_fields,
    is_managed_model_id,
    is_private_model,
    model_for_agent,
    resolve_for_agent,
    resolve_selectable_profile,
    selectable_profile_by_id,
)
from chrys.service.profiles.models.schema import is_model_profile_selectable
from chrys.service.profiles.reload import ProfileReload
from chrys.service.workspaces.paths import MissingWorkspacePrimary
from chrys.service.workspaces.registry import RegistrySnapshot, WorkspaceRegistryError

if TYPE_CHECKING:
    from chrys.foundation.events.bus import EventBus
    from chrys.orchestration.engine.session_lifecycle import SessionLifecycle
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.orchestration.engine.state.lifecycle_permits import LifecyclePermits
    from chrys.orchestration.workflows.coordinator import WorkflowCoordinator
    from chrys.service.mutations.workspace_changes import WorkspaceChangeTracker
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile


logger = logging.getLogger(__name__)

_PREJUDGE_UNAVAILABLE = msg(
    "controls.prejudge_unavailable",
    fallback="Structured Pre-Judge is disabled. Check the YAML at {path} and the parser installation, then restart iCode.",
)

_RELOAD_DONE = msg(
    "controls.reload_done",
    fallback="Reloaded settings, profiles, memory, skills, hooks, MCP servers, themes and prompt shortcuts.",
)
_RELOAD_SETTINGS_ONLY = msg("controls.reload_settings_only", fallback="Reloaded settings. No agent is active.")
_RELOAD_UNKNOWN_THEME = msg("controls.reload_unknown_theme", fallback="Theme '{theme}' is unavailable in this session.")
_RELOAD_NEXT_LAUNCH = msg("controls.reload_next_launch", fallback="Applies next launch: {keys}")
_RELOAD_KEPT = msg(
    "controls.reload_kept_model",
    fallback="Kept the current model: '{model}' is unavailable. Check the model profile file and run /reload again.",
)
_PROFILE_FALLBACK = msg(
    "controls.reload_agent_fallback", fallback="Agent '{old}' is no longer available. Using '{new}'."
)
_PROFILE_RENAMED = msg("controls.reload_agent_renamed", fallback="Agent '{old}' is now named '{new}'.")
_NO_AGENT = msg("controls.reload_no_agent", fallback="No main agent is available. Kept the previous runtime.")
_MODEL_FALLBACK = msg(
    "controls.reload_model_fallback", fallback="Model '{old}' is no longer selectable. Using '{new}' as the default."
)
_UNAVAILABLE_CHILD = msg(
    "controls.reload_unavailable_child",
    fallback="Agent '{parent}' references '{child}'. Its tool '{tool}' is unavailable.",
)
_MISSING_BOUND_MODEL = msg(
    "controls.reload_missing_bound_model",
    fallback="Agent '{agent}' references missing model '{missing}'. Using '{actual}'.",
)
# What a caller's model pin puts into every load (``session_pin_overrides``).
_MODEL_PIN_KEYS = frozenset({"model_profile", "model_profile_override", "model_profile_override_sub_agents"})

_SESSION_MODEL_REMOVED = msg(
    "controls.reload_session_model_removed",
    fallback="Session model '{model}' is no longer selectable. The session now uses its default model.",
)
_RELOAD_CHANGED = msg("controls.reload_applied", fallback="Applied: {keys}")
_RELOAD_SHADOWED = msg("controls.reload_shadowed", fallback="Overridden by a higher-priority choice: {keys}")

_RELOAD_BUSY = msg("controls.reload_busy", fallback="Reload when the current turn or workflow finishes.")
_RELOAD_LOADING = msg(
    "controls.reload_loading", fallback="Wait for the agent to finish loading, then run /reload again."
)
_RELOAD_SUPERSEDED = msg(
    "controls.reload_superseded", fallback="A newer agent load took precedence. Run /reload again."
)
_RELOAD_SHUTDOWN = msg("controls.reload_shutdown", fallback="Settings cannot reload during shutdown.")
_RELOAD_UNAVAILABLE = msg("controls.reload_unavailable_model", fallback="Model profile is unavailable: {model}")
_RELOAD_DENIALS = {
    "busy": _RELOAD_BUSY,
    "load_active": _RELOAD_LOADING,
    "not_ready": _RELOAD_LOADING,
    "session_changed": RELOAD_SESSION_CHANGED,
    "superseded": _RELOAD_SUPERSEDED,
    "shutdown": _RELOAD_SHUTDOWN,
}

# These settings only decide what the next launch starts with.
_NEXT_LAUNCH_KEYS = {"agent.default_profile", "approval.default_mode"}

_CONTROLS_NO_REGISTRY = msg(
    "controls.no_registry",
    fallback="No profile registry configured — cannot switch profiles",
)
_CONTROLS_PROFILE_NOT_FOUND = msg(
    "controls.profile_not_found",
    fallback="Profile '{profile_name}' not found",
)
_CONTROLS_MODEL_PROFILE_NOT_FOUND = msg(
    "controls.model_profile_not_found",
    fallback="Model profile '{profile_id}' not found",
)
_CONTROLS_MODEL_SWITCH_NOT_READY = msg(
    "controls.model_switch_not_ready",
    fallback="No active agent — cannot switch model",
)
_CONTROLS_WORKSPACE_SWITCH_NOT_READY = msg(
    "controls.workspace_switch_not_ready",
    fallback="No active agent — cannot change the working directory or workspace",
)
_CONTROLS_WORKSPACE_MISSING = msg(
    "controls.workspace_missing",
    fallback="Cannot change the working directory: {path} does not exist.",
)
_WORKSPACE_CHANGE_FAILED = msg(
    "controls.workspace_change_failed", fallback="Could not change the working directory or workspace: {detail}"
)
_WORKSPACE_CHANGE_CANCELLED = msg(
    "controls.workspace_change_cancelled", fallback="Changing the working directory or workspace was cancelled."
)
_WORKSPACE_SESSION_CHANGED = msg("controls.workspace_session_changed", fallback="The active session changed.")
_SANDBOX_CONFLICT = msg(
    "controls.sandbox_conflict",
    fallback="Sandbox settings conflict. Check sandbox.backend, sandbox.enabled and sandbox.files.enabled before restarting.",
)
_CONTROLS_SETTINGS_RESTART_REQUIRED = msg(
    "controls.settings_restart_required",
    fallback="Restart to apply these settings: {keys}.",
)


def _denial_allows_already_satisfied_success(denied: RebuildPermitDenied) -> bool:
    """Return whether a denial can be converted to an already-satisfied success."""
    return denied.reason == "superseded"


def _workspace_primary_matches(workspace: Workspace | None, primary_cwd: str) -> bool:
    """Return whether *primary_cwd* names the live workspace primary cwd."""
    if workspace is None:
        return False
    if workspace.primary_cwd == primary_cwd:
        return True
    return workspace.primary_cwd == Workspace.from_cwd(primary_cwd).primary_cwd


async def _save_approval_default(
    writer: Callable[[str], Awaitable[ApprovalDefaultWrite]], mode: str
) -> ApprovalDefaultWrite:
    try:
        return await writer(mode)
    except asyncio.CancelledError:
        # A cancelled writer receipt does not cancel the already applied command.
        owner = asyncio.current_task()
        if owner is not None and owner.cancelling():
            raise
        logger.warning("Approval default write was cancelled")
    except Exception:
        logger.exception("Failed to save approval default")
    return ApprovalDefaultWrite(saved=False)


class RuntimeControls:
    """Applies profile, model, settings, workspace, and approval changes."""

    def __init__(
        self,
        *,
        session: ActiveSession,
        current: CurrentAgent,
        permits: LifecyclePermits,
        lifecycle: SessionLifecycle,
        bus: EventBus,
        settings_handle: SettingsHandle,
        agent_registry: AgentProfileRegistry | None,
        model_registry: ModelProfileRegistry | None,
        workspace_change_tracker: WorkspaceChangeTracker,
        workflows: WorkflowCoordinator,
    ) -> None:
        self._session = session
        self._current = current
        self._permits = permits
        self._lifecycle = lifecycle
        self._bus = bus
        self._settings_handle = settings_handle
        self._launch_defaults = {
            "default_agent": settings_handle.base.settings.default_agent,
            "default_approval_mode": settings_handle.base.settings.default_approval_mode,
        }
        self._agent_registry = agent_registry
        self._model_registry = model_registry
        self._workspace_change_tracker = workspace_change_tracker
        self._workflows = workflows

    def current_profile_snapshot(self) -> ProfileSwitched:
        """Build a no-op ``ProfileSwitched`` reflecting the live runtime.

        A frontend reselecting the already-active agent performs no backend
        switch and emits no event, so callers that still owe the client the
        standard runtime envelope read it here instead of fabricating blank
        fields. ``from``/``to`` are identical because nothing changed. Field
        sourcing mirrors the real switch event so the two cannot drift.
        """
        profile = self._session.agent_profile
        name = profile.name if profile else ""
        display = (profile.display_name or profile.name) if profile else ""
        messages = (
            self._current.loaded.bindings.backend.history_state.get("messages", [])
            if self._current.loaded is not None
            else []
        )
        return ProfileSwitched(
            from_profile=name,
            to_profile=name,
            from_display_name=display,
            to_display_name=display,
            message_count=len(messages),
            model_profile_id=self._current.manifest.active_profile.id if self._current.manifest.active_profile else "",
            max_context_tokens=self._current.manifest.active_profile.max_context_tokens
            if self._current.manifest.active_profile
            else 0,
            session_id=self._session.session_id,
            tool_names=list(self._current.manifest.tool_names),
            skill_names=list(self._current.manifest.skill_names),
            sub_agent_tool_names=self._current.loaded.sub_agent_tools.tool_names()
            if self._current.loaded is not None and self._current.loaded.sub_agent_tools
            else [],
            memory_files=list(self._current.manifest.memory_files),
            runtime_details=copy.deepcopy(self._current.manifest.runtime_details),
        )

    async def on_set_approval_mode(self, event: SetApprovalMode) -> None:
        """Apply once and reserve any default write before yielding to observers."""
        try:
            mode = ApprovalMode(event.mode)
        except ValueError:
            logger.warning("Unknown approval mode: %r", event.mode)
            return
        previous = self._session.approval_mode
        try:
            prejudge_path = self._apply_approval_mode(mode)
        except Exception:
            try:
                self._apply_approval_mode(previous)
            except Exception as exc:
                self._session.mark_closing()
                raise RuntimeError("Approval state could not be restored. Restart the session.") from exc
            raise

        self._session.approval_revision += 1
        updated = self._session.approval_update()
        session_id, revision = updated.session_id, updated.revision
        warnings: list[str] = []
        if prejudge_path is not None:
            display = _PREJUDGE_UNAVAILABLE.bind(path=DisplayPath(str(prejudge_path)))
            updated.prejudge_warning = Warning(
                code="prejudge_unavailable",
                message=format_message(display),
                display_message=display,
                session_id=session_id,
            )
            warnings.append(updated.prejudge_warning.code)
        reserve, event.reserve_write = event.reserve_write, None
        # Reserve in command order, before a listener can issue another command.
        write = (
            asyncio.create_task(_save_approval_default(reserve, mode.value), eager_start=True)
            if reserve is not None
            else None
        )
        try:
            await self._bus.publish(updated, isolate_handler_cancellation=True)
            if updated.prejudge_warning is not None:
                await self._bus.publish(updated.prejudge_warning, isolate_handler_cancellation=True)
        finally:
            default = await finish_close(write) if write is not None else None
        if default is not None and not default.saved:
            warnings.append("approval_default_save_failed")
        event.result = ApprovalModeResult(
            mode=mode.value,
            session_id=session_id,
            revision=revision,
            default_write=default,
            warning_codes=tuple(warnings),
        )

    def _apply_approval_mode(self, mode: ApprovalMode) -> Path | None:
        """Change all live targets without yielding to another command."""
        loaded = self._current.loaded
        path = loaded.set_approval_mode(mode) if loaded is not None else None
        workflow_path = self._workflows.set_approval_mode(mode)
        self._session.approval_mode = mode
        return path or workflow_path

    def profile_in_force(self, target: AgentProfile) -> bool:
        """A native pick installs the requested definition. Plugin builds refresh their own root."""
        current = self._session.agent_profile
        if current is None or self._current.loaded is None:
            return False
        if is_managed_agent_name(target.name):
            return current.name == target.name and current.id == target.id
        if current is not target:
            return False
        # A child can be edited without replacing its parent. Detached parents
        # keep their installed children through a model-only rebuild.
        registry = self._agent_registry
        children = self._current.loaded.child_profiles
        if children is None or registry is None or registry.get(target.name) is not target:
            return True
        return all(
            children.get(ref.profile) is registry.get(ref.profile)
            for ref in target.sub_agents.agents
            if not is_managed_agent_name(ref.profile)
        )

    async def _reject_stale_settings(self, event: AgentProfileSwitch | SetModelProfile | SettingsReload) -> bool:
        manual = isinstance(event, SettingsReload) and event.manual
        if event.session_id == self._session.session_id or (event.session_id is None and not manual):
            return False
        message = (RELOAD_SESSION_CHANGED if isinstance(event, SettingsReload) else _WORKSPACE_SESSION_CHANGED).bind()
        await self._bus.publish(
            Error(
                code="manual_settings_reload_denied" if manual else "runtime_mutation_session_changed",
                message=format_message(message),
                display_message=message,
                session_id=event.session_id,
            )
        )
        return True

    async def on_profile_switch(self, event: AgentProfileSwitch) -> None:
        """Handle agent profile switch — preserves conversation history."""
        if await self._reject_stale_settings(event):
            return
        token = self._permits.capture_control_token()
        if self._agent_registry is None:
            await self._bus.publish(
                Error(
                    code="no_registry",
                    message="No profile registry configured — cannot switch profiles",
                    display_message=_CONTROLS_NO_REGISTRY.bind(),
                    session_id=self._session.session_id,
                )
            )
            return

        new_profile = self._agent_registry.get(event.profile_name)
        if new_profile is None or new_profile.sub_agent_only:
            await self._bus.publish(
                Error(
                    code="profile_not_found",
                    message=f"Profile '{event.profile_name}' not found",
                    display_message=_CONTROLS_PROFILE_NOT_FOUND.bind(profile_name=event.profile_name),
                    session_id=self._session.session_id,
                )
            )
            return

        permit = await self._permits.acquire_rebuild_permit(token)
        if isinstance(permit, RebuildPermitDenied):
            active = self.profile_in_force(new_profile)
            if await self._publish_profile_satisfied_or_denied(active, permit, token.session_id):
                self._record_new_session_agent(event, new_profile)
                event.applied = True
            return
        try:
            if self.profile_in_force(new_profile):
                await self._bus.publish(self._profile_switched_snapshot(permit.token.session_id))
            elif self._current.loaded is None:
                await self._lifecycle.start_with_rebuild_permit(permit, new_profile, operation="switch")
                await self._bus.publish(self._profile_switched_snapshot(permit.token.session_id))
            else:
                await self._lifecycle.reload_with_rebuild_permit(permit, new_profile, operation="switch")
            event.applied = self.profile_in_force(new_profile)
        finally:
            try:
                # Whenever the requested agent is in force, also when it already
                # was or a step after the commit failed: the pick stands.
                if self.profile_in_force(new_profile):
                    self._record_new_session_agent(event, new_profile)
            finally:
                self._permits.release_rebuild_permit(permit)

    def _record_new_session_agent(self, event: AgentProfileSwitch, profile: AgentProfile) -> None:
        """Make the user's own pick the agent new sessions start on; a fallback only repairs a dead one."""
        if event.source == "user":
            self._session.launch_agent = profile
            return
        launch = self._session.launch_agent
        if isinstance(launch, str) or (launch is not None and is_managed_agent_name(launch.name)):
            return
        registry = self._agent_registry
        kept = registry.match_main(launch) if registry and launch else None
        self._session.launch_agent = kept or profile

    async def on_session_only_switch(self, event: SessionOnlySwitch) -> None:
        """Switch this session's own agent and/or model in one rebuild, or neither (a prompt shortcut's).

        The agent and model new sessions start on do not move: the agent is
        this session's ``agent_profile`` only, the model rides the settings
        handle's session layer, and both end when the session closes. Both
        halves are staged into one build under one permit, so a build that
        fails before its commit changes nothing. The model is measured on the
        agent the switch runs on (``model_for_agent``): one that agent would not
        run (it binds its own, or an override is set) is left out, and
        ``event.model_left_out`` says so; one it runs anyway is not asked for.
        ``event.applied`` is set before the publish returns: True when what was
        asked is in force.
        """
        event.applied = event.model_left_out = False
        agent: AgentProfile | None = None
        if event.agent:
            agent = self._agent_registry.get(event.agent) if self._agent_registry is not None else None
            if agent is None or agent.sub_agent_only:
                await self._bus.publish(
                    Error(
                        code="profile_not_found",
                        message=f"Profile '{event.agent}' not found",
                        display_message=_CONTROLS_PROFILE_NOT_FOUND.bind(profile_name=event.agent),
                        session_id=self._session.session_id,
                    )
                )
                return
        model: ModelProfile | None = None
        if event.model_profile:
            model = selectable_profile_by_id(self._model_registry, event.model_profile)
            if model is None:
                await self._publish_missing_model(event.model_profile)
                return
        current = self._session.agent_profile
        target = agent or current
        if target is None:
            await self._bus.publish(
                Error(
                    code="runtime_mutation_not_ready",
                    message="No active agent — cannot switch model",
                    display_message=_CONTROLS_MODEL_SWITCH_NOT_READY.bind(),
                    session_id=self._session.session_id,
                )
            )
            return
        if model is not None:
            settings = self._settings_handle.settings
            if model_for_agent(self._model_registry, settings, target, session_model=model.id) != model.id:
                # The target agent runs a model of its own (or an override) over the session's: asking
                # for it changes nothing now, and held in the session it would surface on a later agent.
                event.model_left_out = True
                model = None
            elif model_for_agent(self._model_registry, settings, target) == model.id:
                # It runs there anyway (the agent's own, or the session's already): nothing to ask for.
                model = None
        wants_agent = agent is not None and not self.profile_in_force(agent)
        wants_model = model is not None and model.id != self._settings_handle.settings.model_profile
        if not wants_agent and not wants_model:
            event.applied = True
            return
        token = self._permits.capture_control_token()
        permit = await self._permits.acquire_rebuild_permit(token)
        if isinstance(permit, RebuildPermitDenied):
            await self._publish_rebuild_denied(permit, token.session_id)
            return
        generation = self._permits.build_generation
        started = self._current.loaded is None
        session = (
            {**self._settings_handle.session_values, **active_model_profile_fields(model)}
            if wants_model and model is not None
            else None
        )
        try:
            await self._start_or_restart_with_permit(
                permit, target, operation="switch" if wants_agent else "model_switch", session=session
            )
        finally:
            try:
                committed = self._permits.build_generation != generation
                if started and not committed:
                    # A start names its agent before it builds; one that failed leaves neither half behind.
                    self._session.agent_profile = current
                event.applied = (
                    committed
                    and self.profile_in_force(target)
                    and (model is None or self._settings_handle.settings.model_profile == model.id)
                )
            finally:
                self._permits.release_rebuild_permit(permit)
        if started:
            await self._bus.publish(self._profile_switched_snapshot(token.session_id))
        if wants_model and model is not None:
            await self._publish_model_switched_snapshot(model.id, token.session_id)

    async def _publish_profile_satisfied_or_denied(
        self,
        satisfied: bool,
        denied: RebuildPermitDenied,
        session_id: str | None,
    ) -> bool:
        if _denial_allows_already_satisfied_success(denied) and satisfied:
            await self._bus.publish(self._profile_switched_snapshot(session_id))
            return True
        await self._publish_rebuild_denied(denied, session_id)
        return False

    def _profile_switched_snapshot(self, session_id: str | None) -> ProfileSwitched:
        return dataclasses.replace(self.current_profile_snapshot(), session_id=session_id)

    async def _publish_rebuild_denied(
        self,
        denied: RebuildPermitDenied,
        session_id: str | None,
    ) -> None:
        await self._bus.publish(Error(code=denied.code, message=denied.message, session_id=session_id))

    async def _publish_model_switched_snapshot(
        self,
        profile_id: str,
        session_id: str | None,
    ) -> None:
        active = self._current.manifest.active_profile
        await self._bus.publish(
            ModelProfileSwitched(
                model_profile_id=active.id if active else profile_id,
                max_context_tokens=active.max_context_tokens if active else 0,
                runtime_details=copy.deepcopy(self._current.manifest.runtime_details),
                session_id=session_id,
            )
        )

    def _pin_session_model_profile(self, profile_id: str) -> None:
        # Into the layered load, where a caller-owned pin lives (``session_pin_overrides``).
        self._settings_handle.install(
            self._settings_handle.base.overlay(
                Source.SESSION,
                model_profile=profile_id,
                model_profile_override=profile_id,
                model_profile_override_sub_agents=False,
            ),
        )
        self._session.model_profile_pinned = True

    async def _publish_workspace_updated_snapshot(self, session_id: str | None) -> WorkspaceUpdated:
        update = workspace_updated_event(self._session, session_id=session_id)
        await self._bus.publish(update)
        return update

    async def _publish_model_satisfied_or_denied(
        self,
        profile_id: str,
        denied: RebuildPermitDenied,
        session_id: str | None,
    ) -> None:
        if _denial_allows_already_satisfied_success(denied) and (
            self._current.manifest.active_profile is not None and self._current.manifest.active_profile.id == profile_id
        ):
            self._pin_session_model_profile(profile_id)
            await self._publish_model_switched_snapshot(profile_id, session_id)
            return
        await self._publish_rebuild_denied(denied, session_id)

    async def _acquire_rebuild_permit_or_publish_error(
        self,
        token: RebuildControlToken,
        *,
        manual: bool = False,
    ) -> RebuildPermit | None:
        permit = await self._permits.acquire_rebuild_permit(token, reject_running=manual)
        if isinstance(permit, RebuildPermitDenied):
            if manual:
                await self._bus.publish(
                    Error(
                        code="manual_settings_reload_denied",
                        message=permit.message,
                        display_message=permit.display_message or _RELOAD_DENIALS[permit.reason].bind(),
                        session_id=token.session_id,
                    )
                )
            else:
                await self._publish_rebuild_denied(permit, token.session_id)
            return None
        return permit

    async def _start_or_restart_with_permit(
        self,
        permit: RebuildPermit,
        profile: AgentProfile,
        *,
        operation: str,
        workspace_plan: WorkspacePlan | None = None,
        staged_loaded: LoadedSettings | None = None,
        session: Mapping[str, Any] | None = None,
        commit_workspace: MembershipWrite | None = None,
    ) -> None:
        rebuild = (
            self._lifecycle.start_with_rebuild_permit
            if self._current.loaded is None
            else self._lifecycle.reload_with_rebuild_permit
        )
        await rebuild(
            permit,
            profile,
            workspace_plan=workspace_plan,
            operation=operation,
            staged_loaded=staged_loaded,
            session=session,
            commit_workspace=commit_workspace,
        )
        if operation == "workspace_change" and staged_loaded is not None:
            for warning in settings_warning_events(staged_loaded):
                await self._bus.publish(dataclasses.replace(warning, session_id=self._session.session_id))

    async def _publish_missing_model(self, profile_id: str) -> None:
        await self._bus.publish(
            Error(
                code="model_profile_not_found",
                message=f"Model profile '{profile_id}' not found",
                display_message=_CONTROLS_MODEL_PROFILE_NOT_FOUND.bind(profile_id=profile_id),
                session_id=self._session.session_id,
            )
        )

    async def on_set_model_profile(self, event: SetModelProfile) -> None:
        """Switch the active model profile for this session, preserving the saved default.

        Swaps the in-memory model selector and explicit override, then rebuilds;
        the build path resolves the model from ``settings`` against the registry,
        and credentials come from the profile itself, so sessions stay isolated.
        """
        if await self._reject_stale_settings(event):
            return
        if self._session.agent_profile is None:
            await self._bus.publish(
                Error(
                    code="runtime_mutation_not_ready",
                    message="No active agent — cannot switch model",
                    display_message=_CONTROLS_MODEL_SWITCH_NOT_READY.bind(),
                    session_id=self._session.session_id,
                )
            )
            return
        token = self._permits.capture_control_token()
        permit = await self._permits.acquire_rebuild_permit(token)
        if isinstance(permit, RebuildPermitDenied):
            await self._publish_model_satisfied_or_denied(event.profile_id, permit, token.session_id)
            return

        old_loaded = self._settings_handle.base
        old_pinned = self._session.model_profile_pinned
        old_runtime = self._current.loaded

        try:
            # Recheck after waiting for the turn. An explicit choice must not
            # fall back to the placeholder used when loading old settings.
            if (
                self._model_registry is not None
                and selectable_profile_by_id(self._model_registry, event.profile_id) is None
            ):
                await self._publish_missing_model(event.profile_id)
                return
            try:
                self._pin_session_model_profile(event.profile_id)
                # The pin is the session's model: a model of the session's own would outrank it.
                await self._start_or_restart_with_permit(
                    permit, self._session.agent_profile, operation="model_switch", session={}
                )
            except BaseException:
                # The rebuild failed or was cancelled (a failure already published AgentLoadFailed).
                # While no new runtime went live, restore the pin and settings so the running
                # executor stays consistent with session state. One that did was built on the new
                # model: restoring then would name a model the executor was not built with.
                if self._current.loaded is old_runtime:
                    self._settings_handle.install(old_loaded)
                    self._session.model_profile_pinned = old_pinned
                raise
            await self._publish_model_switched_snapshot(event.profile_id, token.session_id)
        finally:
            self._permits.release_rebuild_permit(permit)

    def _session_pin_overrides(self) -> dict[str, Any]:
        """Snapshot the per-session pins every re-load must carry (:func:`session_pin_overrides`)."""
        return session_pin_overrides(self._session, self._settings_handle.base)

    async def check_reload_model_pin(self, *, before_save: bool = False) -> None:
        """An ordinary settings reload must be able to keep the caller's pinned model."""
        pinned_id = self._session_pin_overrides().get("model_profile_override")
        models = self._model_registry
        if not pinned_id or models is None:
            return
        if before_save:
            # A different process can delete the pin. Preview the same bound
            # files the reload will use without installing any new definitions.
            profiles = ProfileReload(None, models)
            await asyncio.to_thread(profiles.scan, read_only=True, bound_only=True)
            profiles.check_versions()
            models = profiles.models
        if selectable_profile_by_id(models, pinned_id) is None:
            raise ConfigValueError(_RELOAD_UNAVAILABLE.bind(model=pinned_id))

    def _reload_eval_context(self) -> EvalContext:
        """The launch mode's retry policy, passed *into* the load.

        An input to the load rather than an override: the working directory layer's
        tighten/loosen verdicts are evaluated against it, and every re-load must
        use the same one the initial load did.
        """
        return EvalContext(
            frontend_default_max_transient_retries=self._settings_handle.settings.frontend_default_max_transient_retries
        )

    def _session_workdir(self) -> Path:
        """The directory that supplies the session's local settings."""
        workspace = self._session.workspace
        return Path(workspace.primary_cwd) if workspace is not None else Path(safe_getcwd())

    async def on_settings_reload(self, event: SettingsReload) -> None:
        """Handle settings reload — reload Settings from disk and env, then rebuild.

        The session's own model rides along unless the user just chose one for
        this session and the default together (``model_chosen``, the ``$``
        pick) or its profile no longer exists: the rebuild then commits the
        session without it.
        """
        if await self._reject_stale_settings(event):
            return
        token = self._permits.capture_control_token()
        # Taken even with nothing built yet. A host that has not built — startup
        # before the first build, a first build that failed, a host that only
        # subscribed — must still genuinely reload; echoing completion without
        # reloading would report success and then hand the first build the old
        # configuration. The permit is also what serializes the load against a
        # build, since ``start`` takes this same boundary: the values installed
        # below cannot land halfway through one.
        permit = await self._acquire_rebuild_permit_or_publish_error(token, manual=event.manual)
        if permit is None:
            return

        report: list[MessageRef] = []
        profiles = None
        selected = None
        resources: ReloadResources | None = None
        kept_model = False
        removed_pin: str | None = None
        old_effective = self._settings_handle.loaded
        old_loaded = self._settings_handle.base
        try:
            try:
                if event.bound_profiles and not event.manual:
                    await ProfileReload.refresh_bound(self._agent_registry, self._model_registry)
                session = (
                    self._settings_handle.session_values
                    if event.manual
                    else self._session_choice_after_reload(model_chosen=event.model_chosen)
                )
                # Re-read settings from env (matches TUI behavior, which persists
                # changes before triggering reload), for this session's workspace
                # root — the working directory trust domain is root-derived, so the reload
                # must re-derive it from where the session actually lives.
                #
                # Off-thread because the load reads config files and waits on their
                # lock, and this handler runs inline on the bus: a synchronous load
                # here would stall every other event for as long as the disk takes.
                # The pins are snapshotted before the hand-off, so the load works
                # from the state that asked for it.
                pins = self._session_pin_overrides()
                if not event.manual:
                    await self.check_reload_model_pin()
                if event.follow_process_model:
                    pins.pop("session_default_model", None)
                if event.manual:
                    pins["manual_reload"] = True
                    pins["session_scoped_model"] = event.session_scoped_model
                # Before the read: a choice confirmed after it may be newer than what was read.
                confirmed = self._settings_handle.confirmed_overrides() if event.manual else {}
                sandbox_revision = self._settings_handle.sandbox_write_revision
                # A confirmed F10 edit can cancel a switch deferred by /reload.
                # Read it without the parent window's startup overlay.
                sandbox_edited = sandbox_revision > (old_loaded.sandbox_write_revision or 0)
                if sandbox_edited:
                    pins["reload_sandbox"] = True
                candidate = await asyncio.to_thread(
                    load_settings,
                    workdir=self._session_workdir(),
                    eval_context=self._reload_eval_context(),
                    **pins,
                )
                if event.manual:
                    candidate = dataclasses.replace(candidate, confirmed_overrides=confirmed)
                    profiles = ProfileReload(self._agent_registry, self._model_registry)
                    await asyncio.to_thread(profiles.scan, bound_only=event.bound_profiles)
                    profiles.check_versions()
                    report.extend(profiles.report)
                    pinned_id = pins.get("model_profile_override")
                    own_model = self._settings_handle.session_model
                    # A bound agent can temporarily mask a session's original plugin source.
                    if (
                        own_model
                        and not is_managed_model_id(own_model)
                        and selectable_profile_by_id(profiles.models, own_model) is None
                    ):
                        session = {}
                        report.append(_SESSION_MODEL_REMOVED.bind(model=own_model))
                    if (
                        pinned_id
                        and profiles.models is not None
                        and selectable_profile_by_id(profiles.models, pinned_id) is None
                    ):
                        # A caller's pin (an ACP model switch) names a model whose file is gone:
                        # read again without it, and the pin ends with the install.
                        removed_pin = pinned_id
                        unpinned = {name: value for name, value in pins.items() if name not in _MODEL_PIN_KEYS}
                        candidate = dataclasses.replace(
                            await asyncio.to_thread(
                                load_settings,
                                workdir=self._session_workdir(),
                                eval_context=self._reload_eval_context(),
                                **unpinned,
                            ),
                            confirmed_overrides=confirmed,
                        )
                        report.append(_SESSION_MODEL_REMOVED.bind(model=pinned_id))
                    report.append(
                        (_RELOAD_DONE if self._session.agent_profile is not None else _RELOAD_SETTINGS_ONLY).bind()
                    )
                    selected = await self._reload_agent_profile(candidate.settings, profiles, report)
                    requested_model = candidate.settings.model_profile
                    candidate, kept_model = self._reload_model_default(candidate, profiles, report)
                    if removed_pin:
                        # A full reload can either take the default or keep
                        # the previous pin. Neither ID may turn into a name.
                        # Saved names have a separate binding from startup.
                        pointer, origin = get_model_pointer()
                        settled = candidate.session_default_model
                        ids = {removed_pin}
                        if settled:
                            ids.add(settled.value)
                        elif origin and origin.layer in (Source.USER, Source.PROCESS_RUNTIME):
                            ids.add(pointer)
                        for selector in ids.intersection((requested_model, candidate.settings.model_profile)):
                            resolved = resolve_selectable_profile(profiles.models, selector)
                            if resolved and resolved.id != selector:
                                raise ConfigValueError(_RELOAD_UNAVAILABLE.bind(model=selector))
                # Routed after the load, not excluded from it: the reload still has
                # to report a RESTART value the user typed wrong, it just must not
                # claim the good ones took effect. The snapshot fields keep the
                # bootstrap values their readers hold; the rest of the RESTART tier
                # is held at the values already in force, so the rebuild below
                # cannot apply what only a restart may.
                loaded, deferred_keys = route_restart_settings(
                    reattribute_command_line(candidate, old_loaded),
                    old_loaded,
                )
                loaded = dataclasses.replace(loaded, sandbox_write_revision=sandbox_revision)
                consume_fork_selection = (event.manual or sandbox_edited) and set(deferred_keys).isdisjoint(
                    SANDBOX_KEYS
                )
                # A reload is the moment a user finds out their edit did not take.
                # Startup already reports these; dropping them here would make the
                # same bad value silent from the second read onwards.
                warnings = settings_warning_events(loaded)
                if loaded.sandbox_next_invalid:
                    # Retain the fork snapshot, but never recommend restarting
                    # into an invalid selector. Individual errors already warn.
                    deferred_keys = tuple(key for key in deferred_keys if not key.startswith("sandbox."))
                    request = candidate.requested_sandbox_selection or candidate.settings.sandbox_selection()
                    if request.problem and candidate.sealed_keys.isdisjoint(SANDBOX_KEYS):
                        conflict = _SANDBOX_CONFLICT.bind()
                        if event.manual:
                            report.append(conflict)
                        else:
                            warnings.append(
                                Warning(
                                    code="sandbox_config_error",
                                    message=format_message(conflict),
                                    display_message=conflict,
                                )
                            )
                for warning in warnings:
                    await self._bus.publish(dataclasses.replace(warning, session_id=self._session.session_id))
                if deferred_keys and not event.manual:
                    display_message = _CONTROLS_SETTINGS_RESTART_REQUIRED.bind(keys=DisplaySequence(deferred_keys))
                    await self._bus.publish(
                        Warning(
                            code="settings_restart_required",
                            message=format_message(display_message),
                            display_message=display_message,
                            session_id=self._session.session_id,
                        )
                    )

                # A model or settings change can refresh the running agent, but
                # must not select another one after an unsuccessful switch.
                refreshed = None
                profile_for_restart = self._session.agent_profile
                if profile_for_restart is not None and profiles is not None and profiles.agents is not None:
                    if selected is None:
                        raise ConfigValueError(_NO_AGENT.bind())
                    previous_model = self._current.manifest.active_profile
                    if previous_model and is_model_profile_selectable(previous_model):
                        effective = self._settings_handle.prepare(loaded, session=session).effective.settings
                        resolved = resolve_for_agent(profiles.models, effective, selected)
                        # Removing just the default setting intentionally clears its pointer,
                        # even if the unconfigured builtin will then prompt for a model.
                        cleared_default = (
                            candidate.model_edit is not None
                            and not candidate.model_edit.value
                            and not effective.model_profile_override
                            and not selected.model.profile_id
                            and selectable_profile_by_id(profiles.models, previous_model.id) is not None
                        )
                        # Private plugin models are resolved on the build-local registry.
                        private_model = is_private_model(selected.model.profile_id)
                        if not private_model and not is_model_profile_selectable(resolved) and not cleared_default:
                            raise ConfigValueError(_RELOAD_UNAVAILABLE.bind(model=previous_model.name))
                    refreshed = profile_for_restart = selected
                elif profile_for_restart is not None and self._agent_registry is not None:
                    refreshed = self._agent_registry.match_main(profile_for_restart)
                    if refreshed is not None:
                        profile_for_restart = refreshed
                    else:
                        logger.warning(
                            "Active profile '%s' unavailable during settings reload; reusing current profile.",
                            profile_for_restart.name,
                        )
                if event.manual and profile_for_restart is not None:
                    hooks = await asyncio.to_thread(
                        read_hooks_strict,
                        workdir=str(self._session_workdir()),
                        workdir_hooks_enabled=loaded.settings.workdir_hooks_enabled,
                    )
                    if hooks.problems:
                        # Rules read under the old trust setting cannot stand in for the new
                        # one, so this reload as a whole changes nothing.
                        rules_in_force = self._session.hook_manager is not None
                        was_trusted = old_loaded.settings.workdir_hooks_enabled
                        if loaded.settings.workdir_hooks_enabled != was_trusted:
                            raise ConfigValueError(hook_trust_failure(hooks.problems, workdir_hooks_loaded=was_trusted))
                        report.append(hooks_kept_report(hooks.problems, rules_in_force=rules_in_force))
                    resources = ReloadResources(hooks)
            except Exception as exc:
                # A failing load (an unreadable settings file, say) aborts *before*
                # the rebuild publishes any completion event. The bus swallows
                # handler exceptions, so without an explicit failure here a caller
                # awaiting the reload would hang until its timeout. Nothing was
                # installed yet — the candidate stays staged until the rebuild
                # commits it — so surfacing the error is all there is to do.
                #
                # Individually invalid values no longer land here: they are rejected
                # by their coercer and reported as warnings, so one bad variable can
                # no longer take a whole reload down.
                await self._bus.publish(
                    Error(
                        code="manual_settings_reload_failed" if event.manual else "settings_reload_failed",
                        message=str(exc),
                        display_message=exc.display if isinstance(exc, ConfigError) else None,
                        session_id=token.session_id,
                    )
                )
                raise

            # Only the rebuild is conditional: with nothing built there is no
            # runtime to replace, so the candidate is installed directly and the
            # first build will read it. With a runtime, the candidate travels as
            # the rebuild's staged input and is committed by the build itself,
            # together with the executor it configured: a rebuild that fails
            # before installing leaves the live settings untouched, and one that
            # fails after keeps the settings its executor was actually built from
            # — restoring the old ones there would desynchronize the two.
            if profile_for_restart is not None:
                if profiles is not None:
                    self._permits.stage_profiles(permit, profiles)
                if resources is not None:
                    self._permits.stage_reload_resources(permit, resources)
                try:
                    await self._start_or_restart_with_permit(
                        permit,
                        profile_for_restart,
                        operation="settings_reload",
                        staged_loaded=loaded,
                        session=session,
                    )
                finally:
                    if self._settings_handle.base is not old_loaded:
                        # Retire an inherited selection only when the explicit change lands,
                        # including a rebuild that fails after installing it.
                        if consume_fork_selection:
                            guard.clear_fork_selection()
                        if removed_pin:
                            self._session.model_profile_pinned = False
                if resources is not None:
                    report.extend(mcp_refresh_report(resources.mcp))
                if (
                    old_loaded.settings.workspace_change_notice
                    and not self._settings_handle.settings.workspace_change_notice
                ):
                    # Drop the baseline only once the off-state rebuild has committed —
                    # a failed rebuild keeps the old enabled settings AND the baseline.
                    self._workspace_change_tracker.invalidate()
            else:
                try:
                    if profiles is not None:
                        await finish_close(asyncio.create_task(asyncio.to_thread(profiles.normalize)))
                        profiles.check_versions()
                    self._settings_handle.install_prepared(self._settings_handle.prepare(loaded, session=session))
                    if consume_fork_selection:
                        guard.clear_fork_selection()
                    if removed_pin:
                        self._session.model_profile_pinned = False
                    if profiles is not None:
                        profiles.install()
                except ConfigError as exc:
                    await self._bus.publish(
                        Error(
                            code="manual_settings_reload_failed",
                            message=str(exc),
                            display_message=exc.display,
                            display_hint=exc.display_hint
                            or (profiles.changes_hint() if profiles is not None else None),
                            session_id=token.session_id,
                        )
                    )
                    raise
            if event.manual:
                if self._session.agent_profile is not None:
                    report.extend(self._profile_reference_report(self._session.agent_profile))
                new = self._settings_handle.loaded
                before = dataclasses.asdict(old_effective.settings) | self._launch_defaults | event.tui_projection
                after = dataclasses.asdict(new.settings)
                changed = {
                    entry.key
                    for name, entry in specs_by_field(Settings).items()
                    if before[name] != after[name] and entry.apply in (Apply.LIVE, Apply.RELOAD)
                }
                # Also when the name is unchanged: its file may just have been deleted.
                if (
                    event.available_themes is not None
                    and new.settings.theme
                    and new.settings.theme not in event.available_themes
                ):
                    changed.discard("ui.theme")
                    report.append(_RELOAD_UNKNOWN_THEME.bind(theme=new.settings.theme))
                for definition, keys in (
                    (_RELOAD_CHANGED, changed - _NEXT_LAUNCH_KEYS),
                    (_RELOAD_NEXT_LAUNCH, changed & _NEXT_LAUNCH_KEYS),
                ):
                    if keys:
                        report.append(definition.bind(keys=DisplaySequence(tuple(sorted(keys)))))
                if deferred_keys:
                    report.append(_CONTROLS_SETTINGS_RESTART_REQUIRED.bind(keys=DisplaySequence(deferred_keys)))
                upper_layers = {Source.ENV, Source.CLI, Source.PROCESS_RUNTIME, Source.SESSION, Source.RUNTIME}
                shadowed = sorted(
                    entry.key
                    for name, entry in specs_by_field(Settings).items()
                    if not (name == "model_profile" and kept_model)
                    and name in new.file_values
                    and new.file_values[name] != after[name]
                    and (
                        new.next_source_for(entry.key) if entry.key in SANDBOX_KEYS else new.source_for(entry.key)
                    ).layer
                    in upper_layers
                )
                if shadowed:
                    report.append(_RELOAD_SHADOWED.bind(keys=DisplaySequence(tuple(shadowed))))
            if refreshed is not None:
                event.refreshed_agent = (refreshed.name, refreshed.id)
            event.applied = True
            await self._publish_settings_reloaded(tuple(report), manual=event.manual)
        finally:
            self._permits.release_rebuild_permit(permit)

    def _profile_reference_report(self, profile: AgentProfile) -> list[MessageRef]:
        """Describe unresolved references on the installed agent and the children it actually exposes."""
        manifest = self._current.manifest
        active = manifest.active_profile
        report: list[MessageRef] = []
        models = self._model_registry
        bound = profile.model.profile_id
        if (
            bound
            and not is_private_model(bound)
            and active is not None
            and models is not None
            and models.get(bound) is None
        ):
            report.append(_MISSING_BOUND_MODEL.bind(agent=profile.name, missing=bound, actual=active.id))
        for ref in profile.sub_agents.agents:
            tool = ref.tool_name or ref.profile
            child = self._agent_registry.get(ref.profile) if self._agent_registry is not None else None
            if ":agent/" in ref.profile and tool in manifest.runtime_details.sub_agent_tools:
                continue
            if child is None or tool not in manifest.runtime_details.sub_agent_tools:
                report.append(_UNAVAILABLE_CHILD.bind(parent=profile.name, child=ref.profile, tool=tool))
            elif (
                child.acp is None
                and (bound := child.model.profile_id)
                and models is not None
                and models.get(bound) is None
            ):
                actual = resolve_for_agent(models, self._settings_handle.settings, child, fallback=active)
                report.append(_MISSING_BOUND_MODEL.bind(agent=child.name, missing=bound, actual=actual.id))
        return report

    async def _reload_agent_profile(
        self, settings: Settings, profiles: ProfileReload, report: list[MessageRef]
    ) -> AgentProfile | None:
        """Resolve the current identity before discovering newly enabled public profiles."""
        current = self._session.agent_profile
        agents = profiles.agents
        selected = profiles.updated_agent(current) if current is not None else None
        fallback = current is not None and agents is not None and selected not in agents.list_profiles()
        if fallback:
            selected = resolve_launch_profile(agents, settings.default_agent)

        if self._session.surface in (SessionSurface.CLI, SessionSurface.TUI):
            missing_agent = fallback and selected is None and is_managed_agent_selector(settings.default_agent)
            bound = selected.model.profile_id if selected else ""
            missing_model = profiles.models is not None and any(
                ":model/" in selector.casefold()
                and not is_private_model(selector)
                and resolve_selectable_profile(profiles.models, selector) is None
                for selector in (settings.model_profile, bound)
            )
            if missing_agent or missing_model:
                from chrys.service.plugins.runtime import discover_profiles

                await asyncio.to_thread(
                    discover_profiles, self._session_workdir(), agents if missing_agent else None, profiles.models
                )
                profiles.check_versions()
                if missing_agent and agents is not None:
                    selected = resolve_launch_profile(agents, settings.default_agent)
        if current and selected:
            if fallback:
                report.append(_PROFILE_FALLBACK.bind(old=current.name, new=selected.name))
            elif selected.name != current.name:
                report.append(_PROFILE_RENAMED.bind(old=current.name, new=selected.name))
        return selected

    def _reload_model_default(
        self, candidate: LoadedSettings, profiles: ProfileReload, report: list[MessageRef]
    ) -> tuple[LoadedSettings, bool]:
        """Validate an external selection or replace a default that names no selectable model."""
        requested = candidate.settings.model_profile
        old = self._settings_handle.base
        previous = old.settings.model_profile
        key = "model.profile.active"
        edit = candidate.model_edit
        if candidate.session_scoped_model and requested == previous:
            # Decided afresh every time, but only a different answer is an edit to judge.
            candidate = dataclasses.replace(candidate, model_edit=None)

        # A display name can move between models. Prefer the ID this session
        # installed, since another session may already have refreshed the registry.
        selected = resolve_selectable_profile(profiles.models, requested)
        settled = candidate.session_default_model
        old_id = ""
        if requested and settled and settled.selector == requested and edit and settled.origin == edit.origin:
            old_id = settled.value
        elif previous and not candidate.model_edit and requested == previous:
            active = self._current.manifest.runtime_details.model
            if active.profile_id and active.selection_source == "active" and not self._settings_handle.session_model:
                old_id = active.profile_id
            elif old_model := resolve_selectable_profile(self._model_registry, previous):
                old_id = old_model.id
        same_id = profiles.models.get(old_id) if old_id and profiles.models else None
        choice = selected if candidate.session_scoped_model and edit else None
        if same_id and is_model_profile_selectable(same_id) and same_id is not selected:
            choice = same_id
        if choice and choice.id != requested:
            if not candidate.session_scoped_model:
                revision = candidate.manual_model_revision
                if revision is None:
                    raise ConfigValueError(_RELOAD_UNAVAILABLE.bind(model=requested))
                edit = ModelFileChange(candidate.file_model, choice.id, candidate.source_for(key), revision)
            return dataclasses.replace(
                candidate, model_edit=edit, settings=dataclasses.replace(candidate.settings, model_profile=choice.id)
            ), False
        # A source-pinned default may be masked by the current agent. Keep it
        # until the user chooses again, even if its source is no longer installed.
        if not requested or selected is not None or (not candidate.model_edit and is_managed_model_id(requested)):
            return candidate, False
        if candidate.model_edit and (not previous or resolve_selectable_profile(profiles.models, previous) is not None):
            if self._current.loaded is None:
                raise ConfigValueError(_RELOAD_UNAVAILABLE.bind(model=requested))
            report.append(_RELOAD_KEPT.bind(model=requested))
            return dataclasses.replace(
                candidate,
                model_edit=None,
                settings=dataclasses.replace(candidate.settings, model_profile=previous),
                provenance={**candidate.provenance, key: old.source_for(key)},
            ), True
        if candidate.model_edit and requested == candidate.file_model != old.file_model:
            # The user just wrote it and no usable model is left to keep: report it, never a stand-in.
            raise ConfigValueError(_RELOAD_UNAVAILABLE.bind(model=requested))
        # Nobody just named it: whether its file went in this reload, in another session's
        # (the definitions are shared) or never existed, the model next in line takes over.
        replacement = resolve_selectable_profile(profiles.models, candidate.file_model)
        if replacement is None and profiles.models is not None:
            replacement = next(
                (
                    p
                    for p in sorted(
                        profiles.models.list_profiles(include_managed=False), key=lambda p: (p.name.casefold(), p.id)
                    )
                    if is_model_profile_selectable(p)
                ),
                None,
            )
        if replacement is None:
            # Nothing to fall back to: the build decides whether the session can go on.
            return candidate, False
        if candidate.manual_model_revision is None:
            raise ConfigValueError(_RELOAD_UNAVAILABLE.bind(model=requested))
        origin = SettingOrigin(layer=Source.PROCESS_RUNTIME)
        report.append(_MODEL_FALLBACK.bind(old=previous, new=replacement.name))
        return dataclasses.replace(
            candidate,
            model_edit=ModelFileChange(candidate.file_model, replacement.id, origin, candidate.manual_model_revision),
            settings=dataclasses.replace(candidate.settings, model_profile=replacement.id),
            provenance={**candidate.provenance, key: origin},
        ), False

    def _session_choice_after_reload(self, *, model_chosen: bool) -> dict[str, Any]:
        """The session's own choices a reload commits: without its model once the user chose one or it is gone."""
        session = self._settings_handle.session_values
        model_id = self._settings_handle.session_model
        if model_id and (
            model_chosen
            or (not is_managed_model_id(model_id) and selectable_profile_by_id(self._model_registry, model_id) is None)
        ):
            return {}
        return session

    async def _publish_settings_reloaded(self, report: tuple[MessageRef, ...] = (), *, manual: bool = False) -> None:
        await self._bus.publish(
            SettingsReloaded(
                manual=manual,
                report=report,
                runtime_details=copy.deepcopy(self._current.manifest.runtime_details),
                session_id=self._session.session_id,
            )
        )

    def _workspace_refusal(self, *, missing: str | None = None) -> Error:
        """Describe a workspace change refused before it committed."""
        if missing is None:
            code = "runtime_mutation_not_ready"
            display_message = _CONTROLS_WORKSPACE_SWITCH_NOT_READY.bind()
            message = format_message(display_message)
        else:
            code = "workspace_change_failed"
            message = f"Working directory does not exist: {surrogate_safe_text(missing)}"
            display_message = _CONTROLS_WORKSPACE_MISSING.bind(path=DisplayPath(missing))
        return Error(code=code, message=message, display_message=display_message, session_id=self._session.session_id)

    def _workspace_change_failure(self, exc: Exception, *, session_id: str | None = None) -> Error:
        detail = clean_error_message(exc)
        error = transition_exception(
            exc, code="workspace_change_failed", session_id=session_id or self._session.session_id
        )
        return Error(
            code="workspace_change_failed",
            message=detail,
            display_message=workspace_error_display(exc) or _WORKSPACE_CHANGE_FAILED.bind(detail=detail),
            display_hint=error.display_hint,
            session_id=session_id or self._session.session_id,
        )

    async def on_workspace_change(self, event: WorkspaceChange | SessionRestore) -> None:
        """Run either workspace core and record its facts on the active transition."""
        with stoppable_workspace_change(event.stop if isinstance(event, WorkspaceChange) else None):
            if (
                isinstance(event, WorkspaceChange)
                and self._session.workspace_id is None
                and event.workspace_operation is WorkspaceOperation.NONE
                and event.confirmation is None
            ):
                outcome = await self._change_unspecified_workspace(event)
            else:
                outcome = await self._change_workspace(event)
        if isinstance(outcome, Error):
            transition_complete(outcome)
        else:
            transition_workspace_update(outcome)
            transition_complete()

    async def _change_unspecified_workspace(self, event: WorkspaceChange) -> WorkspaceUpdated | Error:
        """Rebuild Unspecified even when the requested directory is unchanged."""
        if self._session.agent_profile is None:
            return self._workspace_refusal()
        token = self._permits.capture_control_token()
        if event.session_id is not None and not self._session.owns_runtime_id(event.session_id):
            return Error(
                code="workspace_change_failed",
                message=format_message(_WORKSPACE_SESSION_CHANGED.bind()),
                display_message=_WORKSPACE_SESSION_CHANGED.bind(),
                session_id=event.session_id,
            )
        if event.primary_cwd:
            missing = await run_abandonable(
                "icode-workspace-folders", Workspace.from_cwd(event.primary_cwd).missing_primary
            )
            if missing is not None:
                return self._workspace_refusal(missing=missing)
        permit = await self._permits.acquire_rebuild_permit(token)
        if isinstance(permit, RebuildPermitDenied):
            if _denial_allows_already_satisfied_success(permit) and _workspace_primary_matches(
                self._session.workspace, event.primary_cwd
            ):
                return await self._publish_workspace_updated_snapshot(token.session_id)
            return Error(
                code=permit.code,
                message=permit.message,
                display_message=permit.display_message,
                session_id=token.session_id,
            )
        starting_without_executor = self._current.loaded is None
        try:
            if event.session_id is not None and not self._session.owns_runtime_id(event.session_id):
                return Error(
                    code="workspace_change_failed",
                    message=format_message(_WORKSPACE_SESSION_CHANGED.bind()),
                    display_message=_WORKSPACE_SESSION_CHANGED.bind(),
                    session_id=event.session_id,
                )
            workspace = Workspace.from_cwd(event.primary_cwd)
            staged = await self._lifecycle.stage_workspace_settings(
                workspace.primary_cwd, settings_loader=load_settings
            )
            await self._start_or_restart_with_permit(
                permit,
                self._session.agent_profile,
                operation="workspace_change",
                workspace_plan=self._lifecycle.workspaces.plan(workspace=workspace, snapshot=RegistrySnapshot()),
                staged_loaded=staged,
            )
            if starting_without_executor:
                return await self._publish_workspace_updated_snapshot(token.session_id)
            return workspace_updated_event(self._session, session_id=token.session_id)
        finally:
            self._permits.release_rebuild_permit(permit)

    async def _change_workspace(self, event: WorkspaceChange | SessionRestore) -> WorkspaceUpdated | Error:
        if self._session.agent_profile is None:
            return self._workspace_refusal()
        token = self._permits.capture_control_token()
        operation = event.workspace_operation
        try:
            permit = await self._permits.acquire_rebuild_permit(token)
            superseded = None
            if (
                isinstance(permit, RebuildPermitDenied)
                and _denial_allows_already_satisfied_success(permit)
                and token.session_id == self._session.session_id
                and (not isinstance(event, WorkspaceChange) or event.delete_workspace is None)
                and (not isinstance(event, WorkspaceChange) or event.edit_workspace is None)
                and (operation is WorkspaceOperation.NONE or event.workspace_id == self._session.workspace_id)
            ):
                superseded = permit
                permit = await self._permits.acquire_rebuild_permit(self._permits.capture_control_token())
            if isinstance(permit, RebuildPermitDenied):
                denied = superseded or permit
                return Error(
                    code=denied.code,
                    message=denied.message,
                    display_message=denied.display_message,
                    session_id=token.session_id,
                )
            try:
                token = permit.token
                if event.session_id is not None and not self._session.owns_runtime_id(event.session_id):
                    return Error(
                        code="workspace_change_failed",
                        message=format_message(_WORKSPACE_SESSION_CHANGED.bind()),
                        display_message=_WORKSPACE_SESSION_CHANGED.bind(),
                        session_id=event.session_id,
                    )
                workspaces = self._lifecycle.workspaces
                deleting = event.delete_workspace if isinstance(event, WorkspaceChange) else None
                editing = event.edit_workspace if isinstance(event, WorkspaceChange) else None
                registry = workspaces.registry
                if operation is WorkspaceOperation.ALIGN_MEMBERSHIP:
                    installed = self._current.loaded
                    live_plan = self._session.workspace_plan
                    if installed is None or live_plan is None or registry is None:
                        return self._workspace_refusal()
                    if event.workspace_id != live_plan.workspace_id:
                        raise RuntimeError(format_message(_WORKSPACE_SESSION_CHANGED.bind()))

                    def validate_membership() -> str:
                        if (
                            self._session.shutting_down
                            or self._permits.capture_control_token() != token
                            or self._session.workspace_plan is not live_plan
                            or self._current.loaded is not installed
                        ):
                            raise RuntimeError(format_message(_WORKSPACE_SESSION_CHANGED.bind()))
                        session_id = self._session.membership_session_id
                        if session_id is None:
                            raise RuntimeError("Saving workspace membership requires a session ID.")
                        return session_id

                    await MembershipWrite(registry, live_plan.workspace).save_async(validate_membership)
                    # Membership alone changed: cwd-dependent frontends must not refresh the runtime projection.
                    return workspace_updated_event(self._session, session_id=token.session_id)
                workspace = self._session.workspace or Workspace.from_cwd()
                definition = editing.expected if editing is not None else deleting
                if definition is not None:
                    if registry is None:
                        return self._workspace_refusal()
                    if definition.id != self._session.workspace_id or (
                        editing is not None
                        and not await run_abandonable(
                            "icode-workspace-folders",
                            same_directory,
                            workspace.primary_cwd,
                            definition.primary_cwd,
                            realpath_fallback=True,
                        )
                    ):
                        commit = MembershipWrite(registry, workspace, delete=deleting, edit=editing)
                        await commit.save_async(lambda: None)
                        return workspace_updated_event(self._session, session_id=token.session_id)
                snapshot = event.workspace_snapshot
                if snapshot is None:
                    # Explicit changes report a failed read through their terminal result.
                    if operation is not WorkspaceOperation.NONE or event.confirmation is not None:
                        snapshot = await workspaces.read_snapshot()
                    else:
                        snapshot = await workspaces.read_and_warn(self._session.session_id)
                live_plan = self._session.workspace_plan
                renamed_plan = None
                if editing is not None and registry is not None:
                    candidate = await run_abandonable(
                        "icode-workspace-registry",
                        registry.preview_update,
                        snapshot,
                        editing.expected,
                        editing.name,
                        editing.folders,
                    )
                    snapshot = dataclasses.replace(
                        snapshot,
                        workspaces=tuple(
                            candidate if item.id == candidate.id else item for item in snapshot.workspaces
                        ),
                    )
                    if (
                        self._session.surface is SessionSurface.ACP
                        and operation is WorkspaceOperation.SELECT
                        and live_plan is not None
                        and live_plan.workspace_id == candidate.id
                        and editing.folders == tuple(folder.path for folder in editing.expected.working_dirs)
                    ):
                        # A name-only edit keeps the editor's installed roots and the registered skill scope.
                        renamed_plan = dataclasses.replace(
                            live_plan,
                            workspace=dataclasses.replace(live_plan.workspace, name=candidate.name),
                            noop=live_plan.workspace.name == candidate.name,
                        )
                if operation is WorkspaceOperation.NONE and self._session.workspace_id is None and event.primary_cwd:
                    workspace = Workspace.from_cwd(event.primary_cwd)
                planned = functools.partial(
                    workspaces.plan,
                    workspace=workspace,
                    live_plan=live_plan,
                    snapshot=snapshot,
                    operation=operation,
                    workspace_id=event.workspace_id,
                    target_cwd=event.primary_cwd,
                    require_leave_confirmation=event.require_leave_confirmation,
                    confirmation=event.confirmation,
                    opened_cwd=workspace.primary_cwd if editing is not None else "",
                )

                def plan_with_primary() -> tuple[WorkspacePlan, str | None]:
                    plan = renamed_plan or planned()
                    return plan, plan.workspace.missing_primary() if operation is WorkspaceOperation.NONE else None

                # Planning probes every folder of the workspace; one on a mount that stops answering must not hold the loop.
                plan, missing = await run_abandonable("icode-workspace-plan", plan_with_primary)
                if missing is not None:
                    return self._workspace_refusal(missing=missing)
                already_loaded = self._current.loaded is not None and (
                    plan is self._session.workspace_plan or plan.noop
                )
                if superseded is not None and not already_loaded:
                    return Error(
                        code=superseded.code,
                        message=superseded.message,
                        display_message=superseded.display_message,
                        session_id=token.session_id,
                    )
                commit = (
                    MembershipWrite(
                        registry,
                        plan.workspace,
                        delete=deleting,
                        edit=editing,
                        report_error=False,
                        folders_checked=editing is not None,  # The preview above probed them on a thread.
                    )
                    if (deleting is not None or editing is not None) and registry is not None
                    else workspaces.membership_write(plan, operation, source_id=self._session.workspace_id)
                )
                if already_loaded:
                    if commit is not None:

                        def validate_membership() -> str:
                            if (
                                self._session.shutting_down
                                or self._permits.capture_control_token() != token
                                or self._session.workspace_plan is not live_plan
                            ):
                                raise RuntimeError(format_message(_WORKSPACE_SESSION_CHANGED.bind()))
                            session_id = self._session.membership_session_id
                            if session_id is None:
                                raise RuntimeError("Saving workspace membership requires a session ID.")
                            return session_id

                        await commit.save_async(validate_membership)
                    if plan is self._session.workspace_plan or superseded is not None:
                        return await self._publish_workspace_updated_snapshot(token.session_id)
                    return workspace_updated_event(self._session, session_id=token.session_id)
            except WorkspaceRegistryError, MissingWorkspacePrimary, LeaveConfirmationRequired:
                raise
            except Exception as exc:
                return self._workspace_change_failure(exc, session_id=event.session_id)
            else:
                # The rebuild settles its own load lifecycle.
                return await self._rebuild_workspace(permit, plan, commit, operation=operation)
            finally:
                self._permits.release_rebuild_permit(permit)
        except (WorkspaceRegistryError, MissingWorkspacePrimary, LeaveConfirmationRequired) as exc:
            code = (
                "workspace_primary_missing"
                if isinstance(exc, MissingWorkspacePrimary)
                else "workspace_leave_confirmation_required"
                if isinstance(exc, LeaveConfirmationRequired)
                else "workspace_change_failed"
                if isinstance(exc, StaleWorkspacePlan) and operation is WorkspaceOperation.NONE
                else "workspace_selection_failed"
            )
            return Error(
                code=code, message=str(exc), display_message=exc.display_message, session_id=self._session.session_id
            )

    async def _rebuild_workspace(
        self,
        permit: RebuildPermit,
        plan: WorkspacePlan,
        commit: MembershipWrite | None,
        *,
        operation: WorkspaceOperation,
    ) -> WorkspaceUpdated | Error:
        """Rebuild for *plan* and report the commit's membership result."""
        workspace = plan.workspace
        profile = self._session.agent_profile
        if profile is None:
            return self._workspace_refusal()
        before = self._current.loaded
        previous_plan = self._session.workspace_plan
        update: WorkspaceUpdated | None = None

        async def record_update(event: WorkspaceUpdated) -> None:
            nonlocal update
            if event.session_id == self._session.session_id:
                update = event

        await self._bus.subscribe(WorkspaceUpdated, record_update)
        try:
            try:
                staged_loaded = await self._lifecycle.stage_workspace_settings(
                    workspace.primary_cwd, settings_loader=load_settings
                )
            except Exception as exc:
                return self._workspace_change_failure(exc)

            if commit is not None and not commit.best_effort and not commit.edits_definition:
                try:
                    settings = self._settings_handle.prepare(staged_loaded)
                    self._settings_handle.check_prepared(settings)
                    if self._session.session_id is None:
                        self._session.begin(agent_profile=profile)

                    def validate_membership() -> str:
                        if self._session.shutting_down:
                            raise RuntimeError(format_message(_WORKSPACE_SESSION_CHANGED.bind()))
                        self._settings_handle.check_prepared(settings)
                        session_id = self._session.membership_session_id
                        if session_id is None:
                            raise RuntimeError("Saving workspace membership requires a session ID.")
                        return session_id

                    await commit.save_async(validate_membership, stop_at_write=False)
                except WorkspaceRegistryError:
                    raise
                except Exception as exc:
                    return self._workspace_change_failure(exc)

            await self._start_or_restart_with_permit(
                permit,
                profile,
                operation="workspace_change",
                workspace_plan=plan,
                staged_loaded=staged_loaded,
                commit_workspace=commit,
            )
            if (
                commit is None
                or commit.edit is None
                or previous_plan is None
                or plan.missing_working_dirs != previous_plan.missing_working_dirs
            ):
                await self._lifecycle.workspaces.warn_missing_references(self._session.session_id, plan)
            departure = plan.departure
            if plan.left_workspace and departure is not None and self._session.surface is SessionSurface.CLI:
                await self._bus.publish(workspace_left_warning(self._session.session_id, departure.name))
            if update is None:
                update = await self._publish_workspace_updated_snapshot(self._session.session_id)
            return update
        except asyncio.CancelledError:
            if commit is not None and commit.saved and self._current.loaded is before:
                failure = commit.open_failure(
                    self._session.workspace, RuntimeError(format_message(_WORKSPACE_CHANGE_CANCELLED.bind()))
                )
                transition_committed()
                transition_complete()
                await finish_close(
                    asyncio.create_task(
                        self._bus.publish(
                            Warning(
                                code=failure.code,
                                message=str(failure),
                                display_message=failure.display_message,
                                session_id=self._session.session_id,
                            )
                        )
                    )
                )
            raise
        except Exception as exc:
            if commit is not None and commit.saved and self._current.loaded is before:
                current = self._session.workspace if self._current.loaded is not None else None
                original_hint = transition_exception(exc, code="workspace_change_failed").display_hint
                error = commit.open_failure(current, exc)
                return Error(
                    code=error.code,
                    message=str(error),
                    display_message=error.display_message,
                    display_hint=original_hint,
                    session_id=self._session.session_id,
                )
            raise
        finally:
            await self._bus.unsubscribe(WorkspaceUpdated, record_update)
            committed = self._current.loaded is not before and self._current.loaded is not None
            # The mapping error belongs to the installed workspace even if the request was cancelled.
            if committed and commit is not None and commit.failure is not None and plan.departure is not None:
                await self._lifecycle.workspaces.warn_membership_write(
                    self._session.session_id or "",
                    LEAVE_MEMBERSHIP_WRITE_FAILED.bind(name=plan.departure.name),
                    commit.failure,
                )
