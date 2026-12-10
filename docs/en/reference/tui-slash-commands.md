# TUI slash command reference

Slash commands are shortcuts entered in the terminal user interface (TUI) input field. Use them to manage sessions, switch configurations, view information, and open feature dialogs.

## Enter slash commands

A slash command must start at the beginning of the input, with the command and its arguments on the same line.

`/btw` also accepts a question spanning multiple lines.

- Valid example: `/diff` runs as a command.
- Invalid example: `Please run /diff` does not trigger a command.

After you type `/`, a command suggestion list appears above the input field. Keep typing to filter commands; press **Tab** to complete the selected command. If a command does not show argument suggestions, you can press **Enter** immediately after completing it to run it. If it accepts arguments, you can also continue typing arguments before pressing **Enter**.

The following commands show argument suggestions: `/theme`, `/workspace`, `/language`, `/approval`, `/buddy`, `/agents`, `/settings`, and `/man`. The list opens when you complete one of these commands with **Tab**, or when you type the full command and press **Space** or **Enter**.

- Example: type `/approval` and press **Space** to see `Manual`, `Auto`, and `Bypass`.

Once the argument suggestion list appears, use the up and down arrow keys to select an item and press **Enter** to run it, or click the item with the mouse.

In an Unspecified session, `/workspace` suggests **switch**, **new**, and **delete**. In a named workspace, it also suggests **rename**, **add-folder**, and **remove-folder**, which act on the current workspace.

For `/workspace switch`, `/workspace delete`, and `/workspace remove-folder`, if the highlighted argument differs from what you typed, **Enter** fills it in for review. Press **Enter** again to execute.

If a `/workspace` command contains a folded paste, **Enter** expands the paste in the input box. Review or edit the command, then press **Enter** again to execute.

For `/workspace add-folder` and `/workspace remove-folder`, type one space after the action, then enter or paste the path exactly. Leading and trailing spaces in the path are kept, and a newline at the end of a pasted path is ignored. If a `/workspace` draft contains a line break followed by more text, Enter sends it as a chat message.

## View command help

Enter `/man` to view help for built-in slash commands:

- `/man`: press **Space** or **Enter** to show the list of commands with help available. Select a command to open its detailed help.
- `/man <command>`: open detailed help for a specific command. `command` can be a command name or alias, such as `/man theme`, `/man diff`, or `/man quit`.

## Command reference

The following table lists the built-in slash commands in iCode.

While the agent is running a task, most commands are shown dimmed in the `/` list and cannot be run: pressing Enter on one shows a warning instead. Only `/btw`, `/copy`, `/diff`, `/approval`, `/models`, `/agents`, `/runtime`, `/usage`, `/help` and `/man` still work.

In this table:

- `<arg>` denotes a required argument; `[arg]` denotes an optional argument.
- `|` separates alternative values. For example, `[N|all]` accepts a positive integer or `all`.
- `<`, `>`, `[`, and `]` are argument notation and should not be typed as part of the command.

| Command and usage | Aliases | Description | Options |
| --- | --- | --- | --- |
| `/btw [question]` | — | Ask a side question using the current conversation while the main task continues. The answer appears in a separate card below the chat, where you can also follow up on the thread. See [Ask a side question](../guides/daily-use/sessions.md#ask-a-side-question). | `question`: optional; may span multiple lines. Omit it to reopen saved side questions for this session. |
| `/new` | — | Start a new session and keep the current session. See [Switch to a new session](../guides/daily-use/sessions.md#switch-to-a-new-session). | — |
| `/clear` | — | Delete the current session and start a new one. This cannot be undone after confirmation. See [Switch to a new session](../guides/daily-use/sessions.md#switch-to-a-new-session). | — |
| `/exit` | `/quit` | Exit iCode and return to the terminal. | — |
| `/resume` | — | Restore the most recent chat session; workflow sessions are skipped. See [Resume an existing session](../guides/daily-use/sessions.md#resume-an-existing-session). | — |
| `/fork` | — | Create an independent branch of the current session. Stay in the original session, switch to the fork, open the fork in a new terminal window, or copy its full resume command to run in another tab. On macOS, Ghostty 1.4 and Terminal.app versions with targeted tab creation can open the fork in the originating window and working directory. Windows Terminal and WSL users can run the copied command in the same environment. | — |
| `/rename [title]` | — | Set or clear the session title. See [Change the session title](../guides/daily-use/sessions.md#change-the-session-title). | `title`: a custom title to apply immediately. Omit it or enter only whitespace to open the title editor. |
| `/sessions [session_id]` | — | Browse saved sessions or open one by ID. See [Manage and resume sessions](../guides/daily-use/sessions.md). | A 12-character short ID or full UUID. Omit it to open the session browser. |
| `/theme [theme]` | — | Switch the interface theme. See [Appearance](../guides/configuration/settings.md#appearance). | `theme`: switch directly to the specified theme. With no argument, press **Space** or **Enter** to show available themes. |
| `/language [locale]` | — | Switch the interface language. See [Appearance](../guides/configuration/settings.md#appearance). | `locale`: switch directly to the specified language. Supported values are `system` (follow the system), `en` (English), and `zh-Hans` (Simplified Chinese). With no argument, press **Space** or **Enter** to show available values. |
| `/workspace` | — | Show usage for [workspace commands](../guides/daily-use/workspaces.md#workspace-commands-in-the-terminal-and-editor). | Press **Esc** to close suggestions before submitting. |
| `/workspace switch [name]` | — | Switch to the named workspace or open the picker when the name is omitted. | Names are case-insensitive. Use `Unspecified` or its current display label to switch to Unspecified and keep the working directory. |
| `/workspace new <name>` | — | Create a workspace using the current working directory as its primary folder. | — |
| `/workspace rename <new name>` | — | Rename the current workspace. | — |
| `/workspace add-folder <path>` | — | Add a reference folder to the current workspace. | — |
| `/workspace remove-folder <path>` | — | Remove a reference folder from the current workspace. | — |
| `/workspace delete <name>` | — | Delete the named workspace and keep its folders and conversations. | — |
| `/chdir [path]` | `/cd` | Switch the working directory for the current session. See [Switch working directories in a session](../guides/daily-use/workspaces.md#change-the-working-directory-during-a-session). | `path`: an existing target directory, specified as an absolute path or a path relative to the current working directory. Omit it to open the directory picker. |
| `/copy [N]`<br>`/copy agent [N\|all]`<br>`/copy user [N\|all]`<br>`/copy all` | — | Copy conversation content to the clipboard. | No argument: copy the most recent agent message (text the agent shows between tool calls counts as a separate message).<br>`N`: the number of recent agent messages to copy; must be a positive integer. `/copy N` is shorthand for `/copy agent N`.<br>`agent [N\|all]`: copy the most recent `N` agent messages or all agent messages. If no count is given, copy the most recent one.<br>`user [N\|all]`: copy the most recent `N` user messages or all user messages. If no count is given, copy the most recent one.<br>`all`: copy the full conversation history. |
| `/fold` | — | Toggle activity sections, tool call groups, **Thinking** blocks, text between tool calls and compaction summaries together. If any are open, collapse them all; otherwise expand them all, including details inside activity sections. Thinking that is still being written and controls waiting for your input are left as they are. | — |
| `/diff` | — | Open the diff view to see files added, modified, and deleted during the current session line by line, so you can review the agent's changes. Files inside the current working directory appear in the directory tree; files outside it appear under **External**, including while a turn is running. The sidebar's **Chat** tab shows the conversation outline in a **Messages** box and up to ten recently changed files in a **File Changes** box below it, ordered by their last change time, with net added and removed line counts. The preview uses at most half of Chat's available height and hides when there is not enough space. Click a file to locate its diff, or **View all** at the bottom for all changes. Rows for large files, binary files, or files with no backup or unavailable content omit added and removed line counts. The title totals added and removed lines across all files; if any file cannot be counted, ≥ before the totals indicates that the actual counts are at least the values shown. Click a line number to comment, press Shift+Enter for a new line and Enter to add it to the input box, then return to chat to send. | — |
| `/rollback`<br>`/rollback <N>`<br>`/rollback to <N>` | — | Discard conversation turns while keeping current file changes, or discard conversation turns and restore the file changes that iCode can recover. Discarding turns also stops the [background commands](../guides/configuration/tools.md#commands-that-keep-running-in-the-background) that the discarded turns started. Removed turns cannot be recovered. If the range includes missing or unreadable backups, file rollback is refused before changing files or removing turns or backups. An older turn proven to have made no changes does not block restoration of other files with intact backups. First roll back newer intact turns, or choose “Discard conversation only” in the picker; discarded turns can no longer be used to restore their files. | No argument: open the discard picker, with the most recent available target selected by default. The file restoration option in the lower-left corner of the "Discard" dialog (its label includes the file count) controls whether file changes are also restored.<br>`N`: immediately discard the most recent `N` turns; must be a positive integer. A turn starts with a user submission and ends when that agent run finishes.<br>`to N`: keep turns 1 through `N` and discard later turns. `N` must be a nonnegative integer; `0` returns to the start of the session.<br>Both `/rollback N` and `/rollback to N` run immediately (iCode asks first only when they would stop running background commands) and restore the file changes from the discarded turns that iCode can recover.<br>**Discard This Turn** beside Continue removes the interrupted turn, and **↺ Discard this turn and later** at the right of a user-message header returns to before that message. Both always ask first: if files changed, their backups are missing, or several turns would be discarded, the Discard dialog opens; otherwise a short confirmation appears. Hover the header link to preview the affected content. In the dialog, **Turn 17** means `/rollback to 16`. |
| `/approval [manual\|auto\|bypass]` | — | Switch the current approval mode. The chosen mode is also saved as the default for the next launch. See [Configure approval modes](../guides/configuration/approval.md). | `manual`: the user decides on calls that require approval.<br>`auto`: the approval judge model decides; calls it cannot confirm are safe still go to the user.<br>`bypass`: skip approval for tool calls.<br>No argument: press **Space** or **Enter** to show approval mode suggestions. |
| `/models` | — | Open the model configuration dialog. See [Configure models](../guides/configuration/models.md). | — |
| `/buddy [command]` | — | Manage your Buddy companion. Only `hatch` is available before hatching; the other options become available afterward. | No argument: press **Space** or **Enter** to show available commands.<br>`hatch`: hatch a new companion.<br>`info`: show companion information.<br>`pet`: interact with the companion and generate a response.<br>`mute`: toggle companion notifications.<br>`name <new-name>`: rename the companion to `new-name`. |
| `/agents [target]` | `/agent`<br>`/config` | Open the agent configuration dialog. See [Open the agent configuration window](../guides/configuration/agents.md#open-the-agent-configuration-window). | No argument: press **Space** or **Enter** to show available tabs.<br>`target`: open a specific tab directly. Available values are `basic`, `instructions`, `tools`, `sub-agents`, `skills`, `mcp`, `memory`, and `compaction`.<br>Argument aliases: `subagents` is equivalent to `sub-agents`; `skill` is equivalent to `skills`. |
| `/reload` | — | Reload settings, agent and model profiles, [hooks](../guides/extensions/hooks.md#apply-edits-with-reload), memory files and skills for the current agent, [themes](themes.md) and [shortcuts](../guides/extensions/shortcuts.md), and [reconnect MCP servers](../guides/extensions/mcp.md#reconnect-with-reload). Run while idle, with the theme editor closed. | — |
| `/runtime` | `/details` | Open the "Runtime Details" dialog to view the current model profile and model ID, built-in tools grouped by tool kind, context management tools, sub-agent tools, MCP tools grouped by server, prompt shortcuts grouped by source folder, skills grouped by source, loaded hooks, and preconfigured memory files. | — |
| `/usage` | — | Open the token usage window, with totals, trends and speed across all your sessions. See [Check token usage and speed](../guides/daily-use/sessions.md#check-token-usage-and-speed). | — |
| `/settings [tab]` | — | Open the settings dialog. See [Configure iCode settings](../guides/configuration/settings.md#settings-dialog). | `tab`: open a specific tab directly. Available values are `general`, `models`, `safety`, `sessions`, `tools`, and `notifications`. With no argument, press **Space** or **Enter** to show available tabs. |
| `/workflow` | — | Open Workflow mode and select a workflow. See [Create and run workflows](../guides/running/workflows.md). | — |
| `/help` | — | Open the "iCode User Guide" dialog, which shows this documentation. You can also press **F8** or click `f8 Help` in the footer. | — |
| `/man [command]` | — | Show iCode command help. | No argument: press **Space** or **Enter** to show commands with help available.<br>`command`: a command name or alias. Show the specified command's name, usage, description, aliases, and options. |

## Prompt shortcuts

Prompt shortcuts are prompts you save as Markdown files in `~/.chrys/shortcuts` (Windows: `%APPDATA%\chrys\shortcuts`) or `.chrys/shortcuts` in your working directory. They are listed in the “Prompt Shortcuts” group after you type `/`; choosing one, or typing `/name arguments` and pressing **Tab** or **Enter**, fills its prompt into the input field for you to edit and send. To write them, see [Write and use shortcuts](../guides/extensions/shortcuts.md).

When you type a name, built-in commands come first, then skills, then prompt shortcuts.

## Skill commands

Skills loaded at runtime can be invoked using `/skill-name`. When you submit a skill command, iCode asks the agent to use that skill for the current turn's task.

You can optionally add a task description after the skill name. It is submitted along with the skill command, and the skill's instructions determine how it is handled.

For example, with a skill named `review` loaded:

- `/review`: invoke the skill.
- `/review Check the current changes for potential issues`: invoke the skill and describe the task.

Skill commands are not built-in iCode commands. If a skill has the same name as a built-in command, the built-in command takes precedence.

For instructions on installing and using skills, see [Install and use skills](../guides/extensions/skills.md#use-skills).
