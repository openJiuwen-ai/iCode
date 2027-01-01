# Working directory

The working directory is the default location iCode uses for file operations and shell commands. Before asking an agent to edit code, save unsaved files and commit existing Git changes so you can easily review or revert edits.

## Choose a working directory at startup

Navigate to your working directory and launch iCode:

```shell
cd <working-directory>
icode
```

Or specify the directory with `-C` / `--workdir` without changing directories first:

```shell
icode -C <working-directory>
```

## Change the working directory during a session

When the agent is idle, click the current directory path at the bottom-right of the conversation area, or run `/chdir` to open the **Change Directory** dialog (you can also create a new folder there or pick from **Recent** under **Favorites**).

If you know the target path, switch directly:

```text
/chdir <working-directory>
```

`<working-directory>` can be absolute or relative. If it does not exist or is not a directory, iCode shows an error and keeps the current directory.

After switching, iCode reloads the active agent along with memory and skills from the new directory (skills load only when "Load working directory skills" is enabled). See [Configure memory](../configuration/memory.md) and [Install and use skills](../extensions/skills.md).

Switching directories in an Unspecified session preserves conversation history. When moving to an unrelated project, run `/new` first to avoid mixing project context.

## Workspaces

A workspace gives a name to a **primary folder**, optional **reference folders**, and their associated sessions. A session either belongs to a workspace or is **Unspecified** (using only its own working directory).

### Create, switch, and manage workspaces

1. Click the workspace label in the bottom status bar, or run `/workspace switch` to open the workspace picker.
2. Choose **New workspace…**, enter a name, select the primary folder, and use **Add folder…** for any reference folders (each reference folder must exist and cannot match, contain, or be inside the primary folder or another reference folder; duplicate folder sets are not allowed).
3. Click **Create**. If the current conversation already has messages or saved `/btw` answers, choose **Move this session**, **New session**, or **Cancel**.

Common actions:

- **Switch**: Pick a workspace from the picker or run `/workspace switch <name>`. Choose **Unspecified** to leave the workspace while staying in the current directory.
- **Edit and delete**: Click **Edit** on a row to rename the workspace or add/remove reference folders (create a new workspace to use a different primary folder). Click **Delete** to remove a workspace—its folders and conversations are kept, and its sessions become Unspecified.
- **Browse in the sidebar**: The right sidebar opens on the **Workspace** page by default, grouping sessions by workspace (including sessions with only saved `/btw` answers). Hover over the status bar's workspace label to inspect the primary and reference folders.
- **Session and folder behavior**:
  - Sessions run in the primary folder and can also access reference folders. Missing reference folders are skipped with a warning.
  - `/new`, `/clear`, and forking keep the session in its workspace.
  - Using `/chdir` to leave the primary folder asks for confirmation; moving the session makes it Unspecified, or you can open a new Unspecified session in the target folder instead.
  - Resuming a workspace session whose primary folder is missing prompts for a replacement folder and opens the session as Unspecified. Starting with `--workspace` when the primary folder is missing reports an error and exits.
  - If the session uses a plugin agent, enable it in the replacement folder before resuming.

### Manage workspaces from the command line

Start directly in a workspace by name or ID with `--workspace` (also supported by `icode run`; prioritizes an exact full ID at startup and cannot be combined with `-C`; passing `-C` pointing to a workspace's primary folder still preserves workspace membership and reference folders for sessions belonging to that workspace):

```shell
icode --workspace <workspace-name>
```

Manage workspaces via the CLI without opening the TUI (`new` uses the current directory as the primary folder; workspace selectors accept a case-insensitive name, full ID, or unique ID prefix and must match a single workspace unambiguously; open sessions pick up changes on next open):

```shell
icode workspace list
icode workspace list --json
icode workspace new <name>
icode workspace rename <workspace> <new-name>
icode workspace add-folder <workspace> <path>
icode workspace remove-folder <workspace> <path>
icode workspace delete <workspace>
```

### Workspace commands in the terminal and editor

In the TUI, type `/workspace ` (with a trailing space) for action and name suggestions, with the active workspace marked **◦** (see [Slash commands](../../reference/tui-slash-commands.md)):

| Command | Effect |
| --- | --- |
| `/workspace` | Show usage and available actions |
| `/workspace switch` | Open the picker in the terminal, or list workspaces and primary folders in an ACP editor |
| `/workspace switch <name>` | Switch to the named workspace (in an ACP editor, its primary folder must be the current directory) |
| `/workspace switch Unspecified` | Switch to Unspecified while keeping the working directory (the terminal also accepts the localized label) |
| `/workspace new <name>` | Create a workspace with the current directory as its primary folder |
| `/workspace rename <new name>` | Rename the current workspace |
| `/workspace add-folder <path>` | Add a reference folder to the current workspace |
| `/workspace remove-folder <path>` | Remove a reference folder from the current workspace |
| `/workspace delete <name>` | Delete the named workspace immediately (folders and sessions are kept) |

Notes:

- **Names and paths**: Enter names and paths with spaces directly without quotes. Relative paths resolve against the current working directory; absolute paths and `~` are supported. Names are matched case-insensitively and must be unique.
- **Reserved names**: **Unspecified** and its localized labels are reserved. If an existing workspace uses one, find its full ID via `icode workspace list --json` and rename it with `icode workspace rename <id> <new-name>`.
- **ACP editors**: To switch to a workspace with a different primary folder in an ACP editor, open that folder, start a new conversation, and run `/workspace switch <name>`. Creating a workspace in an ACP editor moves the current session into it.

## If the working directory is deleted or moved

If the working directory is deleted or moved outside iCode:

- Any running task continues, though commands and file operations that depend on the working directory fail.
- When the task finishes or you send a message, iCode displays **Working Folder Not Found**. Click **Choose Folder…** to pick a replacement directory while keeping the conversation and your input draft.
- Closing the dialog without choosing a folder re-prompts on your next message; you can also switch with `/chdir` or restore the original folder.
- Background commands already running stay in the task list when resuming in a replacement folder and stop when you close the session or exit iCode.
- Resuming a saved session whose folder is missing prompts you to pick a replacement folder; canceling during `icode -s` lets you retry or choose **Start new session**.
- Starting iCode from a missing directory exits with an error. Switch to an existing directory or pass `-C` (for example, `icode -C ~/projects/my-app`).
