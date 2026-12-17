# Write and use shortcuts

A shortcut is a reusable prompt stored as a Markdown file: type `/` and its name in the TUI to insert the prompt into the input field, edit it if needed, and send it. Shortcuts can also accept arguments, switch the session's agent or model, and inline shell command output on send. Shortcuts work in the TUI only; `icode run` and editors connected through `icode acp` treat `/name` as plain text.

## Where shortcut files go

iCode loads shortcuts from these locations:

| Location | macOS and Linux | Windows |
| --- | --- | --- |
| Personal shortcuts | `~/.chrys/shortcuts` | `%APPDATA%\chrys\shortcuts` |
| Working directory shortcuts | `.chrys/shortcuts` in the working directory and parent directories up to the Git root | Same |
| Workspace shortcuts | Each [reference folder's](../daily-use/workspaces.md#workspaces) own `.chrys/shortcuts` | Same |

New or edited files take effect the next time you type `/` or run `/reload`. If only partial matches are available during a refresh, **Enter** and **Tab** show a loading notice. Check the selection after the refresh and press the key again.

The file path becomes the shortcut name: `review.md` maps to `/review`, and `git/commit-msg.md` maps to `/git/commit-msg`. When the same name exists in multiple places, the first match wins in this order: personal directory, closest directory moving up from the working directory, then workspace reference folders in list order.

Files with spaces in their names, hidden files or folders starting with `.`, `.chrys/shortcuts` directories pointing outside the Git repository, and symlinked subdirectories are ignored (outside a Git repository, only the working directory itself is scanned). Run `/runtime` and open the **Shortcuts** tab to inspect loaded shortcuts and their sources.

## Write a shortcut

A shortcut is a Markdown file with optional frontmatter between `---` lines:

```text
---
description: Review my uncommitted changes
agent: QA
model: my-provider/my-model
---

Review these changes and point out bugs first:

!`git diff --stat`

Focus on $ARGUMENTS.
```

| Setting | Effect |
| --- | --- |
| `description` | Shown next to the name in the `/` completion list. |
| `agent` | Agent to switch to when sending. Use a profile ID, name or unique display name. For a plugin agent, use its qualified name or exact full ID. |
| `model` | Model to switch to when sending (profile ID, profile name or `provider/model`). A full plugin model ID with a source suffix must match exactly. |

Everything after the frontmatter is the prompt body, which supports:

- `$ARGUMENTS`: Everything typed after the shortcut name.
- `$1`, `$2`, …: Space-separated positional arguments (quote arguments containing spaces, such as `"the meeting moved"`). The highest-numbered placeholder receives all remaining arguments.
- No placeholder: Any text after the name is appended to the prompt after a blank line.
- `` !`command` ``: Runs `command` in the session's working directory on send and replaces the placeholder with its output.

## Use a shortcut

1. Type `/` in the input field to see shortcuts under **Prompt Shortcuts**.
2. Select one, or type its name with optional arguments (such as `/review error handling`) and press **Tab** or **Enter**.
3. The prompt fills the input field with unfilled arguments highlighted. Press **Tab** to jump between them and fill them in; if any remain empty, pressing **Enter** prompts once before sending.
4. Edit as needed and press **Enter** to send.

An unavailable qualified plugin route at the start of a local text shortcut’s body stays literal, including in messages added during a turn and retry notes. Typing that same route directly still reports it as unavailable.

### Commands in the prompt

When a shortcut contains `` !`command` ``, a card above the input field shows how many commands will run. On send, your [prompt hooks](hooks.md) check the raw input first, then each command runs in the session's working directory and its output replaces the placeholder. Each command is limited to 10 seconds and 16 KB of output; press **Esc** to cancel while running.

Commands run only for prompts triggered through a shortcut—plain messages you type and text inside `[Quote #n]` tags never execute `` !`command` ``—and only if the shortcut is still loaded from the same file for the current working directory (otherwise sending fails with an error). Once a shortcut is selected, however, editing or pasting into the draft keeps shortcut execution active until you clear or replace the input: pressing **Enter** also runs any `` !`command` `` you typed or pasted afterward, including commands inside collapsed long-paste tags. While a task is running, shortcuts containing `` !`command` `` always wait until the task ends so you can press **Enter** to start a new turn; switch-only shortcuts can be sent into the running task immediately after clicking **✕ Don't switch**.

### Agent and model

When a shortcut specifies a different `agent` or `model`, a card above the input field previews the change (such as `Code → QA`). Sending switches the current session first; the switch applies only to the current session, while new sessions (`/new` or `/clear`) use your defaults.

Before `/new` or `/clear` closes the current session, iCode checks the destination working directory for the next agent and its plugin bindings. Your session stays open if neither your chosen agent nor the default agent is available, a required plugin model is unavailable, or an MCP attachment is stale. These checks include local sub-agents and also apply when switching to a saved session.

If the launch plugin agent is unavailable when you restore a session with `icode -s`, iCode retries that choice when you start a new session. Choose another agent with `#`, or re-enable the original plugin and run `/reload`.

Click **✕ Don't switch** on the card—or select an agent with `#` / model with `$` manually—to cancel or override the switch. If the requested agent or model is missing, iCode shows a notice and keeps the current setting; if the target agent uses a dedicated model, iCode shows a notice, switches to that agent on its own model, and ignores the shortcut's `model` without carrying it over.
