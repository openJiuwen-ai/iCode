# Write and use shortcuts

A shortcut is a reusable prompt saved as a Markdown file. In the TUI, type `/` to see **Prompt Shortcuts**. In `icode run` and `icode acp`, `/name` is plain text.

## Use a shortcut

1. Select a shortcut or type its name and arguments, such as `/review error handling`. If you typed the name, press **Tab** to preview.
2. Edit the prompt. Press **Tab** to move between highlighted arguments.
3. Press **Enter** to send. If any arguments are missing, iCode reminds you once.

### Send directly

By default, **Enter** previews the prompt first. To skip preview, turn on **Settings → Safety → Prompt shortcuts → Send directly**. Working directory settings cannot override this choice.

- **Enter** sends when you type the exact name and all required arguments. This also works with pasted shortcuts and input history.
- **Tab** always previews. Choosing a suggestion or clicking **Send** or **Continue** also previews first.

**Only send shortcuts you trust.** iCode automatically loads shortcuts from your working directory and workspace. A single **Enter** can switch agents or models and run shell commands without approval. Arguments and pasted text can add or change commands. If unsure, press **Tab** first.

iCode still previews the prompt if arguments are missing, the agent or model is missing or ambiguous, or the prompt would trigger another slash command, loaded skill or shortcut. Run `/reload` after adding skills.

While the agent is running, **Enter** [queues a text-only prompt](../daily-use/sessions.md#add-guidance-while-the-agent-runs). Press **Esc** to edit it. For commands, switches or plugin targets, iCode keeps `/name` in the input field. Press **Enter** after the task ends to send.

## Where shortcut files go

For duplicate names, the first match in this table wins.

| Location | Directory |
| --- | --- |
| Personal | `~/.chrys/shortcuts` on macOS and Linux, `%APPDATA%\chrys\shortcuts` on Windows |
| Working directory | `.chrys/shortcuts` here, then in each parent up to the Git root |
| Workspace | Each [reference folder's](../daily-use/workspaces.md#workspaces) `.chrys/shortcuts`, in list order |

Outside Git, iCode skips parent directories. It ignores filenames with spaces, hidden files and folders, symlinked subdirectories and `.chrys/shortcuts` directories pointing outside the repository.

The path sets the name. For example, `git/commit-msg.md` becomes `/git/commit-msg`. Type `/` or run `/reload` to refresh. If you see a loading notice, check the selection after loading and try again. Open **Shortcuts** in `/runtime` to check the source file.

## Write a shortcut

Save this as `review.md` in a shortcut directory.

```text
---
description: Review unstaged changes
---

Review my unstaged changes. Focus on $ARGUMENTS.

!`git diff --stat`
```

With `/review error handling`, iCode replaces `$ARGUMENTS` with `error handling` and inserts the Git summary when you send.

- `$ARGUMENTS` takes everything after the name. Without argument placeholders, iCode appends that text after a blank line.
- `$1`, `$2`, … take space-separated arguments. Quote phrases with spaces. The highest number takes all remaining arguments.
- Type a space before pasting code. A collapsed paste counts as one argument and keeps its formatting.

The fields between `---` lines are optional.

| Field | Value |
| --- | --- |
| `description` | Text shown beside the name in suggestions |
| `agent` | Profile ID, name or unique display name. For plugins, use the qualified name or exact full ID. |
| `model` | Profile ID, profile name, `provider/model` or exact full plugin model ID |

### Commands in the prompt

Preview shows how many commands will run. On send, [prompt hooks](hooks.md) check the input first. Each `` !`command` `` then runs in the session's working directory without approval or a guaranteed sandbox. Model tool calls follow their usual approval rules.

Each command has a 10-second time limit and a 16 KB output limit. Press **Esc** to cancel.

Commands added while editing a shortcut can run too, even inside collapsed pastes. Clear the input to return to plain text. Ordinary messages, `[Quote #n]` blocks and arguments to [managed plugin shortcuts](plugins.md#using-plugins-in-a-session) never execute these commands.

### Agent and model

Press **Tab** to preview a switch. Click **✕ Don't switch** to cancel it, or choose an agent with `#` or a model with `$`. Sending changes only the current session. New sessions use your defaults.

If a target is missing, iCode shows a notice and keeps your current setting. An agent with a dedicated model always uses its own model.
