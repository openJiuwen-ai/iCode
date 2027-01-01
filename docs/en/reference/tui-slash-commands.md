# TUI slash command reference

Slash commands are shortcuts entered in the TUI input field to manage sessions, switch settings, inspect runtime details, and open dialogs.

## Enter slash commands

A slash command must start at the beginning of the input, with the command and its arguments on one line (`/btw` also accepts a multi-line question).

- Valid: `/diff` runs as a command.
- Invalid: `Please run /diff` does not trigger a command.

Typing `/` opens a command suggestion list above the input field. Keep typing to filter and press **Tab** to complete the selected command. If a command has no argument suggestions, press **Enter** right away to run it; if it takes arguments, type them and then press **Enter**.

The following commands show argument suggestions: `/theme`, `/workspace`, `/language`, `/approval`, `/buddy`, `/agents`, `/settings`, and `/man`. Complete one with **Tab**, or type the full command and press **Space** or **Enter**, to open the suggestion list.

- Example: type `/approval` and press **Space** to see `Manual`, `Auto`, and `Bypass`.

Use the up and down arrow keys and press **Enter** to pick an argument suggestion, or click it.

## View command help

Use `/man` to view help for built-in slash commands:

- `/man`: press **Space** or **Enter** to list commands and select one for detailed help.
- `/man <command>`: open detailed help for a command name or alias, such as `/man theme`, `/man diff`, or `/man quit`.

## Command reference

The table below lists all built-in slash commands in iCode.

While the agent is running, most commands appear dimmed in the `/` list and show a warning if you press **Enter**. Only `/btw`, `/copy`, `/diff`, `/approval`, `/models`, `/agents`, `/runtime`, `/usage`, `/help`, and `/man` remain available.

Notation:

- `<arg>` is a required argument; `[arg]` is optional.
- `|` separates alternatives (for example, `[N|all]` accepts a positive integer or `all`).
- Do not type `<`, `>`, `[`, or `]` literally.

| Command and usage | Aliases | Description | Options |
| --- | --- | --- | --- |
| `/btw [question]` | — | Ask a side question using the current conversation while the main task continues. Answers appear in a separate card below the chat, where you can follow up in the same thread. See [Ask a side question](../guides/daily-use/sessions.md#ask-a-side-question). | `question`: optional; may span multiple lines. Omit to reopen saved side questions for this session. |
| `/new` | — | Start a new session and keep the current one. See [Switch to a new session](../guides/daily-use/sessions.md#switch-to-a-new-session). | — |
| `/clear` | — | Delete the current session and start a new one. Irreversible after confirmation. See [Switch to a new session](../guides/daily-use/sessions.md#switch-to-a-new-session). | — |
| `/exit` | `/quit` | Exit iCode and return to the terminal. | — |
| `/resume` | — | Restore the most recent chat session (skips workflow sessions). See [Resume an existing session](../guides/daily-use/sessions.md#resume-an-existing-session). | — |
| `/fork` | — | Continue the current conversation in a separate branch that shares the same project files. | Stay in the original session, switch to the fork, open it in a new terminal or copy the resume command. |
| `/rename [title]` | — | Set or clear the session title. See [Change the session title](../guides/daily-use/sessions.md#change-the-session-title). | `title`: custom title to apply immediately. Omit or enter whitespace only to open the title editor. |
| `/sessions [session_id]` | — | Browse saved sessions or open one by ID. See [Manage and resume sessions](../guides/daily-use/sessions.md). | 12-character short ID or full UUID. Omit to open the session browser. |
| `/theme [theme]` | — | Switch the interface theme. See [Appearance](../guides/configuration/settings.md#appearance). | `theme`: switch directly to the named theme. Omit and press **Space** or **Enter** to list available themes. |
| `/language [locale]` | — | Switch the interface language. See [Appearance](../guides/configuration/settings.md#appearance). | `locale`: `system` (follow system), `en` (English), or `zh-Hans` (Simplified Chinese). Omit and press **Space** or **Enter** to list values. |
| `/workspace` | — | Show usage for [workspace commands](../guides/daily-use/workspaces.md#workspace-commands-in-the-terminal-and-editor). | Press **Esc** to close suggestions before submitting. |
| `/workspace switch [name]` | — | Switch to the named workspace, or open the picker if omitted. | Case-insensitive. Use `Unspecified` (or its current UI label) to switch to Unspecified while keeping the working directory. |
| `/workspace new <name>` | — | Create a workspace with the current working directory as its primary folder. | — |
| `/workspace rename <new name>` | — | Rename the current workspace. | — |
| `/workspace add-folder <path>` | — | Add a reference folder to the current workspace. | — |
| `/workspace remove-folder <path>` | — | Remove a reference folder from the current workspace. | — |
| `/workspace delete <name>` | — | Delete the named workspace while keeping its folders and sessions. | — |
| `/chdir [path]` | `/cd` | Switch the working directory for the current session. See [Switch working directories in a session](../guides/daily-use/workspaces.md#change-the-working-directory-during-a-session). | `path`: existing directory (absolute or relative to the current working directory). Omit to open the directory picker. |
| `/copy [N]`<br>`/copy agent [N\|all]`<br>`/copy user [N\|all]`<br>`/copy all` | — | Copy conversation content to the clipboard. | No argument: copy the most recent agent message (text between tool calls counts as a separate message).<br>`N`: positive integer; copy the last `N` agent messages (shorthand for `/copy agent N`).<br>`agent [N\|all]`: copy the last `N` or all agent messages (defaults to the latest).<br>`user [N\|all]`: copy the last `N` or all user messages (defaults to the latest).<br>`all`: copy the full conversation. |
| `/fold` | — | Toggle activity sections, tool call groups, **Thinking** blocks, text between tool calls, and compaction summaries together: collapses all if any are open, otherwise expands all. | — |
| `/diff`<br>`/diff [--turn N] PATH` | — | Review added, modified, and deleted files in the current chat. Files outside the working directory appear under **External**. The view excludes `<config_dir>/memory/`. | Without arguments, click a line number to comment. Press **Shift+Enter** for a newline and **Enter** to insert the comment into the input box.<br>`/diff src/main.py` opens a read-only view of one file’s recorded changes. Use `/diff --turn 2 src/main.py` for chat turn 2. In older sessions with gaps in the recorded turn numbers, the full view may show a different tab number. Paths can be absolute or relative to the primary workspace folder. Enter paths with spaces without quotes. Files excluded from snapshots by size or binary settings have no single-file diff. |
| `/rollback`<br>`/rollback <N>`<br>`/rollback to <N>` | — | [Undo turns and file changes](../guides/daily-use/sessions.md#undo-turns-and-file-changes) and stop [background commands](../guides/configuration/tools.md#commands-that-keep-running-in-the-background) started in those turns. **This is irreversible.** | Omit arguments to preview and choose files.<br>`N` immediately discards the last N turns and restores files.<br>`to N` keeps the first N turns and undoes later turns and file changes. Use `to 0` to undo all turns. |
| `/approval [manual\|auto\|bypass]` | — | Switch the approval mode and save it as the default for future launches. See [Configure approval modes](../guides/configuration/approval.md). | `manual`: ask the user for calls requiring approval.<br>`auto`: use the approval judge model; ambiguous calls still go to the user.<br>`bypass`: skip tool-call approval.<br>No argument: press **Space** or **Enter** to list modes. |
| `/models` | — | Open the model configuration dialog. See [Configure models](../guides/configuration/models.md). | — |
| `/buddy [command]` | — | Manage your Buddy companion. Only `hatch` is available before hatching. | No argument: press **Space** or **Enter** to list commands.<br>`hatch`: hatch a new companion.<br>`info`: show companion info.<br>`pet`: interact and generate a reply.<br>`mute`: toggle notifications.<br>`name <new-name>`: rename to `new-name`. |
| `/agents [target]` | `/agent`<br>`/config` | Open the agent configuration dialog. See [Open the agent configuration window](../guides/configuration/agents.md#open-the-agent-configuration-window). | No argument: press **Space** or **Enter** to list tabs.<br>`target`: open a specific tab (`basic`, `instructions`, `tools`, `plugins`, `subagents`, `skills`, `mcp`, `memory`, `compaction`).<br>Aliases: `sub-agents` -> `subagents`, `skill` -> `skills`. |
| `/reload` | — | When idle with the theme editor closed, reload settings, agent and model profiles, [hooks](../guides/extensions/hooks.md#apply-edits-with-reload), memory files, skills, [themes](themes.md), and [shortcuts](../guides/extensions/shortcuts.md), and [reconnect MCP servers](../guides/extensions/mcp.md#reconnect-with-reload). | — |
| `/runtime` | `/details` | Open the "Runtime Details" dialog to inspect the current model profile and model ID, built-in tools by kind, context tools, subagent tools, MCP tools by server, prompt shortcuts and skills by source, loaded hooks, and preconfigured memory files. | — |
| `/usage` | — | Open the token usage window showing totals, trends, and speed across sessions. See [Check token usage and speed](../guides/daily-use/sessions.md#check-token-usage-and-speed). | — |
| `/settings [tab]` | — | Open the settings dialog. See [Configure iCode settings](../guides/configuration/settings.md#settings-dialog). | `tab`: open a specific tab (`general`, `models`, `safety`, `sessions`, `tools`, `notifications`). Omit and press **Space** or **Enter** to list tabs. |
| `/plugins [command] [args]` | — | [View installed plugins and shortcuts](../guides/extensions/using-plugins.md). | Choose **Manage extensions** to open F2. Use `/plugins list --scope user` to see global settings. |
| `/workflow` | — | Open Workflow mode and pick a workflow. See [Create and run workflows](../guides/running/workflows.md). | — |
| `/help` | — | Open the "iCode User Guide" dialog. Also available via **F8** or `f8 Help` in the footer. | — |
| `/man [command]` | — | Show help for built-in slash commands. | No argument: press **Space** or **Enter** to list commands.<br>`command`: command name or alias to display usage, description, aliases, and options. |

### Before restoring files

- **A fork shares project files with its parent.** Restoring files in a fork changes what you see in both sessions. The original conversation stays intact.
- **Restoring files can overwrite your edits.** Enter `/rollback` to preview changes and uncheck files you want to keep. Files marked `[!]` stay as they are.
- **If backups are missing**, try undoing more recent turns that still have backups.
- **Find a backup.** If available, select **Save file copies** and click **Discard & save copies**. This removes the selected turns and leaves your files unchanged. In your config folder, open `rollback-recovery/` and use the original paths in `index.json` to find the copies.
- **Back up important files separately.** Bulk deletions and Git version changes can leave some files without a backup, especially files Git ignores. After restoring, check that the files contain what you expect.

## Prompt shortcuts

Prompt shortcuts are Markdown prompts stored in `~/.chrys/shortcuts` (Windows: `%APPDATA%\chrys\shortcuts`) or `.chrys/shortcuts` in the working directory. Typing `/` lists them under "Prompt Shortcuts". By default, selecting one or typing `/name arguments` and pressing **Tab** or **Enter** fills the prompt into the input field for editing before you send it. When **Send directly** is enabled under **Settings → Safety → Prompt shortcuts**, typing the exact name of a ready shortcut and pressing **Enter** (without navigating suggestions) sends it directly: `` !`command` `` runs immediately without tool approval (including working-directory and workspace shortcuts) and session agent or model switches apply without previewing, while selecting from suggestions, **Tab**, and missing arguments still expand first. See [Write and use shortcuts](../guides/extensions/shortcuts.md).

When you type a name directly, resolution order is: built-in commands > skills > prompt shortcuts.

## Skill commands

Loaded skills can be invoked with `/skill-name`, telling the agent to use that skill for the current turn.

You can append a task description after the skill name; it is sent along with the command for the skill's instructions to handle. For example, with a skill named `review`:

- `/review`: invoke the skill.
- `/review Check the current changes for potential issues`: invoke the skill with a task description.

Skill commands are not built-in commands; if a skill shares a name with a built-in command, the built-in command takes precedence. See [Install and use skills](../guides/extensions/skills.md#use-skills).
