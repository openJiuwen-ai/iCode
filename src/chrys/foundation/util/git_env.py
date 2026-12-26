# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Process environments isolated from repository-selecting Git variables."""

from __future__ import annotations

import contextlib
import os
from collections.abc import Generator
from pathlib import Path


def isolated_git_env(ceiling: Path | None) -> dict[str, str]:
    """Process env without inherited repository-selecting git variables, bounded at *ceiling*.

    Drops what ``git rev-parse --local-env-vars`` lists (``GIT_DIR``,
    ``GIT_WORK_TREE``, ``GIT_INDEX_FILE``, ``GIT_COMMON_DIR``, config injection
    via ``GIT_CONFIG_PARAMETERS`` / ``GIT_CONFIG_COUNT`` …) plus discovery
    knobs; user-level settings such as ``GIT_CONFIG_GLOBAL`` or author identity
    stay. With *ceiling* set, git never looks for a repository in *ceiling* or
    any folder above it, unless it runs in that folder itself.
    """
    env = {key: value for key, value in os.environ.items() if not _is_repo_selecting_git_var(key)}
    if ceiling is not None:
        env["GIT_CEILING_DIRECTORIES"] = _ceilings(ceiling)
    return env


@contextlib.contextmanager
def isolated_git_process_env(ceiling: Path) -> Generator[None]:
    """Limit this process's own env as :func:`isolated_git_env` limits a child's, for the block.

    For an agent session: its shell commands, hooks and MCP servers copy
    ``os.environ`` when they start, so a ``GIT_DIR`` the caller exported would
    point the agent's git at the caller's repository. The process env is
    shared, so only one block may be open at a time.
    """
    saved = {key: value for key, value in os.environ.items() if _is_repo_selecting_git_var(key)}
    for key in saved:
        del os.environ[key]
    os.environ["GIT_CEILING_DIRECTORIES"] = _ceilings(ceiling)
    try:
        yield
    finally:
        for key in [key for key in os.environ if _is_repo_selecting_git_var(key)]:
            del os.environ[key]
        os.environ.update(saved)


_REPO_SELECTING_GIT_VARS = frozenset(
    {
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CEILING_DIRECTORIES",
        "GIT_COMMON_DIR",
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_DIR",
        "GIT_DISCOVERY_ACROSS_FILESYSTEM",
        "GIT_GRAFT_FILE",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_NAMESPACE",
        "GIT_NO_REPLACE_OBJECTS",
        "GIT_OBJECT_DIRECTORY",
        "GIT_PREFIX",
        "GIT_REPLACE_REF_BASE",
        "GIT_SHALLOW_FILE",
        "GIT_WORK_TREE",
    }
)


def _is_repo_selecting_git_var(name: str) -> bool:
    upper = name.upper()
    return upper in _REPO_SELECTING_GIT_VARS or upper.startswith(("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"))


def _ceilings(ceiling: Path) -> str:
    # Git ignores a ceiling it runs in, so a lone one stops nothing after a single `cd ..`.
    return os.pathsep.join(str(folder) for folder in (ceiling, *ceiling.parents))
