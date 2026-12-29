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
| `/fork` | — | Create an independent branch of the current session. Stay in the original session, switch to the fork, open it in a new terminal window, or copy its full resume command to run in another tab. | — |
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
| `/diff` | — | Open the diff view to inspect files added, modified, and deleted in the current session line by line. Files inside the working directory appear in the tree; files outside appear under **External** (`<config_dir>/memory/` is excluded). Click a line number to comment, press **Shift+Enter** for a newline, and press **Enter** to insert it into the input box. | — |
| `/rollback`<br>`/rollback <N>`<br>`/rollback to <N>` | — | Discard conversation turns only, or discard turns and restore recoverable file changes. Also stops [background commands](../guides/configuration/tools.md#commands-that-keep-running-in-the-background) started in discarded turns. Irreversible. If backups in the range are missing or unreadable, file rollback is refused; roll back newer intact turns first or choose to discard conversation only (discarded turns can no longer restore files). | No argument: open the discard picker with a toggle to restore file changes.<br>`N`: positive integer; immediately discard the last `N` turns and restore file changes (a turn runs from a user submission until that agent run finishes).<br>`to N`: nonnegative integer; keep turns 1 through `N` and discard later turns (`0` returns to the start of the session), restoring file changes.<br>Direct commands ask for confirmation only when they would stop running background commands. |
| `/approval [manual\|auto\|bypass]` | — | Switch the approval mode and save it as the default for future launches. See [Configure approval modes](../guides/configuration/approval.md). | `manual`: ask the user for calls requiring approval.<br>`auto`: use the approval judge model; ambiguous calls still go to the user.<br>`bypass`: skip tool-call approval.<br>No argument: press **Space** or **Enter** to list modes. |
| `/models` | — | Open the model configuration dialog. See [Configure models](../guides/configuration/models.md). | — |
| `/buddy [command]` | — | Manage your Buddy companion. Only `hatch` is available before hatching. | No argument: press **Space** or **Enter** to list commands.<br>`hatch`: hatch a new companion.<br>`info`: show companion info.<br>`pet`: interact and generate a reply.<br>`mute`: toggle notifications.<br>`name <new-name>`: rename to `new-name`. |
| `/agents [target]` | `/agent`<br>`/config` | Open the agent configuration dialog. See [Open the agent configuration window](../guides/configuration/agents.md#open-the-agent-configuration-window). | No argument: press **Space** or **Enter** to list tabs.<br>`target`: open a specific tab (`basic`, `instructions`, `tools`, `plugins`, `sub-agents`, `skills`, `mcp`, `memory`, `compaction`).<br>Aliases: `subagents` -> `sub-agents`, `skill` -> `skills`. |
| `/reload` | — | When idle with the theme editor closed, reload settings, agent and model profiles, [hooks](../guides/extensions/hooks.md#apply-edits-with-reload), memory files, skills, [themes](themes.md), and [shortcuts](../guides/extensions/shortcuts.md), and [reconnect MCP servers](../guides/extensions/mcp.md#reconnect-with-reload). | — |
| `/runtime` | `/details` | Open the "Runtime Details" dialog to inspect the current model profile and model ID, built-in tools by kind, context tools, sub-agent tools, MCP tools by server, prompt shortcuts and skills by source, loaded hooks, and preconfigured memory files. | — |
| `/usage` | — | Open the token usage window showing totals, trends, and speed across sessions. See [Check token usage and speed](../guides/daily-use/sessions.md#check-token-usage-and-speed). | — |
| `/settings [tab]` | — | Open the settings dialog. See [Configure iCode settings](../guides/configuration/settings.md#settings-dialog). | `tab`: open a specific tab (`general`, `models`, `safety`, `sessions`, `tools`, `notifications`). Omit and press **Space** or **Enter** to list tabs. |
| `/plugins [command] [args]` | — | [View installed plugins and shortcuts](../guides/extensions/using-plugins.md). | Choose **Manage extensions** to open F2. Use `/plugins list --scope user` to see global settings. |
| `/workflow` | — | Open Workflow mode and pick a workflow. See [Create and run workflows](../guides/running/workflows.md). | — |
| `/help` | — | Open the "iCode User Guide" dialog. Also available via **F8** or `f8 Help` in the footer. | — |
| `/man [command]` | — | Show help for built-in slash commands. | No argument: press **Space** or **Enter** to list commands.<br>`command`: command name or alias to display usage, description, aliases, and options. |

> `/rollback` · When iCode cannot confirm the origin of file contents after a shell command, cannot restore a moved source file, or detects later edits before rolling back, it may keep the current file and save the available previous version under `rollback-recovery/` in your config directory. Use the original path mapping in `index.json` to recover it manually, and delete the saved copy once you no longer need it. When rolling back from an older session that lacks command-origin proof, current file content is preserved and any available prior versions can be recovered from `rollback-recovery/`.

> If a file changes between preview and confirmation, reopen the picker to review the new changes. When the picker offers **Save file copies**, the affected files stay in place and the available backups go to `rollback-recovery/`.
>
> If an empty file appears while a shell command or Skill script runs, iCode may leave it in place when it cannot confirm which process created it.
>
> If iCode edits a file and then puts it back exactly as it was, rollback leaves your later edits alone. For other files changed by `write_file` or `edit_file`, the picker compares the current file with the saved version when a preview is available. A checked file can lose later edits when restored. Uncheck it to keep your changes. If a selected file cannot be restored, check the recovery folder for its saved version.
>
> If you edit a file between commands or turns, check the recovery folder for that version too. When undoing a shell command or a file-tool write restores your edit, rolling back an older file-tool write may leave the edited file in place. If a command replaces a file with a link or writes through a link, including a copied one, look for the previous version in the recovery folder.
>
> The picker shows which turns will be discarded and how many files will be restored. Files marked `[!]` stay unchanged. Check the related files shown in the preview to undo those changes together. When only copies are available, **Save file copies** saves available versions in the recovery folder without changing your working files. Clear it to discard only the conversation turns. Files offered only as copies stay untouched even if a file changes again or its original directory returns while the picker is open.
>
> For `git rm` and recognized revision changes such as `git restore --source=HEAD~1` and `git reset --hard HEAD~1`, iCode uses captured working copies to preserve line endings. When recreating a deleted file, it can also restore the saved POSIX permissions. Existing files keep any stricter permissions. Expanded targets share a budget of 500 files and 64 MiB per command. Git queries for those targets have a combined two-second limit. If only the Git blob is available, the restored file can have different line endings or lose its executable bit. If the target revision adds a path, iCode can back up an ignored file at that path when `git restore` or `git checkout` names it explicitly. For a route such as `app/[id]/page.tsx`, use `git restore --source=HEAD~1 -- ':(literal)app/[id]/page.tsx'` to target just that file. Back up ignored files separately before switching revisions. Git can overwrite them without iCode having saved a copy.
>
> Git can hide local changes under `skip-worktree` and `assume-unchanged`. iCode checks those flags before running a command. If a file exceeds the backup budget, rollback may leave it untouched. In workspaces without Git, `rm *.txt` and simple chains such as `cd notes && rm *.txt` can capture matching files in the target directory. Recursive deletion can still leave deeper files without backups.
>
> Before file rollback, iCode exports recorded non-empty shell outputs that may be overwritten or deleted. It skips any output with another available copy. In `index.json`, `shell_output` set to `true` marks the post-command version. If export fails, iCode blocks file rollback.
>
> If a directory exceeds the backup limit for file count or byte size, iCode can only partially detect or restore it and lists it as excluded. When you select only some hard-linked files to restore, restoring them may break their hard links to other names, while unselected ones remain unchanged. If iCode cannot confirm all names of a hard-linked file (for example, across directories), it warns that detection is incomplete even if you select all, and may restore only the identified paths while breaking the link, leaving other names modified.
>
> On POSIX systems, missing parent directories recreated during rollback use `0700` permissions while existing directories keep their permissions. If a directory was previously shared, you may need to manually restore its shared permissions.
>
> Files under `<config_dir>/memory/` are excluded from file rollback so reverting a session does not overwrite cross-session notes.

## Prompt shortcuts

Prompt shortcuts are Markdown prompts stored in `~/.chrys/shortcuts` (Windows: `%APPDATA%\chrys\shortcuts`) or `.chrys/shortcuts` in the working directory. Typing `/` lists them under "Prompt Shortcuts". By default, selecting one or typing `/name arguments` and pressing **Tab** or **Enter** fills the prompt into the input field for editing before you send it. When **Send directly** is enabled under **Settings → Safety → Prompt shortcuts**, typing the exact name of a ready shortcut and pressing **Enter** (without navigating suggestions) sends it directly: `` !`command` `` runs immediately without tool approval (including working-directory and workspace shortcuts) and session agent or model switches apply without previewing, while selecting from suggestions, **Tab**, and missing arguments still expand first. See [Write and use shortcuts](../guides/extensions/shortcuts.md).

When you type a name directly, resolution order is: built-in commands > skills > prompt shortcuts.

## Skill commands

Loaded skills can be invoked with `/skill-name`, telling the agent to use that skill for the current turn.

You can append a task description after the skill name; it is sent along with the command for the skill's instructions to handle. For example, with a skill named `review`:

- `/review`: invoke the skill.
- `/review Check the current changes for potential issues`: invoke the skill with a task description.

Skill commands are not built-in commands; if a skill shares a name with a built-in command, the built-in command takes precedence. See [Install and use skills](../guides/extensions/skills.md#use-skills).
