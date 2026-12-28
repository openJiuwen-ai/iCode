# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Runtime skill refresh helpers for main-agent turns."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import TYPE_CHECKING

from chrys.foundation.events.types import Error
from chrys.foundation.models.hook_confirmations import RefusedInput
from chrys.foundation.models.plugins import ManagedComponentPin, looks_like_qualified_plugin_route
from chrys.foundation.text.slash import parse_slash_draft
from chrys.foundation.util.abandonable import run_abandonable
from chrys.orchestration.engine.run.input_refs import format_skill_reference_reminder, parse_skill_reference
from chrys.orchestration.skill_warnings import publish_skill_warnings
from chrys.service.agent_middleware.reminders.skills import SkillReferenceReminder

if TYPE_CHECKING:
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import RuntimeSkillDetails
    from chrys.orchestration.engine.build.loaded import AgentManifest
    from chrys.orchestration.engine.loader import AgentLoader
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.service.agent_middleware.system_reminder import CurrentRunReminderTarget, SystemReminderMiddleware
    from chrys.service.skills.model import SkillProviderWarning
    from chrys.service.skills.provider import ChrysSkillsProvider, StagedSkillRefresh


logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class StagedRuntimeSkillRefresh:
    """Runtime skill refresh staged before an active-injection owner is revalidated."""

    provider: ChrysSkillsProvider
    context: StagedSkillRefresh
    warnings: list[SkillProviderWarning]
    skill_names: list[str]
    skill_sources: dict[str, list[str]]
    skill_details: list[RuntimeSkillDetails]
    skill_catalog: str | None


@dataclass(frozen=True)
class CommittedSkillRefresh:
    """Warnings and the exact manifest installed by one synchronous refresh commit."""

    warnings: list[SkillProviderWarning]
    manifest: AgentManifest


class RuntimeSkillRefresher:
    """Refresh runtime skills through the engine host."""

    def __init__(
        self,
        *,
        current: CurrentAgent,
        loader: AgentLoader,
        session: ActiveSession,
        bus: EventBus,
    ) -> None:
        self._current = current
        self._loader = loader
        self._session = session
        self._bus = bus

    def unavailable_route_error(self, text: str, *, refused_input: RefusedInput) -> Error | None:
        """A qualified user invocation must resolve to a loaded skill. Never parse expanded shortcut bodies here."""
        draft = parse_slash_draft(text)
        if draft is None or not looks_like_qualified_plugin_route(draft.name):
            return None
        if any(skill.qualified_route == draft.name for skill in self._current.manifest.runtime_details.skill_details):
            return None
        return Error(
            code="plugin_route_unavailable",
            message=f"Managed plugin route /{draft.name} is unavailable in this session.",
            session_id=self._session.session_id,
            refused_input=refused_input,
        )

    def reference_reminder(
        self,
        text: str,
        *,
        skill_details: list[RuntimeSkillDetails] | None = None,
    ) -> SkillReferenceReminder | None:
        """Return the reminder for a message that starts with ``/skill-name``, if it names a loaded skill.

        *skill_details* is a staged refresh's list; the live manifest's otherwise.
        """
        reference = parse_skill_reference(
            text,
            skill_details if skill_details is not None else self._current.manifest.runtime_details.skill_details,
            reserved_names=self._session.reserved_slash_names,
        )
        return SkillReferenceReminder(format_skill_reference_reminder(reference)) if reference is not None else None

    def binding_pin(self) -> tuple[str, str]:
        loaded = self._current.loaded
        admission = loaded.plugin_admission if loaded else None
        return (admission.digest, admission.stamp) if admission and admission.digest else ("", "")

    async def verify_managed_pins(self, shortcut_pin: ManagedComponentPin | None = None) -> bool:
        """Refuse a new root if the build's managed skills or bindings are stale."""
        from chrys.service.plugins.resolver import verify_managed_admission

        loaded = self._current.loaded
        if loaded is None:
            return False
        provider = loaded.skills_provider
        pins = provider.managed_pins() if provider is not None else None
        if pins is None and shortcut_pin is None and loaded.plugin_admission is None:
            return True

        verified = await run_abandonable(
            "icode-plugin-authorization",
            verify_managed_admission,
            loaded.runtime.platform.config_dir,
            loaded.runtime.cwd,
            skill_pins=pins,
            admission=loaded.plugin_admission,
            extensions=self._current.manifest.runtime_details.extensions,
            shortcut_pin=shortcut_pin,
        )
        return verified and self._current.loaded is loaded

    async def refresh(self, *, update_active_turn: bool = False) -> None:
        """Refresh runtime skills and optionally update the active reminder snapshot."""
        session_id = self._session.session_id
        staged = await self.stage_refresh()
        if staged is None:
            return
        committed = self.commit_staged_refresh(staged, suppress_provider_errors=True)
        if committed is None:
            return
        await self.publish_committed_refresh(committed, session_id=session_id)
        if update_active_turn and self._current.loaded is not None:
            self._current.loaded.reminder_middleware.update_skill_catalog_for_active_turn()

    async def stage_refresh(self) -> StagedRuntimeSkillRefresh | None:
        """Discover runtime skills without mutating live provider or host runtime state."""
        provider = self._current.loaded.skills_provider if self._current.loaded is not None else None
        if provider is None:
            return None
        try:
            staged = await provider.stage_context_refresh()
        except Exception:
            logger.exception("Failed to stage runtime skill refresh")
            return None
        return StagedRuntimeSkillRefresh(
            provider=provider,
            context=staged,
            warnings=list(staged.warnings),
            skill_names=staged.skill_names(),
            skill_sources=staged.skill_sources(),
            skill_details=staged.skill_details(),
            skill_catalog=staged.render_catalog_reminder(),
        )

    def commit_staged_refresh(
        self,
        staged: StagedRuntimeSkillRefresh | None,
        *,
        suppress_provider_errors: bool = False,
    ) -> CommittedSkillRefresh | None:
        """Commit a staged runtime skill refresh synchronously to the captured owner."""
        if staged is None:
            return None
        try:
            warnings = staged.provider.commit_context_refresh(staged.context)
        except Exception:
            if not suppress_provider_errors:
                raise
            logger.exception("Failed to refresh runtime skills")
            return None
        manifest = self._loader.apply_skill_refresh(
            skill_names=list(staged.skill_names),
            skill_sources={source: list(names) for source, names in staged.skill_sources.items()},
            skill_details=list(staged.skill_details),
        )
        return CommittedSkillRefresh(warnings=warnings, manifest=manifest)

    def commit_for_input(
        self,
        staged: StagedRuntimeSkillRefresh,
        middleware: SystemReminderMiddleware,
        target: CurrentRunReminderTarget,
    ) -> CommittedSkillRefresh | None:
        """Update a validated run's catalog only after its skill refresh succeeds."""
        try:
            committed = self.commit_staged_refresh(staged)
        except Exception:
            logger.exception("Failed to commit runtime skills for pending input")
            return None
        if committed is None or not middleware.set_skill_catalog_for_current_run(target, staged.skill_catalog):
            return None
        return committed

    async def publish_committed_refresh(
        self,
        committed: CommittedSkillRefresh | None,
        *,
        session_id: str | None,
    ) -> None:
        """Publish captured warnings and manifest values for one committed refresh."""
        if committed is None:
            return
        await publish_skill_warnings(self._bus, committed.warnings, session_id=session_id)
        await self._publish_runtime_update(committed.manifest, session_id=session_id)

    async def _publish_runtime_update(self, manifest: AgentManifest, *, session_id: str | None) -> None:
        """Publish the current runtime catalog."""
        await self._bus.publish(manifest.runtime_update(session_id), isolate_handler_cancellation=True)
