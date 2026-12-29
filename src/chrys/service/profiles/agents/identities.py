# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read only the identities that can receive plugin attachments."""

from __future__ import annotations

import logging
from dataclasses import dataclass, replace
from threading import Lock
from typing import TYPE_CHECKING

from chrys.service.profiles.agents import loader
from chrys.service.profiles.agents.registry import (
    BUILTIN_PROFILE_NAMES,
    builtin_profile_paths,
    legacy_profile_id,
)
from chrys.service.profiles.agents.serializer import user_profiles_dir
from chrys.service.profiles.file_scan import (
    ProfileParseCache,
    is_projected_profile_view,
    profile_file_view,
    scan_profiles,
)

if TYPE_CHECKING:
    from pathlib import Path


@dataclass(frozen=True, slots=True)
class AgentIdentity:
    name: str
    id: str
    sub_agent_only: bool
    is_acp: bool
    children: tuple[str, ...]


# Keep neither YAML nor mutable profiles (including ACP env and MCP credentials).
# Each scan still lists and reads the files, including a rollback's projected bytes.
_MAX_IDENTITIES = 512
_identities: ProfileParseCache[AgentIdentity] = {}
_lock = Lock()
logger = logging.getLogger(__name__)


def _identity(path: Path, text: str) -> AgentIdentity:
    # Validate the entire document before projecting it. A malformed override
    # must shadow exactly the same profiles as in a read-only registry load.
    agent = loader._parse_profile(path, text)
    return AgentIdentity(
        agent.name,
        agent.id,
        agent.sub_agent_only,
        agent.acp is not None,
        tuple(ref.profile for ref in agent.sub_agents.agents),
    )


def read_agent_identities() -> dict[str, AgentIdentity]:
    """Apply registry precedence before filtering out ACP and missing IDs."""
    # Evict only after both scans. Eviction on each miss would cause an
    # ordered directory just over the limit to miss on every single file.
    with _lock:
        cache = _identities.copy()
    with profile_file_view(None):
        builtins = scan_profiles(
            None,
            _identity,
            loader.AgentProfileLoadError,
            skip_hidden=False,
            tracked_paths=builtin_profile_paths(),
            cache=cache,
        )
    agents = {agent.name: agent for _, agent in builtins.loaded}
    user = scan_profiles(user_profiles_dir(), _identity, loader.AgentProfileLoadError, skip_hidden=True, cache=cache)
    if user.directory_error is not None:
        raise user.directory_error
    for scan in (builtins, user):
        for path, issue in scan.invalid.items():
            logger.error("Skipping invalid agent profile %s: %s", path, issue.reason)
    # A rollback preview may reuse matching entries but must not evict the
    # live ones. Retain builtins first when the directory exceeds capacity.
    if not is_projected_profile_view():
        paths = [str(path) for scan in (builtins, user) for path, _ in scan.loaded]
        retained = {path: cache[path] for path in paths[:_MAX_IDENTITIES]}
        with _lock:
            _identities.clear()
            _identities.update(retained)
    for _, agent in user.loaded:
        if not agent.id and agent.name in BUILTIN_PROFILE_NAMES:
            agent = replace(agent, id=legacy_profile_id(agent.name))
        agents[agent.name] = agent
    return agents
