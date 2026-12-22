# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Skills adapter — converts chrys SkillsConfig into a ChrysSkillsProvider.

Composes the chrys-owned skills stack:

* File-based skills are discovered by :mod:`chrys.service.skills.loader`
  (``SKILL.md`` frontmatter plus recursive, extension-based resource/script
  discovery up to the loader's ``search_depth``). The first ``SKILL.md`` on a
  branch owns all nested content; load failures for discovered roots surface
  as TUI warnings carrying the actual reason.
* Inline YAML skills become :class:`chrys.service.skills.model.Skill`
  instances with synthesized XML content.
* Both are merged and deduplicated (file skills win) before being served
  to :class:`ChrysSkillsProvider` through an async loader callable.

The provider's :meth:`initialize` is awaited inside
:func:`create_skills_provider` so callers can synchronously query
``skill_names()`` / ``skill_sources()`` / ``skill_details()`` right after the
provider is built, even though discovery is otherwise lazy/per-refresh.
"""

from __future__ import annotations

import logging
import os
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.foundation import guard
from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.models.workspace import path_identity
from chrys.foundation.platform.paths import is_absolute_path, resolve_cross_platform_path
from chrys.foundation.util.abandonable import run_abandonable
from chrys.service.skills.loader import (
    SKILL_FILE_NAME,
    build_inline_skill_content,
    discover_file_skills,
    validate_skill_metadata,
)
from chrys.service.skills.model import (
    Skill,
    SkillLoadFailure,
    SkillLoadFailureCategory,
    SkillProviderWarning,
    SkillResource,
)
from chrys.service.skills.provider import ChrysSkillsProvider, StagedSkillRefresh
from chrys.service.skills.runner import SubprocessScriptRunner

if TYPE_CHECKING:
    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.service.plugins.resolver import ManagedSkillEntry
    from chrys.service.profiles.agents.schema import SkillConfig, SkillsConfig
    from chrys.service.skills.discovery import SkillDiscoveryScope

logger = logging.getLogger(__name__)


SKILLS_STATIC_PROMPT = """\
## Skills
Use the skill the user requests. For automatic matching, choose the most specific
description that fits from the latest skill catalog in system reminders.
Use an unlisted skill only when the user explicitly requests it by name, via
`/skill-name` or in prose. Call `load_skill` by that name even if the catalog is empty.
Call `load_skill` before using a skill's resources or scripts. Check the catalog
for revisions and do not reload unchanged skills unless requested.

Use `read_skill_resource` for references and `run_skill_script` for scripts,
not file or shell tools. Preserve names and directory prefixes exactly:
- `skill_name`: "style-guide", not "style-guide.md".
- `resource_name`: "references/FAQ.md", not "FAQ.md".
{runner_instructions}
## Constraints
Do not probe script existence; the runner resolves and validates paths and handles
interpreters, timeouts, approval, and provenance. It is not a security sandbox:
scripts retain the user's file/network/process privileges and most environment
variables. Run executable skills only from trusted sources.
Scripts default to the primary workspace. For package-relative paths, use the
absolute skill_dir returned by `load_skill`. An explicit cwd must be absolute.
"""


def _build_inline_skill(config: SkillConfig) -> tuple[Skill, list[SkillProviderWarning]]:
    """Convert a chrys inline ``SkillConfig`` into a chrys :class:`Skill`.

    Only resources with inline ``content`` are translatable.  File-backed
    inline resources (those declared with a ``path``) and inline scripts
    cannot be expressed without a parent ``SKILL.md`` directory, so they are
    dropped and reported through the returned warnings (also logged).

    Raises:
        ValueError: If the skill name or description fails specification
            validation.
    """
    error = validate_skill_metadata(config.name, config.description)
    if error:
        raise ValueError(error)

    resources = [
        SkillResource(
            name=r.name,
            description=r.description or None,
            content=r.content,
        )
        for r in config.resources
        if r.content  # only inline content resources are representable
    ]

    warnings: list[SkillProviderWarning] = []
    skipped_path_resources = [r.name for r in config.resources if r.path and not r.content]
    if skipped_path_resources:
        warnings.append(
            SkillProviderWarning(
                code="skill_load_error",
                message=(
                    f"Inline skill '{config.name}' references resources by path without content "
                    f"({', '.join(skipped_path_resources)}); file-based inline resources are not supported. "
                    "Move the skill into a SKILL.md directory to expose those files."
                ),
            )
        )
    if config.scripts:
        warnings.append(
            SkillProviderWarning(
                code="skill_load_error",
                message=(
                    f"Inline skill '{config.name}' declares {len(config.scripts)} script(s); "
                    "inline file-backed scripts are not supported. Move the skill into a SKILL.md "
                    "directory listed under skills.paths to expose its scripts."
                ),
            )
        )
    for warning in warnings:
        logger.warning(warning.message)

    skill = Skill(
        name=config.name,
        description=config.description,
        content=build_inline_skill_content(
            name=config.name,
            description=config.description,
            instructions=config.instructions,
            resources=resources,
        ),
        resources=resources,
    )
    return skill, warnings


_INVALID_SWITCH_WARNING_SUFFIX = (
    "has an invalid disable-model-invocation value; treating as true "
    "(hidden from automatic matching, still invocable by name)."
)
_INVALID_SWITCH_FILE_MESSAGE = msg(
    "builder.skill_invalid_switch_file",
    fallback=(
        "Skill '{target}' ({source}) has an invalid disable-model-invocation value; "
        "treating as true (hidden from automatic matching, still invocable by name)."
    ),
)
_INVALID_SWITCH_MANAGED_MESSAGE = msg(
    "builder.skill_invalid_switch_managed",
    fallback=(
        "Skill '{target}' has an invalid disable-model-invocation value; "
        "treating as true (hidden from automatic matching, still invocable by name)."
    ),
)
_INVALID_SWITCH_CONFLICT_MESSAGE = msg(
    "builder.skill_invalid_switch_conflict",
    fallback="Skill '{target}' has conflicting disable-model-invocation keys; skipping skill.",
)


def _invalid_switch_warning(target: str, source: str | None = None) -> str:
    location = f" ({source})" if source else ""
    return f"Skill '{target}'{location} {_INVALID_SWITCH_WARNING_SUFFIX}"


def _invalid_switch_display(target: str, source: str | None = None) -> MessageRef:
    if source is None:
        return _INVALID_SWITCH_MANAGED_MESSAGE.bind(target=target)
    return _INVALID_SWITCH_FILE_MESSAGE.bind(target=target, source=source)


class _FileSkillLoadTracker:
    """Accumulates committed per-provider file-skill diagnostics as TUI warnings.

    Each failing directory is reported once per finite reason category for the
    provider lifetime: switch-conflict and malformed-switch failures have
    separate categories while all general load failures share the historical
    category, so a committed failure followed by a different switch failure
    warns again without keying on dynamic reason text. Fixing and later
    repeating the same category stays deduped for that provider lifetime.
    Invalid switches keep their independent per-path dedupe. Staged snapshots
    carry their own failures, so a discarded refresh records nothing.
    """

    def __init__(self) -> None:
        self._warned_skill_failures: set[tuple[str, SkillLoadFailureCategory]] = set()
        self._warned_invalid_switches: set[str] = set()

    def record_committed(self, staged: StagedSkillRefresh) -> list[SkillProviderWarning]:
        warnings: list[SkillProviderWarning] = []
        for failure in staged.failures:
            failure_key = (failure.skill_dir, failure.category)
            if failure_key in self._warned_skill_failures:
                continue
            self._warned_skill_failures.add(failure_key)
            skill_dir = Path(failure.skill_dir)
            message = f"Skill '{skill_dir.name}' failed to load — {failure.reason} ({skill_dir / SKILL_FILE_NAME})."
            logger.warning(message)
            warnings.append(
                SkillProviderWarning(
                    code="skill_load_error",
                    message=message,
                    display_message=failure.display_message,
                )
            )
        for skill in staged.skills:
            if not skill.invalid_disable_model_invocation or skill.path is None:
                continue
            if skill.path in self._warned_invalid_switches:
                continue
            self._warned_invalid_switches.add(skill.path)
            source = str(Path(skill.path) / SKILL_FILE_NAME)
            message = _invalid_switch_warning(skill.name, source)
            logger.warning(message)
            warnings.append(
                SkillProviderWarning(
                    code="invalid_skill_switch",
                    message=message,
                    display_message=_invalid_switch_display(skill.name, source),
                )
            )
        return warnings


def user_agents_dir() -> Path:
    """Return the shared user agents directory at ``~/.agents``.

    Cross-platform: resolves to ``<drive>:\\Users\\<user>\\.agents`` on Windows
    and ``~/.agents`` on POSIX via ``Path.home()``.  Callers append the relevant
    sub-directory (e.g. ``"skills"``).  Exposed as a module-level helper so
    tests can monkeypatch it to point at a temporary directory, and so the TUI
    can render the concrete path to the user.
    """
    return Path.home() / ".agents"


def _resolve_config_path(raw: str, runtime: SessionEnvironment | None) -> str:
    """Resolve a profile-configured skill path for discovery.

    Relative profile paths are workspace-relative when a ``SessionEnvironment`` is
    available. Returning canonical absolute paths via ``Path.resolve()`` keeps
    path de-duplication stable across equivalent profile entries.
    """
    expanded = os.path.expanduser(raw.strip())
    if runtime is not None and runtime.cwd:
        return resolve_cross_platform_path(expanded, base=runtime.cwd)
    return resolve_cross_platform_path(expanded)


def _is_absolute_config_path(raw: str) -> bool:
    """Return whether a profile-configured path is absolute after user expansion."""
    expanded = os.path.expanduser(raw.strip())
    return Path(expanded).is_absolute() or is_absolute_path(expanded)


def _collect_skill_paths(
    config: SkillsConfig, runtime: SessionEnvironment | None = None, *, workdir_skills_enabled: bool = False
) -> list[str]:
    """Merge profile skill paths with the default user/working directory skills directories.

    Auto-loaded locations:

    * ``~/.chrys/skills/`` — always included so Chrys-specific skills added
      later in a session can be discovered without an agent rebuild.
    * ``~/.agents/skills/`` — included when ``config.auto_load_user_agents_skills``
      is True.  This is a shared cross-tool skills directory opt-in per
      profile (default: True).
    * ``<runtime.cwd>/.agents/skills/`` — included when ``runtime`` is provided,
      the user's ``workdir.skills_enabled`` setting (*workdir_skills_enabled*)
      is on AND ``config.auto_load_cwd_agents_skills`` is True.  Reloaded
      automatically when the working directory or workspace changes because the agent
      is rebuilt with a fresh ``SessionEnvironment``.
    * Each existing reference folder's own ``.agents/skills/`` follows
      the working directory under the same gates, in committed workspace order.
    """
    # Local import: tests monkeypatch chrys.foundation.platform.get_platform, and a
    # module-level from-import would pin the unpatched function at import time.
    from chrys.foundation.platform import get_platform

    paths: list[str] = []
    seen: set[str] = set()

    def append_unique(path: str) -> None:
        if path not in seen:
            paths.append(path)
            seen.add(path)

    for raw in config.paths or []:
        append_unique(_resolve_config_path(raw, runtime))

    # Always-on: ~/.chrys/skills/. Include even when currently empty/missing so
    # a later turn can discover newly-added skills without rebuilding the agent.
    # Missing roots cost one is_dir() check per refresh, which is negligible.
    chrys_user_dir = get_platform().config_dir / "skills"
    append_unique(str(chrys_user_dir.expanduser().resolve()))

    # Opt-in (default on): ~/.agents/skills/.
    if config.auto_load_user_agents_skills:
        shared_dir = user_agents_dir() / "skills"
        append_unique(str(shared_dir.expanduser().resolve()))

    # Working directory trust (default off), then the profile opt-in (default on):
    # <cwd>/.agents/skills/.  Tied to the agent's SessionEnvironment (not
    # os.getcwd()) so it follows the workspace through soft-restarts triggered
    # by /chdir or the file picker.
    if runtime is not None and workdir_skills_enabled and config.auto_load_cwd_agents_skills and runtime.cwd:
        cwd_dir = Path(runtime.cwd) / ".agents" / "skills"
        append_unique(str(cwd_dir.expanduser().resolve()))
        # A reference folder may alias an existing source through links or filesystem casing.
        identities = {path_identity(path) for path in paths}
        for folder in runtime.workspace_folders:
            if not Path(folder).is_dir():
                continue
            skill_dir = str((Path(folder) / ".agents" / "skills").expanduser().resolve())
            identity = path_identity(skill_dir)
            if identity not in identities:
                append_unique(skill_dir)
                identities.add(identity)

    return paths


def _prepare_skill_paths(
    config: SkillsConfig, runtime: SessionEnvironment | None, *, workdir_skills_enabled: bool
) -> tuple[list[str], list[SkillProviderWarning]]:
    paths = _collect_skill_paths(config, runtime, workdir_skills_enabled=workdir_skills_enabled)
    warnings: list[SkillProviderWarning] = []
    missing_seen: set[str] = set()
    for raw in config.paths:
        # Optional relative paths must not suppress a warning for the same absolute path.
        if not _is_absolute_config_path(raw):
            continue
        resolved = _resolve_config_path(raw, runtime)
        if resolved in missing_seen:
            continue
        missing_seen.add(resolved)
        if not Path(resolved).is_dir():
            warnings.append(
                SkillProviderWarning(
                    code="skill_path_missing",
                    message=f"Skill path '{raw}' (resolved to '{resolved}') does not exist; skipping.",
                )
            )
    return paths, warnings


def _load_managed_text_skills(
    config_dir: Path,
    primary_cwd: str | None,
) -> tuple[tuple[ManagedSkillEntry, ...], list[SkillProviderWarning]]:
    """Load authorized text skills without executable scripts."""
    from chrys.service.plugins.errors import PluginError
    from chrys.service.plugins.resolver import resolve_effective_view

    warnings: list[SkillProviderWarning] = []
    try:
        view = resolve_effective_view(config_dir, primary_cwd=primary_cwd, kind="skill")
    except PluginError as exc:
        logger.warning("Managed plugin skills unavailable: %s", exc)
        warnings.append(SkillProviderWarning(code=exc.code, message=str(exc)))
        return (), warnings

    warnings.extend(
        SkillProviderWarning(code=diag.code, message=diag.message)
        for diag in view.diagnostics
        if diag.severity == "error"
    )

    warnings.extend(managed_skill_warnings(view.skills))
    return view.skills, warnings


def managed_skill_warnings(entries: tuple[ManagedSkillEntry, ...]) -> list[SkillProviderWarning]:
    """Report invalid or conflicting switches from a complete authorized selection."""
    warnings: list[SkillProviderWarning] = []
    for entry in entries:
        route = entry.pin.component_ref.qualified_route
        if entry.disable_model_invocation == "invalid":
            message = _invalid_switch_warning(route)
            display_message = _invalid_switch_display(route)
        elif entry.disable_model_invocation is None:
            message = f"Skill '{route}' has conflicting disable-model-invocation keys; skipping skill."
            display_message = _INVALID_SWITCH_CONFLICT_MESSAGE.bind(target=route)
        else:
            continue
        warnings.append(
            SkillProviderWarning(
                code="invalid_skill_switch",
                message=message,
                display_message=display_message,
            )
        )
    for warning in warnings:
        logger.warning(warning.message)
    return warnings


def _managed_skills(entries: tuple[ManagedSkillEntry, ...]) -> list[Skill]:
    loaded: list[Skill] = []
    for entry in entries:
        if entry.disable_model_invocation is None:
            continue
        resources = [SkillResource(name=name, content=data) for name, data in entry.resources]
        loaded.append(
            Skill(
                name=entry.alias or entry.skill_name,
                description=entry.description,
                content=entry.content,
                resources=resources,
                plugin_pin=entry.pin,
                disable_model_invocation=entry.disable_model_invocation is not False,
            )
        )
    return loaded


async def create_skills_provider(
    config: SkillsConfig,
    runtime: SessionEnvironment | None = None,
    session_dir: Path | None = None,
    *,
    workdir_skills_enabled: bool = False,
    discovery_scope: SkillDiscoveryScope | None = None,
    include_managed: bool = False,
    managed_snapshot: tuple[ManagedSkillEntry, ...] = (),
) -> tuple[ChrysSkillsProvider | None, list[SkillProviderWarning]]:
    """Create a ChrysSkillsProvider from chrys SkillsConfig.

    Args:
        config: Skill configuration from the agent profile.
        runtime: Optional ``SessionEnvironment`` used by the script runner as the
            default subprocess cwd when the agent does not supply ``cwd``.
        session_dir: Current session directory for recoverable script-output spills.
        managed_snapshot: Fixed workflow skills, shared by its nodes and their children.
        workdir_skills_enabled: The user's ``workdir.skills_enabled`` setting;
            the working directory and workspace reference folders' ``.agents/skills`` load only when it is on.
        discovery_scope: Optional build-local initial file discovery. It is
            never retained by the provider's runtime refresh callback.

    Returns ``(provider, warnings)`` where *warnings* collects any non-fatal
    errors (e.g. a single invalid skill that was skipped).  Empty
    configurations still return a provider so the static skill prompt and
    three skill tools remain stable across profile switches; startup failures
    return ``None``.

    Async because discovery runs eagerly once (off the event loop via
    a reader thread) so callers can query ``skill_names`` /
    ``skill_sources`` / ``skill_details`` synchronously during startup.
    """
    paths, warnings = await run_abandonable(
        "icode-skill-paths", _prepare_skill_paths, config, runtime, workdir_skills_enabled=workdir_skills_enabled
    )

    inline_skills: list[Skill] = []
    for s in config.inline:
        try:
            skill, inline_warnings = _build_inline_skill(s)
        except Exception as exc:
            message = f"Skipping invalid inline skill '{s.name}': {exc}"
            logger.warning(message)
            warnings.append(SkillProviderWarning(code="skill_load_error", message=message))
        else:
            inline_skills.append(skill)
            warnings.extend(inline_warnings)

    if include_managed:
        from chrys.foundation.platform import get_platform

        managed_config_dir = (runtime.platform if runtime else get_platform()).config_dir
        managed_snapshot, managed_warnings = await run_abandonable(
            "icode-managed-skills", _load_managed_text_skills, managed_config_dir, runtime.cwd if runtime else None
        )
        warnings.extend(managed_warnings)

    # Workflow admission reports invalid snapshot entries once per run with request_id.
    managed_skills = _managed_skills(managed_snapshot)
    runner = SubprocessScriptRunner(timeout=config.script_timeout, runtime=runtime, session_dir=session_dir)
    script_ext = tuple(config.script_extensions)
    tracker = _FileSkillLoadTracker()

    def _merge_skills(file_skills: list[Skill]) -> list[Skill]:
        merged: list[Skill] = []
        seen: set[str] = set()
        # Native file skills may refresh across turns; the fixed managed text skills set is
        # preserved for the build and re-checked for name collisions on every merge.
        for skill in (*file_skills, *inline_skills, *managed_skills):
            key = skill.name.casefold()
            if key in seen and skill.plugin_pin:
                skill = replace(skill, name=skill.model_name)
                key = skill.name.casefold()
            if key in seen:
                logger.warning(
                    "Duplicate skill name '%s': skill skipped in favor of existing skill",
                    skill.name,
                )
                continue
            seen.add(key)
            merged.append(skill)
        return merged

    workspace_roots = (runtime.cwd, *runtime.workspace_folders) if runtime and runtime.cwd else ()

    def _scan_skills() -> tuple[list[Skill], list[SkillLoadFailure]]:
        with guard.current().workspace_reads(workspace_roots):
            return discover_file_skills(paths, script_extensions=script_ext)

    async def _load_all_skills() -> StagedSkillRefresh:
        # Runtime refreshes deliberately never capture the initial discovery scope.
        file_skills: list[Skill] = []
        failures: list[SkillLoadFailure] = []
        if paths:
            file_skills, failures = await run_abandonable("icode-skills", _scan_skills)
        return StagedSkillRefresh(skills=_merge_skills(file_skills), failures=failures)

    try:
        provider = ChrysSkillsProvider(
            _load_all_skills,
            instruction_template=SKILLS_STATIC_PROMPT,
            script_runner=runner,
            warning_recorder=tracker.record_committed,
            managed_pins=tuple(entry.pin for entry in managed_snapshot)
            if include_managed or managed_snapshot
            else None,
        )
    except Exception as exc:
        message = f"Failed to initialize skills provider: {exc}"
        logger.warning(message)
        warnings.append(SkillProviderWarning(code="skill_load_error", message=message))
        return None, warnings

    # Eagerly trigger discovery so synchronous callers (TUI startup screen)
    # can read skill_names / skill_sources / skill_details without awaiting.
    try:
        if discovery_scope is None:
            warnings.extend(await provider.initialize())
        else:
            file_skills, failures = await discovery_scope.discover(
                paths, script_extensions=script_ext, workspace_roots=workspace_roots
            )
            initial = StagedSkillRefresh(skills=_merge_skills(file_skills), failures=failures)
            warnings.extend(await provider.initialize(initial=initial))
    except Exception as exc:
        message = f"Failed to discover skills: {exc}"
        logger.warning(message)
        warnings.append(SkillProviderWarning(code="skill_load_error", message=message))
        return None, warnings

    return provider, warnings
