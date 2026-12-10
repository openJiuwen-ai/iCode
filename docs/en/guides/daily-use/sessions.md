# Manage and resume sessions

A session contains conversation history and related data, such as snapshots for discarding turns and diagnostic logs. iCode saves sessions automatically so you can resume a conversation or look up past tasks later. This guide explains how to switch, name, find, resume, and delete sessions in the terminal user interface (TUI), and how to migrate existing sessions when changing their storage location.

User and agent message headers always show `HH:mm` (24-hour time) in your local time zone. Other days this year also show the date as `M/D HH:mm`; other years show `M/D/YYYY HH:mm`. Dates follow the interface language: for example, `8/18 23:59` in English and `8月18日 23:59` in Chinese.

Failed session operations report the outcome once and keep the current chat whenever it remains usable. A discard that reached the target turn updates the conversation even if file restoration or saving fails afterwards (reporting both errors and known file results); `/clear` keeps the original session if it cannot acquire the write lock, or states when the old chat was deleted before starting its replacement failed (including any repair hint). If restoring a session leaves no usable runtime, the error stays visible in the chat as well as the notification; while a switch or startup hook is finishing, wait briefly before sending messages or switching again.

## Switch to a new session

When the agent is idle, enter the appropriate command in the input field, depending on whether you want to keep the current session:

| Goal | Command | Effect on the current session |
| --- | --- | --- |
| Start a new session and keep the current session available to resume later | `/new` | Kept; you can resume it from the session list |
| Start a new session without keeping the current session | `/clear` | Opens a confirmation dialog; once confirmed, the session is permanently deleted and cannot be recovered |

Leaving a session, by either command or by switching to another session, stops the shell commands it runs in the background. See [Commands that keep running in the background](../configuration/tools.md#commands-that-keep-running-in-the-background).

## Change the session title

You can change the current session's title in any of these ways:

- Click the "Session: ..." area in the upper-left corner of the main screen to open the "Session Title" dialog, enter a title, and click "Save".
- Enter `/rename` in the input field to open the "Session Title" dialog, enter a title, and click "Save".
- Enter a title directly after `/rename`, for example, `/rename Fix the login issue`.

The top of the "Session Title" dialog also shows the session ID. Click "Copy ID" to copy it, for example to resume the session later with `icode -s <session-id>`. Click "Open folder" to open the folder that holds the session's data in your file manager. "Open folder" is not shown where iCode cannot open a file manager, for example over SSH.

After you set a title manually, the new title appears in the session list and on the main screen, and iCode stops updating that session's title automatically. If [automatic session titles](../configuration/settings.md#sessions) are enabled, clearing the "Session Title" dialog and saving restores the existing automatic title and lets iCode continue updating it automatically during subsequent tasks.

iCode caps automatically generated titles at 80 characters and trims trailing spaces and sentence punctuation.

## Follow a task in the terminal tab

The terminal tab shows your latest message, or the session title once iCode updates it; a title you set yourself always stays. A mark before it shows how the current task is going, so you can check on it from another tab:

| Mark | Meaning |
| --- | --- |
| Spinning dots, such as `⠋` | The agent is working. |
| `?` | The agent is waiting for you to approve a tool call or answer a question. |
| `!` | A sub-agent failed and is waiting for you to click "Retry" or "Abort". |
| `✓` | The task is finished. |
| `✗` | The task failed. |

A task you stop shows no mark, and the mark clears when you start the next task. Some terminals do not show tab titles.

When you stop a task or it fails, the part of the reply that already appeared stays in the conversation and in the saved session. Click **Continue** or **Retry** on the status card to resume and keep your draft in the input field. To send a note with the retry, type it in the input field and click **Continue** or **Retry** there. You can also press **Enter** to send a plain-text note. Resuming removes the earlier partial reply and picks up after the last completed tool call. Tool calls stay. If a prompt shortcut runs commands or switches the agent or model, sending it with **Enter** starts a new task and keeps the preceding partial reply.

## Add guidance while the agent runs

Type a message and press **Enter**, or click **Send** to the left of **Interrupt**, to queue it for the next model request. **Send** appears when the running task's input contains text; empty or whitespace-only input shows only **Interrupt**. The text stays visible and read-only after queuing, with **Send Now** and **Cancel** on its right. Press **Enter** again to send it now, as **Send Now** does; you can also focus a button with Tab or click it.

- **Cancel** or **Esc** cancels the queued message and returns its draft for editing. The current task continues.
- **Send Now** tries to stop the current generation or running tools and continue with this message. **Steering…** shows while the request is pending; **Interrupt** remains available. If the message has already reached the model, it is not sent again and that request continues.
- **Ctrl+B** interrupts the task even while a message is queued. Without a queued message, the right-hand button is **Interrupt**.

The input clears when the message reaches the model. If the task finishes or fails while the message is still shown as queued, the draft becomes editable immediately. If the message is still being submitted, **Esc** can still withdraw it. If that submission starts a new task, the original draft clears only if you have not edited it. A late delivery confirmation still adds the delivered message to the conversation above the task's final reply and keeps your current draft. A cancellation that arrives after delivery cannot retract the message.

## Ask a side question

Enter `/btw <question>` to ask about the current conversation while the main task continues. The side question uses the current model and existing conversation text and tool results. It cannot read new files, run commands, or use tools. Very long reference text may be shortened to fit the model's context window. Prompt-submission hooks also check side questions: a blocked question is not sent to the model, and any hook reminders apply only to that side question.

A **Side Questions** card opens below the main chat and takes half of the chat area. It shows your question, then a thinking animation, then the complete answer all at once. Long content scrolls within the card. Use the previous/next arrows to browse questions in the order you asked them. Only one side question can run at a time. A new answer stays aligned with the bottom as the card resizes, until you scroll away.

Click **✕** or press **Esc** to close the card. Closing a running question cancels it; a completed answer is kept. You can ask another side question immediately after closing the card. If a completion menu is open, the first **Esc** closes that menu. The main task continues independently, and **Ctrl+B** still interrupts the main task.

Enter `/btw` without a question to reopen the latest answer; when the card is already open on a question or thread, `/btw` does nothing. If this session has no side questions, a warning appears. Saved questions survive restart and session restore and are copied when you fork a session. Failed or cancelled questions are not saved. Clearing or deleting the session, or rolling back to its starting screen, removes its side questions. Switching to another session, reopening the current session, or rolling back cancels a running side question. Answers stay available. Changing the model or agent, or forking and staying in the current session, lets it continue. Side questions do not enter the main conversation. Select part of a question or answer inside the card and click **Quote** to insert a quote label into the card's follow-up input row (click the label to preview it), or click **Copy** to put it on the clipboard (for example, to paste into the main conversation). Selecting text in the main conversation still quotes into the main input bar.

### Follow up on a side question

Each side question and its follow-ups form one thread. While the card is open, type in the input row directly below the scrollable thread and press **Enter** to ask a follow-up on the thread you are viewing. The follow-up sees the current state of the main conversation plus the whole thread's earlier questions and answers. **Ctrl+J**, **Shift+Enter** and **Ctrl+Enter** insert a newline, as in the main input bar.

- Opening the card (or clicking its question or answer text) puts the keyboard in its input row; clicking the main conversation's text still puts it back in the main input. Finishing a main turn does not pull focus away from the card's input row. While focus is inside the card, **PageUp**, **PageDown** and **Ctrl+End** scroll the card instead of the main conversation.
- While a round is running, a follow-up you submit waits in a single queue slot: its text stays visible and read-only in the input row with *Queued · Esc to cancel* below, and starts automatically (clearing the input row) once the running round completes. If the running round fails or is interrupted, the queued follow-up returns to the input row for editing instead of running automatically. Only one follow-up can be queued until it starts or is cancelled.
- While a round is running or queued, `/btw <question>` in the main input bar is refused with a warning and the draft is kept; ask again once the card is free.
- The **Stop** button (or **Esc** with the card focused) interrupts the running round: the card stays open, the question is kept with a notice so you can review or copy it, and nothing is saved. When you submit your next follow-up, any previous unanswered question (interrupted, failed, or refused) is automatically cleared from the card. With the card's input row focused, **Esc** cancels a queued follow-up (unlocking its text for editing), clears a draft, interrupts the running round, and then closes the card.
- An interrupted first question leaves no saved entry, but you can rephrase it in the same card: the thread continues once a follow-up completes.
- Each thread keeps its own draft in the input row. Drafts survive closing and reopening the card, and are cleared when the session ends.
- While a round runs, the card stays on its thread; browse other threads once it finishes. Thread order follows each thread's first question.

Answers appear before saving finishes. If saving fails, a warning appears and the answer stays available until you leave the session. Copy anything you need before leaving. Leaving the session, clearing it, rolling back to its starting screen, or exiting the app may discard a save still in progress. Asking a side question does not change an existing session's position in the recent-session list.

## Resume an existing session

Use `icode -s <id>` to open a saved chat. Copy its 12-digit hexadecimal ID or the full UUID. Both forms accept upper- and lowercase letters, and the full UUID also works without hyphens. If the session cannot be opened, choose **Retry** or **Start new session**.

When the agent is idle, enter `/resume` in the input field to resume the most recent chat session.

If you know the ID, enter `/sessions <session_id>` to open it directly. Use the 12-character short ID or the full UUID, with or without hyphens. A workflow ID opens its saved run history. If no session matches, a warning appears and your current chat stays open.

When another iCode TUI running under the same local user account has the chat open, the dialog shows its process ID and parent process name when available. Once that window is idle, its latest turn and any completed `/btw` answers have been saved, and its background commands have finished, choose **Take Over** to close it and continue the same conversation here. If you opened the built-in `!` terminal in that window, finish your work and run `exit` in the shell to make the chat available for takeover. **OK** closes the initial dialog. If the other window takes time to exit, this window waits and opens the chat automatically. Choose **Cancel** to stay in your current chat while the other window finishes closing.

If the agent fails to load after iCode has closed the current chat, iCode clears the chat and shows the error. If the session is still saved, reopen it from **Chat Sessions** to retry.

To find and resume another session, press **F1**, click `f1 Sessions`, or enter `/sessions` in the input field to open the "Chat Sessions" window. It lists each session's ID, title, directory, last active time, number of conversation turns, and session data size. Each page shows up to 100 sessions, most recently active first. If you have workspaces, a Workspace column showing each session's workspace always comes first; scroll horizontally when the columns do not fit.

- **Filter by where a session was last used**: The "TUI", "CLI", and "ACP" checkboxes above the search field show sessions last used in the TUI, in [`icode run`](../running/icode-run.md), or in an editor or other client connected through [`icode acp`](../running/icode-acp.md). Only "TUI" is checked at first. Sessions from earlier iCode versions count as TUI. iCode remembers your choice until you quit it. Hover over a session to see where it was last used.
- **Switch pages**: Click "Previous" or "Next" below the list.
- **Sort sessions**: Root sessions are sorted by last active time, newest first. On the current page, a forked session whose parent is also listed is indented under that parent (hover it to see "Forked from") and sorts among its siblings; when the parent is not on the current page or in the shown set, the fork appears as a top-level row, so a new fork can still appear at the top of the list. Click a column header to sort the current page, within each group, by that column: "Last Active", "Turns", and "Size" start in descending order, and the other columns in ascending order. Click the same header again to reverse the order.
- **Search sessions**: The window opens with the cursor in the search field at the bottom; once the list shows, press Enter, the up or down arrow key, **Page Up**, or **Page Down** to move to it. Press **Esc** to clear the field, or to close the window if the field is empty. Enter a workspace name, the 12-character session ID shown in the list, a title, the folder name shown in the "Directory" column, or a prompt you previously entered. The full UUID and full folder paths are not searched. Search uses full workspace names; hover over a shortened name to see it in full. The search covers all sessions the checkboxes select, not only the current page, and its results are paged the same way. Sessions found only through a prompt are listed after the others, in italics; hover over one to see the matching text. Very long prompts are searched by their beginning and end, and a session with many prompts by its earliest and latest ones. Last active time and size are not searched. Clear the search to return to the page you were on.
- **Resume a session**: Select a session and click "Resume". You can also double-click it, or select it with the up and down arrow keys and press Enter. iCode closes the current conversation view, loads the selected session, and switches the working directory to the session's saved primary working directory (for a workspace session, the workspace's primary folder); the current session remains saved in the list. Before resuming, check the working directory that will be restored: the "Directory" column shows the folder's name, and hovering over the session shows its full path. If that directory no longer exists, iCode asks you to choose another folder; see [If the working directory is deleted or moved](workspaces.md#if-the-working-directory-is-deleted-or-moved).

A resumed session continues on the agent and model it was saved with. That doesn't change the agent and model a new session (`/new`) starts on: the agent you last chose with `#` (or started with) and your default model.

When you resume a long conversation, iCode shows the most recent messages first. Scroll up or jump from the message list to load earlier messages as you need them.

A resumed conversation shows the model's saved thinking folded to one line above the reply it led to: **Thought:**, followed by how the thinking begins; click it to unfold it. Thinking inside a folded process appears once you open the process. If a reply was interrupted or failed, the thinking shown for the request that was cut off is not saved, so it does not appear.

While the agent works, the folded process shows its latest activity. Click to see each step. When the turn ends, whether with a reply or stopped by an interruption or an error, its intermediate activity folds again; the interruption or error notice stays below it, and the notice’s button (**Continue** after an interruption, **Retry** after an error) carries on in the same row; to send an added instruction, type it in the input field and click **Continue** or **Retry** there. You can also press **Enter** to send a plain-text note. New steps start below the note. If the stopped section contains only a thinking block, that button starts a new activity row below it. Each mid-turn user addition, and each compaction card from compacting during the turn, stays visible and starts a separate activity section. Its header counts the section's tool calls and what they were, for example `12 tool calls: 8 reads · 4 commands`, ending with how many failed or were interrupted, if any; a section without tool calls reads **Activity**. Click the header to inspect that section while keeping its inner details in their current state. Click the header or the vertical guide line to fold it again. A section holding only a thinking block, or only text between tool calls, folds to that block's own row instead. For keyboard access, `/fold` toggles activity sections, tool groups, thinking, text between tool calls and compaction summaries together: it collapses them if any are open, and expands them otherwise. Thinking that is still being written and controls waiting for your input are left as they are. Copy commands still include intermediate replies and keep their original message counts. The last turn recovered from a crash stays open.

Collapsed ordinary tool groups keep their call records and build detail cards when expanded, reducing layout work while the main task runs. Running shell output remains available when you expand the group.

Clicking an activity header keeps focus in the input field. A restored turn waiting for sub-agents folds too, with its waiting notice below. Compressed history uses the same tool counts and activity titles.

If you continue and stop a turn before its original prompt has loaded, the activity title updates as soon as the prompt appears. You can open it while older history is still loading. During loading, your latest `/fold` choice also holds when the continued turn ends and its activity is regrouped. If a hook rejects your next prompt, or an error occurs outside a turn (such as a failed directory change), the previous turn keeps its current fold state.

If a resumed conversation continues on a different model service than before, some earlier reasoning may be left out; see [Switch the current model profile](../configuration/models.md#switch-the-current-model-profile).

## Delete old sessions

Open the "Chat Sessions" window and first check the session ID, directory, and last active time. If you are unsure, resume the session to check its contents, then return to the "Chat Sessions" window. Select a session you no longer need and click "Delete".

Once you confirm deletion, the session's conversation history, snapshots for discarding turns, diagnostic data, and other session contents are permanently deleted and cannot be recovered. Deleting a session does not undo changes the agent has already made to working directory files.

Deleting the current session also starts a new session, like `/clear`. A session open in another iCode instance cannot be deleted; close that instance first. If iCode cannot remove all of a session's files, it shows an error; close any program that may have those files open, then try again.

## Find the session ID and storage location

The current session ID appears in the "Session: ..." area in the upper-left corner of the main screen. IDs for past sessions appear in the list in the "Chat Sessions" window. Click the "Session: ..." area to open the "Session Title" dialog, where you can [copy the session ID or open its folder](#change-the-session-title).

Enter `/settings sessions`, or press **F10** and select the "Sessions" tab. The "In use" text below "Session storage root" shows the actual `sessions` directory currently in use. Each session is saved in a subdirectory named after its session ID.

If you have not customized the session storage root, the `sessions` directory defaults to `~/.chrys/sessions` on macOS and Linux, and `%APPDATA%\chrys\sessions` on Windows.

The root setting names the folder that contains `sessions`. If the configuration folder, the session storage root, or `sessions` itself is a symbolic link (or a Windows directory junction), "In use" shows the folder it leads to, which can have a different name. Sessions stored there work as usual.

On macOS, these folders can also be on an exFAT drive. exFAT drives do not keep separate permissions for each user, and neither does a drive with "Ignore ownership on this volume" selected in its Finder Get Info window. On such a drive, other accounts on this Mac can read and change the configuration, sessions, and keys that iCode stores there. To keep them from other accounts, put these folders on the Mac's internal disk, or on a drive that is not exFAT and does not have that option selected.

To back up or move your configuration, copy the whole configuration folder.

## Migrate session storage

To change where sessions are stored, set a new session storage root and migrate existing sessions to it. The new location takes effect after a restart; changing the storage location alone does not migrate existing sessions automatically.

Before starting, finish the current task and close other iCode instances, then follow these steps:

1. Enter `/settings sessions`, or press **F10** and select the "Sessions" tab, then choose a new root directory under "Session storage root".
2. Click "Migrate sessions". Check that "From" is the `sessions` directory currently in use and "To" is the `sessions` directory under the new root, then click "Migrate".
3. Wait for migration to finish, then handle any sessions that were not copied according to the results:

   | Result | Meaning | Next step |
   | --- | --- | --- |
   | Copied | The session was copied to the destination directory. | No action needed. |
   | already present | The destination already contains the same session ID, so it was skipped. iCode does not compare or update the destination contents. | If you cannot confirm which version is at the destination, use an empty destination directory and migrate again, or keep the source data. |
   | active | The session is open in an iCode instance, so it was skipped. | Close other instances and retry. If it is the current session, close settings and run `/new`; do not send a message in the new session, then migrate again. |
   | busy | The session is being saved or is in use by another operation, so it was skipped. | Wait for the operation to finish, then retry. |
   | failed | The session could not be copied. | Use the paths and reasons listed in the window to resolve permission or path issues, then retry. |

4. After handling sessions marked "active", "busy", or "failed", click "Close", then click "Migrate sessions" to migrate again (the "Migrate" button is disabled after each migration). Repeat until all sessions you want to keep have been copied.
5. Close all iCode instances and restart, then press **F1** to open the "Chat Sessions" window and confirm that important sessions appear and can be resumed.

To migrate a session with a raw HTTP log, choose a destination that supports files only your account can access. Read-only and locked logs keep those settings. If migration fails, check the error or choose another destination. A forked session writes its own raw HTTP log. Earlier logs stay in the parent session.

Migration keeps the original data in the source directory; it is not deleted automatically. After confirming that migration is complete, if you need to free up space, close iCode and archive or delete the old `sessions` directory shown under "From" in the migration window. Manual deletion cannot be undone.

## Check token usage and speed

While an agent replies, the status bar above the input shows how fast text is arriving, for example `92 tok/s`. It goes away when no text has arrived for a few seconds, such as while a tool runs. It is a rough figure counted from the text on screen.

To see usage across all your sessions, type `/usage`. The window has two tabs: click one, or press **Tab**, to switch. The window's bottom border lists the keys for the tab you are on, and **Esc** closes it. The numbers are from when the window opened; type `/usage` again for newer ones.

**Overview** shows one date range at a time. Click a range at the top, or press the left and right arrow keys:

- **New**: the tokens this range added: input the provider did not serve from its cache, plus output, including thinking. This is the number to watch; cached input is listed separately because it is much larger and usually costs much less.
- **Hit**: how much of the input came from the provider's cache.
- **Trend**: new tokens over the range: hour by hour for **Today**, day by day for **This week**. For a longer range, click **Daily** or **Weekly**, or press **t**. A column with only the faint pattern has no new tokens.
- **Group**: a table of totals by model, by source (the main agent, sub-agents, workflow nodes and background tasks such as session titles), by working directory or by model profile. Click a button above the table or press **g** to switch. The up and down arrow keys, or a click, move between rows. On a narrow window the table shows fewer columns.
- **Profile**: totals for each of your model profiles, so you can see how much went through each subscription. Profiles are shown by their current names. **Other profiles** collects requests through profiles you have since deleted, and requests whose profile was not recorded. When a model was used through more than one of your current profiles in the range, the **Model** table shows it once for each profile, for example `glm-4.6 · Work` and `glm-4.6 · Personal`, so you can compare their usage and speed.
- **TPS**: tokens per second, how fast a model produced output, from its first chunk to the end of the response, across all the requests that streamed. It depends on your provider and your network, so it may differ from a provider's published speed.

**Calendar** shows one month of new tokens, with stronger colors on heavier days; the line under the calendar says what each color means, or only the lowest and highest on a narrow window. When the window has room, each day also shows its tokens. Click a day or use the arrow keys, and the panel beside the calendar shows that day's numbers and top models; a very narrow window leaves the panel out. Click the arrows beside the month, or press **[** and **]**, to change the month.

Keep in mind:

- Days follow your computer's time zone, and weeks start on Monday.
- Requests that ended before the provider reported usage count as calls but add no tokens. The line at the bottom of **Overview** says how many there were in the range, and the foot of the day panel says how many on that day.
- Deleted sessions and external ACP agents are not counted.
- Sessions saved by older versions may show fewer cache reads for DeepSeek and no usage for requests that failed partway.

## Inspect session timing

Press **F12** to open the trajectory dashboard. **Overview** summarizes time and usage; **Timeline** shows individual turns and operations; **Insights** helps explain delays; **Session data** shows the saved session. Long sessions are analyzed in the background while a loading indicator is visible. The timing analysis preserves overlapping operations, so parallel work is not counted twice on a critical path.

If iCode can't record a session's trajectory, it shows a warning that trajectory recording is off for the session. You can keep working as usual; only the dashboard and the export get nothing new from that session. Workflow runs don't show this warning. Common causes are an earlier recording of the session that hasn't stopped yet (closing the iCode windows that had the session open ends it), files in the session's `trajectory` folder that other users can read or that belong to another user, a `trajectory` folder that is a link, a trajectory key (`trajectory-hmac.key` in the iCode configuration directory) that iCode can't read, and a trajectory that iCode can't safely add to, such as one written by a newer iCode version.

If a shell command's file content comparison cannot be completed because a file is unreadable, the file-change overview marks detection as incomplete. The recorded change list may omit changes; check the affected files or your Git diff before relying on it to discard turns and restore files. Files deliberately excluded from content comparison by the size or binary-file limits do not by themselves trigger this warning.

## Link file changes and model requests in session data

If you build reports from a session's files, link records by the IDs below instead of by timestamps or the order of tool calls. Records from older iCode versions don't have these IDs, and some records never get one; when an ID is missing, treat the link as unknown.

**Which tool call changed a file.** Each file change recorded in `session.json` has a `tool_operation_id`. In `trajectory/events.jsonl`, the `tool.operation.started` and `tool.operation.finished` events of that tool call have the same value as their `operation_id`, including for tools run by sub-agents. For tool calls made by the main agent, the tool call entry in the reply message's `contents`, and the matching result entry in the tool message that follows, also carry the same value as `_chrys_operation_id`. The reply message itself has a different `_chrys_operation_id`, which identifies the model request (see below). One tool call can change several files.

**Which request returned a model reply.** Each model reply message in `session.json` carries `_chrys_request_attempt_id`, the ID of the HTTP request that returned it. The message's `_chrys_operation_id` is the `operation_id` of the `model.request.*` and `model.exchange.finished` events for that reply. In `trajectory/events.jsonl`:

- `model.request.prepared` marks a request iCode is about to send, and `model.request.headers_received` marks the provider's response to it. Both carry the same `request_attempt_id`. The second also records the HTTP status and, when the provider sends one, the provider's own request ID as `provider_request_id`.
- Each automatic retry or redirect is a separate request with its own ID. A request with no `model.request.headers_received` event may have failed before it reached the provider.
- A received response doesn't mean the reply finished. To see how the reply ended, check the `model.exchange.finished` event with the same `operation_id`.

iCode also sends this ID to the provider in the `Chrys-Request-Attempt-Id` header, so you can find the request in a gateway or proxy log. If you turned on raw HTTP logging, each request's `exchange_id` in that log is the same ID.

These IDs only link records. A file change detected after a shell command keeps its own confidence: the ID doesn't prove that the command made the change. The IDs also don't count changed lines.

## Export a session's turns and model requests

To investigate failed requests or analyze token usage, export the session's turns, model requests and retries to a JSON file. Replace `<id>` with your session ID:

```bash
icode trajectory export --session <id> --format turns --out turns.json
```
