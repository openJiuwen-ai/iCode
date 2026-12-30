# Manage and resume sessions

A session stores conversation history, undo snapshots, and diagnostic logs so you can pick up where you left off or review past tasks. This guide covers switching, naming, finding, resuming, and deleting sessions in the TUI, migrating session storage, and inspecting token usage and timing.

## Switch to a new session

When the agent is idle, run one of these commands depending on whether you want to keep the current session:

| Goal | Command | Effect on the current session |
| --- | --- | --- |
| Start a new session and keep the current one | `/new` | Saved; can be resumed from the session list |
| Start a new session and discard the current one | `/clear` | Permanently deleted after confirmation |

Leaving a session—via these commands or by switching sessions—stops its background shell commands. See [Commands that keep running in the background](../configuration/tools.md#commands-that-keep-running-in-the-background).

## Change the session title

Update the current session title in any of these ways:

- Click the **Session: …** area in the upper-left corner, enter a title, and save.
- Run `/rename` to open the **Session Title** dialog and save.
- Run `/rename <title>` directly (for example, `/rename Fix the login issue`).

The top of the **Session Title** dialog also displays the session ID, with **Copy ID** (for `icode -s <session-id>`) and **Open folder** (opens the session directory in your file manager; omitted in headless environments such as SSH).

Once you set a title manually, iCode stops updating it automatically. If [automatic session titles](../configuration/settings.md#sessions) are enabled, clearing the title and saving restores automatic updates.

## Follow a task in the terminal tab

The terminal tab displays your latest message or the session title, prefixed with a status mark so you can monitor progress from other tabs (some terminals do not show tab titles):

| Mark | Meaning |
| --- | --- |
| Spinning dots (e.g. `⠋`) | Agent is working |
| `?` | Waiting for tool approval or an answer |
| `!` | A sub-agent failed and is waiting for Retry or Abort |
| `✓` | Task completed |
| `✗` | Task failed |

Manually stopped tasks show no mark, and starting a new task clears any previous mark.

When a task is stopped or fails, any partial reply stays visible. Click **Continue** or **Retry** on the status card to pick up after the last completed tool call. To add a note, type it in the input field and click **Continue**/**Retry** there (or press **Enter** for a plain-text note).

When you revert several turns, iCode groups different spellings of the same file when it can verify they refer to one directory entry. The preview shows the last edit and reverting restores the version from before the first selected turn.

If you discard only the conversation and then revert files from an earlier turn, iCode reminds the agent which changes remain on disk at the next request. The reminder survives a session restart. If you revert several turns including the one that received the reminder, iCode reminds the agent again about files that still differ.

If you approve an edit and reject the next edit to the same file, you can discard the rejected turn and still undo the approved edit. iCode protects changes you made to the file in the meantime.

A Shell command or skill script that is cancelled or denied before it runs cannot change which file version a later edit restores when the turn is reverted, even if you edit the file outside iCode during approval.

If you press Stop after a shell command or skill script has already finished running, iCode still finishes recording the file changes it detected from that command before ending the turn, so you can still discard turns and restore files.

## Add guidance while the agent runs

While the agent is running, type a message and press **Enter** (or click **Send**) to queue it for the next model request. Once queued, the input becomes read-only with **Send Now** and **Cancel** beside it:

- **Cancel** or **Esc**: Unqueues the message and restores editing while the current task continues.
- **Send Now** (or pressing **Enter** again): Interrupts the current generation or running tool and continues with your message.
- **Ctrl+B**: Interrupts the current task at any time, even with a queued message.

The input clears once the message reaches the model, after which it cannot be retracted.

If you retry while a stopped turn is finishing, the retry waits for cleanup. Stop again to withdraw the queued retry. A file operation already writing to disk can finish before cancellation is confirmed. If an edit reports that the file changed, read the latest version before retrying.

## Ask a side question

When switching sessions, iCode keeps completed side answers with their original session. A switch can wait while a save is queued for the session lock. If a save fails after you switch, reopen the original session if available and copy the answer before quitting. If a session contains only side questions, it resumes with the agent, model and working directory used for the most recently saved answer.

Run `/btw <question>` to ask about the current conversation while the main task keeps running. Side questions use the current model along with existing conversation text and tool results; they cannot read new files, run commands, or call tools. Prompt-submission hooks still apply.

A **Side Questions** card opens below the main chat, where each question and its follow-ups form a thread:

- Type in the card's input row and press **Enter** to ask a follow-up (**Shift+Enter**, **Ctrl+Enter**, or **Ctrl+J** for a new line).
- Use the previous/next arrows to switch threads; only one side question runs at a time.
- Select text in the card to **Quote** (into the card's input) or **Copy** (for pasting elsewhere).
- Click **✕** or press **Esc** to close the card. Closing cancels an in-progress question, while completed answers are saved with the session without entering the main conversation.

Run `/btw` with no question to reopen saved answers.

## Resume an existing session

You can open a saved session using its 12-character short ID or full UUID (case-insensitive; hyphens optional):

- **At startup**: `icode -s <session-id>`
- **Most recent chat**: Run `/resume` while idle
- **Directly by ID**: Run `/sessions <session-id>` (a workflow ID opens its run history)
- **From the list**: Press **F1**, click `f1 Sessions`, or run `/sessions` to open **Chat Sessions**

If another local iCode TUI window already has that session open, wait until that window is idle (and exit any built-in `!` shell), then click **Take Over** to close the other window and continue here.

In the **Chat Sessions** window:

- **Filter by source**: Use the **TUI**, **CLI**, and **ACP** checkboxes to filter by where a session was last used (**TUI** is checked by default).
- **Sort and browse**: Sessions are ordered by last active time (100 per page). Click column headers to sort; forked sessions appear indented under their parent when both are on the same page.
- **Search**: Matches workspace names, 12-character short IDs, titles, folder names, and past prompts across all sessions matching the active filters.
- **Resume**: Double-click a session or select it and press **Enter**. iCode switches to the session's saved working directory (or workspace primary folder) and keeps its saved agent and model without changing your `/new` defaults. If that folder no longer exists, iCode prompts you to choose another; see [If the working directory is deleted or moved](workspaces.md#if-the-working-directory-is-deleted-or-moved).

Long conversations load recent messages first; scroll up to load earlier history on demand. Saved thinking and activity sections start folded—click a header to expand them, or run `/fold` to toggle all sections at once. If a resumed session switches to a different model service, some earlier reasoning may be omitted; see [Switch the current model profile](../configuration/models.md#switch-the-current-model-profile).

## Delete old sessions

In **Chat Sessions**, verify the session ID, directory, and last active time, select the session you no longer need, and click **Delete**.

Deletion permanently removes the conversation history, undo snapshots, and diagnostic data, but does not revert changes already made to files in your working directory. Deleting the current session starts a new one (similar to `/clear`). A session open in another iCode instance cannot be deleted.

## Find the session ID and storage location

- **Session ID**: Shown in the upper-left **Session: …** header and in the **F1** session list. Click the header to [copy the ID or open its folder](#change-the-session-title).
- **Storage path**: Run `/settings sessions` (or press **F10** → **Sessions**) and check **In use** under **Session storage root**. The default is `~/.chrys/sessions` on macOS/Linux and `%APPDATA%\chrys\sessions` on Windows, with one subdirectory per session ID.

> **Security note**
>
> Avoid storing iCode's configuration or sessions on volumes that do not enforce per-user permissions (such as exFAT drives or macOS volumes with "Ignore ownership on this volume" enabled), as other local accounts could read your sessions and API keys.

To back up or move your setup, copy the entire configuration directory.

The session JSON viewer opens files up to 16 MiB. Larger sessions can still be saved and resumed. To inspect a larger file, open it directly from the session folder.

### Session temporary files

The agent can save verification scripts and intermediate results in the `tmp/` folder inside your session directory. These files are still available when you resume the session. Project rollback leaves them unchanged and `/fork` skips them. **Before deleting the session, copy any files you want to keep to your project or another folder.**

## Migrate session storage

Changing **Session storage root** takes effect after a restart and does not move existing sessions automatically. Finish any active task and close other iCode instances before migrating:

1. Run `/settings sessions` (or press **F10** → **Sessions**) and choose the new root directory.
2. Click **Migrate sessions**, verify the **From** and **To** `sessions` paths, and click **Migrate**.
3. Wait for completion and handle any skipped sessions:

   | Result | Meaning | Next step |
   | --- | --- | --- |
   | Copied | Copied to the destination | None |
   | already present | Same session ID already exists at the destination (skipped, not overwritten) | Use an empty destination directory or keep the source data if unsure |
   | active | Session is open in an iCode instance | Close other instances and retry; for the current session, close settings, run `/new` without sending a message, then retry |
   | busy | Session is being saved or locked by another operation | Wait a moment and retry |
   | failed | Copy failed (sessions with raw HTTP logs `llm_raw_http.jsonl` require a destination that supports owner-only file permissions) | Fix the reported path or permission issue and retry |

4. After resolving any issues, close the dialog and click **Migrate sessions** again until all desired sessions are copied.
5. Restart iCode and press **F1** to confirm your sessions appear and open properly.

Migration leaves the original data intact. Once verified, you can quit iCode and archive or delete the old `sessions` directory to free space.

## Check token usage and speed

While the agent streams a reply, the status bar displays an estimated output speed (for example, `92 tok/s`).

Run `/usage` to view totals across all sessions (switch tabs by clicking or pressing **Tab**; press **Esc** to close; reopen `/usage` to refresh):

- **Overview**: Choose a date range at the top (or with left/right arrows):
  - **New**: Uncached input tokens plus output (including thinking)—the main usage figure; cached input is shown separately.
  - **Hit**: Share of input served from provider cache.
  - **Trend**: New tokens over time (hourly, daily, or weekly; press **t** to toggle).
  - **Group**: Totals by model, source (main agent, sub-agents, workflow nodes, background tasks), working directory, or model profile (press **g** to cycle). A model used across multiple profiles is split per profile so you can compare them.
  - **TPS**: Average streaming output speed in tokens per second (depends on provider and network).
- **Calendar**: Monthly heatmap of new tokens (**[** / **]** to switch months); select a day to view its totals and top models.

Notes: Days follow your local time zone and weeks start on Monday. Requests that end before the provider reports usage count as calls without adding tokens. Deleted sessions and external ACP agents are excluded.

## Inspect session timing

Press **F12** to open the trajectory dashboard:

- **Overview**: Summary of time and token usage.
- **Timeline**: Turn-by-turn breakdown of operations (preserves parallel overlap so critical-path timing is not double-counted).
- **Insights**: Helps pinpoint delays.
- **Session data**: Inspect saved session details.

If iCode cannot record a session's trajectory (for example, due to a lock or directory permissions), it shows a warning and lets you continue working without recording new trajectory data for that session. In addition, if a shell command leaves an unreadable file, file-change tracking may be incomplete; inspect the affected files or run `git diff` before discarding turns to restore files.

## Export a session's turns and model requests

To troubleshoot failed requests or analyze token usage, export a session's turns, model requests, and retries as JSON:

```bash
icode trajectory export --session <id> --format turns --out turns.json
```
