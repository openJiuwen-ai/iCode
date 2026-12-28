# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Disk profile candidates for one rebuild. Live registries retain their identity."""

from __future__ import annotations

import asyncio
import os
import tempfile
from contextlib import nullcontext
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.foundation.config.errors import ConfigError
from chrys.foundation.i18n import DisplayPath, DisplaySequence, MessageRef, msg
from chrys.foundation.platform.files import publish_file_no_replace, replace_with_retry
from chrys.service.profiles.agents.loader import scan_profile_dir as scan_agents
from chrys.service.profiles.agents.registry import (
    BUILTIN_PROFILE_NAMES,
    AgentProfileRegistry,
    is_managed_agent_name,
    legacy_profile_id,
    resolve_launch_profile,
)
from chrys.service.profiles.agents.serializer import profile_directory_lock
from chrys.service.profiles.file_scan import profile_fingerprint
from chrys.service.profiles.models.loader import scan_profile_dir as scan_models
from chrys.service.profiles.models.registry import ModelProfileRegistry

if TYPE_CHECKING:
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.profiles.file_scan import ProfileDirScan
    from chrys.service.profiles.models.schema import ModelProfile

_DIRECTORY_FAILED = msg(
    "profiles.reload_directory_failed", fallback="Cannot list {path}. The profile directories were not reloaded."
)
_STALE = msg("profiles.reload_stale", fallback="Profiles changed while reloading. Run /reload again.")
_INVALID = msg("profiles.reload_invalid", fallback="Skipped invalid or unreadable profile files: {paths}")
_KEPT = msg("profiles.reload_kept", fallback="Kept the last loaded version of these profile files: {paths}")
_NORMALIZE_FAILED = msg("profiles.reload_normalize_failed", fallback="Could not normalize {path}: {reason}")
_FILE_CHANGED = msg(
    "profiles.reload_file_changed", fallback="The profile file changed before it could be normalized: {path}"
)
_FILE_CONFLICT = msg(
    "profiles.reload_file_conflict",
    fallback="Could not register {path} under its profile name. Check for a conflicting filename.",
)
_DISK_CHANGES = msg("profiles.reload_disk_changes", fallback="Profile files already changed: {changes}")
_CHANGED = msg("profiles.reload_changed", fallback="Reloaded agent and model profile definitions.")


class ProfileReload:
    """Capture shared definitions on their owning loop, prepare and normalize off-thread."""

    def __init__(self, agents: AgentProfileRegistry | None, models: ModelProfileRegistry | None) -> None:
        self._live_agents = agents
        self._live_models = models
        self._versions = (agents.revision if agents else None, models.revision if models else None)
        self.agents = agents.reload_base() if agents else None
        self.models = models.reload_base() if models else None
        self._old_agents = {p: agents.get(key) for p, key in agents.sources.items()} if agents else {}
        self._old_fingerprints = agents.source_fingerprints.copy() if agents else {}
        self._old_models = models.sources.copy() if models else {}
        self._source_successors: dict[tuple[str, str], AgentProfile | None] = {}
        self._agent_files: ProfileDirScan[AgentProfile] | None = None
        self._model_files: ProfileDirScan[ModelProfile] | None = None
        self._rewrites: list[AgentProfile] = []
        self.report: list[MessageRef] = []
        self._old_definitions = (
            {p.name: p for p in agents.list_profiles(include_sub_agent_only=True)} if agents else {},
            {p.id: p for p in models.list_profiles()} if models else {},
        )
        self.completed_changes: list[str] = []

    def check_versions(self) -> None:
        if self._versions != (
            self._live_agents.revision if self._live_agents else None,
            self._live_models.revision if self._live_models else None,
        ):
            raise ConfigError(_STALE.bind())

    @classmethod
    async def refresh_bound(cls, agents: AgentProfileRegistry | None, models: ModelProfileRegistry | None) -> None:
        """Serialize only the refresh step for sessions sharing either registry."""
        # Capture versions only after the preceding refresh has installed its view.
        # Edits still advance the revision and must invalidate an in-flight scan.
        async with (
            agents.refresh_lock if agents is not None else nullcontext(),
            models.refresh_lock if models is not None else nullcontext(),
        ):
            bound = cls(agents, models)
            await asyncio.to_thread(bound.prepare_bound_refresh)
            bound.check_versions()
            bound.install()

    def prepare_bound_refresh(self) -> None:
        """Ordinary settings changes refresh the host's files before rebuilding."""
        directory = self.agents.user_directory if self.agents is not None else None
        with profile_directory_lock(directory) if directory is not None else nullcontext():
            self.scan(bound_only=True)
            self._normalize()

    def scan(self, *, read_only: bool = False, bound_only: bool = False) -> None:
        """An embedded session must not import unrelated profiles from the host defaults."""
        kept: list[str] = []
        skipped: list[str] = []
        if self.models is not None:
            directory = self.models.user_directory if bound_only else self.models.directory
            files = scan_models(directory, tracked_paths=self._old_models)
            self._model_files = files
            if files.directory_error is not None:
                raise ConfigError(_DIRECTORY_FAILED.bind(path=DisplayPath(self.models.directory)))
            loaded = dict(files.loaded)
            sources = []
            for path in files.fingerprints:
                model = loaded.get(path)
                if model is None:
                    location = f"{path} [{files.invalid[path].location}]"
                    model = self._old_models.get(path)
                    if model is None:
                        skipped.append(location)
                        continue
                    kept.append(location)
                if path.parent == directory:
                    sources.append((path, model))
                elif model.id == self._old_models[path].id:
                    # Keep only the saved identity. The bound directory takes precedence.
                    self.models.register(model, source=path)
            self.models.register_sources(sources)
        if self.agents is not None:
            directory = self.agents.user_directory if bound_only else self.agents.directory
            scan = scan_agents(directory, tracked_paths=self._old_agents)
            self._agent_files = scan
            if scan.directory_error is not None:
                raise ConfigError(_DIRECTORY_FAILED.bind(path=DisplayPath(self.agents.directory)))
            keep_plan = (
                bool(scan.invalid)
                or self.agents.get("Plan") is not None
                or any(p.name == "Plan" for _, p in scan.loaded)
            )
            # Register individually saved files first. Bound definitions take
            # precedence but keep the other source tracked for future reloads.
            for path, agent in scan.loaded:
                if path.parent != directory:
                    old = self._old_agents[path]
                    if old is not None and agent.name == old.name:
                        self.agents.register(agent, source=path, fingerprint=scan.fingerprints[path])
            for path, agent in scan.loaded:
                if path.parent != directory:
                    continue
                # Read-only scans can recover a built-in ID but cannot persist a new custom one.
                needs_id = not agent.id and (not read_only or agent.name in BUILTIN_PROFILE_NAMES)
                if needs_id:
                    agent.id = legacy_profile_id(agent.name)
                refs = agent.sub_agents.agents
                drop_plan = not keep_plan and any(ref.profile == "Plan" for ref in refs)
                if drop_plan:
                    agent.sub_agents.agents = [ref for ref in refs if ref.profile != "Plan"]
                if needs_id or drop_plan:
                    self._rewrites.append(agent)
                self.agents.register(agent, source=path, fingerprint=scan.fingerprints[path])
            for path, issue in scan.invalid.items():
                location = f"{path} [{issue.location}]"
                if self.agents.retain_invalid(path, self._old_agents.get(path), self._old_fingerprints):
                    kept.append(location)
                else:
                    skipped.append(location)
            # A first read-only discovery has no installed files to preserve.
            if not read_only or self._old_agents:
                self.agents.check_partial_reload(self._old_definitions[0], scan.invalid)
            # Preserve the input paths: normalization may rename these files before
            # the launch agent is resolved. An absent tracked source cannot match by name.
            self._source_successors = {
                (old.name, old.id): self.agents.get(self.agents.sources[path]) if path in self.agents.sources else None
                for path, old in self._old_agents.items()
                if old is not None
            }
        for definition, paths in ((_KEPT, kept), (_INVALID, skipped)):
            if paths:
                self.report.append(definition.bind(paths=DisplaySequence(tuple(paths))))
        definitions = (
            {p.name: p for p in self.agents.list_profiles(include_sub_agent_only=True)} if self.agents else {},
            {p.id: p for p in self.models.list_profiles()} if self.models else {},
        )
        if self._old_definitions != definitions:
            self.report.append(_CHANGED.bind())

    def normalize(self) -> None:
        if self._agent_files is None or self._agent_files.directory is None:
            self._normalize()
            return
        try:
            with profile_directory_lock(self._agent_files.directory):
                self._normalize()
        except OSError as exc:
            raise ConfigError(
                _NORMALIZE_FAILED.bind(path=DisplayPath(self._agent_files.directory), reason=str(exc)),
                hint=self.changes_hint(),
            ) from exc

    def _normalize(self) -> None:
        """Recheck disk inputs *after* the build, before applying any agent migrations."""
        if self.models is not None and self._model_files is not None:
            current = scan_models(self._model_files.directory, tracked_paths=self._old_models)
            if current.directory_error or current.fingerprints != self._model_files.fingerprints:
                raise ConfigError(_STALE.bind())
        if self.agents is None or self._agent_files is None:
            return
        directory = self._agent_files.directory
        current_agents = scan_agents(directory, tracked_paths=self._old_agents)
        if current_agents.directory_error or current_agents.fingerprints != self._agent_files.fingerprints:
            raise ConfigError(_STALE.bind())
        if directory is None:
            return
        originals = [(p, a) for p, a in self._agent_files.loaded if p.parent == directory]
        expected = {p: digest for p, digest in self._agent_files.fingerprints.items() if p.parent == directory}

        def failure(path: Path, reason: str = "", *, conflict: bool = False) -> ConfigError:
            source = DisplayPath(path)
            display = (
                _NORMALIZE_FAILED.bind(path=source, reason=reason)
                if reason
                else (_FILE_CONFLICT if conflict else _FILE_CHANGED).bind(path=source)
            )
            return ConfigError(display, hint=self.changes_hint())

        def publish(source: Path, target: Path, replacement: Path | None = None) -> None:
            # Take ownership of the exact directory entry before validating it.
            # An editor can create a new source while it is parked. Only private
            # paths may be unlinked, and neither publication nor recovery overwrites.
            parked = None
            keep_parked = False
            try:
                descriptor, name = tempfile.mkstemp(dir=directory, prefix=f".{source.name}.", suffix=".reload")
                parked = Path(name)
                os.close(descriptor)
                replace_with_retry(source, parked)
                try:
                    if expected.get(source) is None or profile_fingerprint(parked) != expected[source]:
                        raise failure(source)
                    publish_file_no_replace(replacement or parked, target)
                except BaseException:
                    try:
                        publish_file_no_replace(parked, source)
                    except OSError:
                        keep_parked = True
                        self.completed_changes.append(str(parked))
                    raise
            except OSError as exc:
                raise failure(source, exc.strerror or str(exc)) from exc
            finally:
                if parked is not None and not keep_parked:
                    parked.unlink(missing_ok=True)

        def move(source: Path, target: Path) -> None:
            publish(source, target)
            self.completed_changes.append(f"{source.name} → {target.name}")
            expected[target] = expected.pop(source)

        try:
            with profile_directory_lock(directory):
                self.check_versions()
                ready = self.agents.canonicalize_profile_files(originals, directory, move=move)
                ready_ids = {id(profile) for _, profile in ready}
                for path, profile in originals:
                    if id(profile) not in ready_ids:
                        raise failure(path, conflict=True)
                for path, _ in originals:
                    self.agents.sources.pop(path, None)
                self.agents.sources.update({path: profile.name for path, profile in ready})
                before_migration = scan_agents(directory)
                if before_migration.directory_error or before_migration.fingerprints != expected:
                    changed_path = next(
                        (
                            path
                            for path in sorted(expected.keys() | before_migration.fingerprints.keys())
                            if (path in expected, expected.get(path))
                            != (path in before_migration.fingerprints, before_migration.fingerprints.get(path))
                        ),
                        directory,
                    )
                    raise failure(changed_path)
                backups = self.agents.migrate_builtin_prompts()
                if backups:
                    migrated = scan_agents(directory)
                    migrated_names: set[str] = set()
                    for path, profile in migrated.loaded:
                        if (self.agents.is_builtin(profile.name) or profile.name in backups) and expected.get(
                            path
                        ) != migrated.fingerprints[path]:
                            migrated_names.add(profile.name)
                            self.agents.register(profile, source=path)
                            expected[path] = migrated.fingerprints[path]
                    self._rewrites = [p for p in self._rewrites if p.name not in migrated_names]
                    self.completed_changes.extend(f"{name}.yaml" for name in backups)
                if self._rewrites:
                    ready_paths = {id(profile): path for path, profile in ready}
                    try:
                        staging_dir = tempfile.TemporaryDirectory(dir=directory, prefix=".icode-reload-")
                    except OSError as exc:
                        raise failure(ready_paths[id(self._rewrites[0])], exc.strerror or str(exc)) from exc
                    with staging_dir as staging:
                        for profile in self._rewrites:
                            path = ready_paths[id(profile)]
                            try:
                                replacement = self.agents.save(profile, target_dir=Path(staging))
                                digest = profile_fingerprint(replacement)
                                if digest is None:
                                    raise failure(path)
                                publish(path, path, replacement)
                            except (ValueError, OSError) as exc:
                                raise failure(path, str(exc)) from exc
                            expected[path] = digest
                            self.completed_changes.append(path.name)
                if self.completed_changes:
                    final_files = scan_agents(directory)
                    if final_files.directory_error or final_files.fingerprints != expected:
                        raise ConfigError(_STALE.bind(), hint=self.changes_hint())
                    self.agents.source_fingerprints.update(
                        (agent.name, final_files.fingerprints[path]) for path, agent in final_files.loaded
                    )
        except ConfigError as exc:
            exc.display_hint = self.changes_hint()
            raise
        except OSError as exc:
            raise failure(Path(exc.filename) if exc.filename else directory, exc.strerror or str(exc)) from exc

    def changes_hint(self) -> MessageRef | None:
        if self.completed_changes:
            return _DISK_CHANGES.bind(changes=DisplaySequence(tuple(self.completed_changes)))
        return None

    def updated_agent(self, previous: AgentProfile) -> AgentProfile | None:
        if self.agents is None:
            return None
        if is_managed_agent_name(previous.name):
            managed = self.agents.managed.get(previous.name)
            return managed if managed is not None and managed.id == previous.id else None
        match = self.agents.get_native_profile(previous.name, previous.id) if previous.id else None
        # A user override can have its builtin's ID. Renaming the file's agent
        # can reveal that builtin while the user's definition continues under a new ID.
        if match is not None and match.name in self.agents.sources.values():
            return match
        # A builtin and its same-name override can legitimately have different IDs.
        if match is None and self.agents.is_builtin(previous.name):
            match = self.agents.get(previous.name)
        identity = (previous.name, previous.id)
        if identity in self._source_successors:
            return self._source_successors[identity] or match
        return match if previous.id else self.agents.get(previous.name)

    def updated_launch_agent(
        self, previous: AgentProfile | str | None, default_agent: str
    ) -> AgentProfile | str | None:
        if previous is None or self.agents is None:
            return previous
        if isinstance(previous, str):
            return resolve_launch_profile(self.agents, previous) or previous
        # A temporary fallback must not replace the user's source-pinned choice.
        if is_managed_agent_name(previous.name):
            return previous
        updated = self.updated_agent(previous)
        if updated is not None and updated in self.agents.list_profiles():
            return updated
        return resolve_launch_profile(self.agents, default_agent) or previous

    def install(self) -> None:
        if self._live_agents is not None and self.agents is not None:
            self._live_agents.install_reload(self.agents)
        if self._live_models is not None and self.models is not None:
            self._live_models.install_reload(self.models)
