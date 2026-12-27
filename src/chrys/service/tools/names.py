# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tool names already claimed when an agent adds MCP servers and then extensions."""

from __future__ import annotations

from typing import TYPE_CHECKING

from chrys.foundation.platform import get_platform

if TYPE_CHECKING:
    from collections.abc import Iterable

    from chrys.kernel import FunctionTool
    from chrys.service.mcp.adapter import MCPAdapter
    from chrys.service.tools.builtins.web.build import WebTools

_FIXED_CHRYS_TOOL_NAMES = frozenset(
    {
        # Built-in tools.
        "ask_user",
        "convert_document",
        "delete_session_tmp",
        "edit_file",
        "glob",
        "grep",
        "list_workspace_dirs",
        "read_file",
        "sleep",
        "sub_agent",
        "todo_write",
        "view_image",
        "write_file",
        # Context-management tools contributed at run time.
        "compress_context",
        "list_compressed_contexts",
        "recall_context",
        # Skill tools contributed at run time.
        "load_skill",
        "read_skill_resource",
        "run_skill_script",
    }
)


def chrys_reserved_tool_names() -> set[str]:
    """Return names that an enabled MCP catalog must not shadow.

    Shell tool names are platform-derived (for example ``zsh``, ``pwsh``, or
    ``git_bash``), so they are added at call time rather than frozen into a
    cross-platform constant.
    """
    platform = get_platform()
    return {
        *_FIXED_CHRYS_TOOL_NAMES,
        platform.shell.name,
        *(shell.name for shell in platform.extra_shells),
    }


def _active_names(tools: Iterable[FunctionTool], web: WebTools) -> set[str]:
    # Delegations are in the current tool list. Provider-hosted tools are not.
    return {tool.name for tool in tools} | web.hosted


def reserved_names_for_mcp(tools: Iterable[FunctionTool], web: WebTools) -> set[str]:
    """Protect built-in names even when the profile omits the corresponding tools."""
    return chrys_reserved_tool_names() | _active_names(tools, web)


def taken_names_for_extensions(tools: Iterable[FunctionTool], web: WebTools, mcp: MCPAdapter | None) -> set[str]:
    """Include deferred MCP tools and loading controls. Extension assembly adds the built-in reservations."""
    names = _active_names(tools, web)
    if mcp is not None:
        names.update(mcp.tool_namespace)
    return names


def reserved_delegation_names() -> set[str]:
    """Web aliases have kind-level approval rules even when their tool is disabled."""
    return chrys_reserved_tool_names() | {"web_search", "web_fetch"}
