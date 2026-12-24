# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tool-name sets used by mutation tracking and event middleware."""

from __future__ import annotations

from chrys.foundation.tool_kinds import KIND_SHELL, KIND_SUB_AGENT

_FILE_TOOLS = frozenset({"edit_file", "write_file"})
"""Tool names whose target files should be snapshotted before/after execution."""

_IMPLICIT_WRITE_TOOLS = frozenset({"run_skill_script"})
"""Tools that run subprocesses which may implicitly modify workspace files.

These get git calibration (before/after diff) but NOT heuristic shell
scanning (no command string to parse).  Shell tools get both.
"""


def is_file_write_tool(tool_name: str, tool_kind: str) -> bool:
    """A delegation alias cannot identify a file to lock or snapshot."""
    return tool_kind != KIND_SUB_AGENT and tool_name in _FILE_TOOLS


def is_implicit_write_tool(tool_name: str, tool_kind: str) -> bool:
    """A delegation alias must not hold the window its child tools need."""
    return tool_kind != KIND_SUB_AGENT and tool_name in _IMPLICIT_WRITE_TOOLS


def uses_implicit_window(tool_name: str, tool_kind: str) -> bool:
    """Shells and script runners share the tracker's observation lock."""
    return tool_kind == KIND_SHELL or is_implicit_write_tool(tool_name, tool_kind)
