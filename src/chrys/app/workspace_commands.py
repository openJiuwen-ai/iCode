# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Parse slash commands and describe workspace choices."""

from __future__ import annotations

from chrys.foundation.i18n import DisplayBlock, msg
from chrys.service.workspaces.commands import WorkspaceCommand, WorkspaceCommandReply
from chrys.service.workspaces.registry import PRIMARY_IMMUTABLE

WORKSPACE = "workspace"
WORKSPACE_DESCRIPTION = msg("tui.commands.description.workspace", fallback="Switch, create, edit or delete workspaces")
COMMAND_UNAVAILABLE_RUNNING = msg(
    "tui.commands.unavailable_while_running",
    fallback="/{name} is not available while agent is running",
)
WORKSPACE_UPDATE_FAILED = msg("workspaces.commands.update_failed", fallback="Workspace update failed.")

_USAGE = msg(
    "workspaces.commands.usage",
    fallback="Usage\n{commands}",
    multiline=True,
)
_ACTION_USAGE = msg("workspaces.commands.action_usage", fallback="Usage: /workspace {syntax}")
_UNKNOWN_ACTION = msg(
    "workspaces.commands.unknown_action",
    fallback="Unknown workspace action “{action}”. Run /workspace for usage.",
)
ACP_LIST_ENTRY = msg("workspaces.commands.list_entry", fallback="{name} ({path})")
ACP_CURRENT_DELETED_LIST_ENTRY = msg(
    "workspaces.commands.current_deleted_list_entry", fallback="{name} (deleted) ({path}) — current workspace"
)
ACP_CURRENT_LIST_ENTRY = msg("workspaces.commands.current_list_entry", fallback="{name} ({path}) — current workspace")
ACP_CURRENT_UNSPECIFIED = msg("workspaces.commands.current_unspecified", fallback="Unspecified — current")
ACP_LIST_FOOTER = msg("workspaces.commands.list_footer", fallback="Run /workspace for usage.")
ACP_OPEN_PRIMARY_IN_EDITOR = msg(
    "workspaces.commands.open_primary_in_editor",
    fallback=(
        "The primary folder of workspace “{name}” is {path}. Open this folder in your editor, "
        "start a new conversation, then enter /workspace switch {name}."
    ),
)
ACP_MOVED = msg("workspaces.commands.moved", fallback="Moved to workspace “{name}”.")
ACP_ALREADY_IN_WORKSPACE = msg(
    "workspaces.commands.already_in_workspace", fallback="This session is already in workspace “{name}”."
)
ACP_MOVED_TO_UNSPECIFIED = msg("workspaces.commands.moved_to_unspecified", fallback="This session is Unspecified.")
ACP_MOVED_WITH_HISTORY = msg(
    "workspaces.commands.moved_with_history",
    fallback=(
        "Moved this session to workspace “{name}”. To start a new session in this workspace, "
        "start a new conversation in your editor, then enter /workspace switch {name}."
    ),
)
ACP_CREATED_AND_MOVED = msg(
    "workspaces.commands.created", fallback="Created workspace “{name}” and moved this session into it."
)

WORKSPACE_HINT = msg(
    "workspaces.commands.workspace_hint",
    fallback="{actions} …",
)

WORKSPACE_ACTIONS = {
    "switch": "[<name>]",
    "new": "<name>",
    "rename": "<new name>",
    "add-folder": "<path>",
    "remove-folder": "<path>",
    "delete": "<name>",
}


def parse_workspace_command(text: str) -> WorkspaceCommand | WorkspaceCommandReply | None:
    """Recognize /workspace, keeping folder paths literal and trimming names."""
    text = text.lstrip()
    trimmed = text.rstrip()
    if "\n" in trimmed or "\r" in trimmed:
        return None
    text = text.partition("\n")[0].partition("\r")[0]
    words = text.split(None, 1)
    # The fullwidth slash an IME types counts as "/", as in the TUI.
    if not words or words[0] not in {f"/{WORKSPACE}", f"\uff0f{WORKSPACE}"}:
        return None
    argument = words[1] if len(words) > 1 else ""
    if not argument:
        commands = "\n".join(f"/{WORKSPACE} {action} {syntax}".rstrip() for action, syntax in WORKSPACE_ACTIONS.items())
        return WorkspaceCommandReply((_USAGE.bind(commands=DisplayBlock(commands)), PRIMARY_IMMUTABLE.bind()))
    parts = argument.split(None, 1)
    action = parts[0]
    syntax = WORKSPACE_ACTIONS.get(action)
    if syntax is None:
        return WorkspaceCommandReply((_UNKNOWN_ACTION.bind(action=action),), error=True)
    if action in {"add-folder", "remove-folder"}:
        # The first whitespace after the action separates it from the literal path.
        value = argument[len(action) + 1 :]
    else:
        value = parts[1].strip() if len(parts) > 1 else ""
    if action != "switch" and bool(syntax) != bool(value):
        return WorkspaceCommandReply((_ACTION_USAGE.bind(syntax=f"{action} {syntax}".rstrip()),), error=True)
    return WorkspaceCommand(action, value)
