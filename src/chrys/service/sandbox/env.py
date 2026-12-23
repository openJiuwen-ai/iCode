# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Environment hygiene for shell execution.

A shell command can be changed by variables it inherits before it starts: shell
startup hooks, language startup hooks, dynamic-loader injection, and tool
configuration that names another program. The same names are sent as exec
removal requests when a command runs in the sandbox, so the host path and the
sandbox child start from the same clean base.
"""

from __future__ import annotations

from collections.abc import Mapping

APPROVAL_SAFE_ENV_DROP = frozenset(
    {
        # Shell startup/expansion hooks.
        "BASH_ENV",
        "BASHOPTS",
        "CDPATH",
        "ENV",
        "GLOBIGNORE",
        "IFS",
        "SHELLOPTS",
        "ZDOTDIR",
        # Tool configuration that can turn a read-only command into an exec.
        "GIT_ASKPASS",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_EXTERNAL_DIFF",
        "LESS",
        "LESSCLOSE",
        "LESSOPEN",
        "RIPGREP_CONFIG_PATH",
        "SSH_ASKPASS",
        # Language startup hooks that run before the requested program.
        "JAVA_TOOL_OPTIONS",
        "NODE_OPTIONS",
        "NODE_PATH",
        "PERL5LIB",
        "PERL5OPT",
        "PYTHONHOME",
        "PYTHONPATH",
        "PYTHONSTARTUP",
        "RUBYLIB",
        "RUBYOPT",
        "_JAVA_OPTIONS",
        # Dynamic-loader injection.
        "DYLD_FRAMEWORK_PATH",
        "DYLD_INSERT_LIBRARIES",
        "DYLD_LIBRARY_PATH",
        "LD_AUDIT",
        "LD_LIBRARY_PATH",
        "LD_PRELOAD",
    }
)
"""Variables removed before a command or sandbox server process starts."""

APPROVAL_SAFE_ENV_DROP_PREFIXES = ("BASH_FUNC_", "GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_")
"""Exported-function and Git environment-config families with dynamic names."""


def scrub_env(env: Mapping[str, str]) -> dict[str, str]:
    """Return *env* without the shell, loader, and Git parameter variables."""
    return {
        name: value
        for name, value in env.items()
        if name not in APPROVAL_SAFE_ENV_DROP and not name.startswith(APPROVAL_SAFE_ENV_DROP_PREFIXES)
    }
