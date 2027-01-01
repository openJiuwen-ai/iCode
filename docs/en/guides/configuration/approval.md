# Configure approval modes

When an agent invokes tools such as Shell commands or file writes, iCode can require approval first. This guide covers switching approval modes in the TUI, handling requests, remembering approvals, and approval behavior across entry points.

## Understand the three approval modes

Which tool calls require approval is determined by the agent profile's `approval` policy together with iCode's safety rules (see the [approval field in the agent profile reference](../../reference/agent-profile.md#approval)). The approval mode controls how those requests are handled:

| Mode | Behavior |
| --- | --- |
| MANUAL | Opens a dialog and waits for you to approve or decline. |
| AUTO | An approval judge model evaluates calls—safe calls run automatically; suspicious ones are flagged for you. |
| BYPASS | Runs tool calls without asking, even when approval policies or approval safety rules require approval. |

**Approval judge model**: Automatic mode invokes an approval judge model with the tool call and current context. It defaults to your session model; to change it, press **F10 → Settings → Models & Agents** and update **Approval judge model** under **Model roles**.

> **Tip**
>
> **Manual mode does not prompt on every tool call.** Only calls that require approval open a dialog; safe read-only or auto-approved operations still run directly (see [Understand automatic approval and safety protections](#understand-automatic-approval-and-safety-protections)).

In MANUAL and AUTO, you must confirm each write or edit that built-in file tools make outside your working directories, except in [the current session’s temporary folder](../daily-use/sessions.md#session-temporary-files). The dialog shows the resolved path. BYPASS skips this check.

In that folder, the agent can create, edit or overwrite ordinary files without approval, even if you set file writes to `require`. Clearing or deleting a file still requires review. So do reads and writes involving sensitive data or existing files larger than 1 MiB. The usual rules apply to Shell commands and system temporary folders.

## Switch approval modes in the TUI

Switch modes at any time—even while a task is running (open dialogs are unaffected; later calls use the new mode):

- Enter `/approval` in the input field and press **Space** or **Enter** to pick a mode, or pass it directly (for example `/approval auto`).
- Click the approval mode label in the upper-right corner of the TUI.

### Set the default approval mode

The TUI starts in manual mode on first launch and remembers your mode choice across launches, including bypass (launching in bypass displays a warning). To change only the default for future launches without switching the current session, open **F10 → Settings → Safety** and update **Default approval mode** (bypass cannot be saved as a default there).

## Choose how automatic review works

Automatic mode offers two review strategies, defaulting to **Direct review**:

| Strategy | Description |
| --- | --- |
| Direct review (default) | Weighs your request and the proposed action together—runs safe calls and asks you about suspicious ones. |
| Individual risk checks | Evaluates a risk checklist (such as deleting or emptying files, sensitive file access, sensitive data transfer, or violating user boundaries); when human confirmation is needed, the dialog explains why. |

With either strategy, if the judge model is unavailable, times out, or fails to produce a valid verdict, iCode falls back to asking you rather than auto-approving. This setting applies only in automatic mode and does not affect unguarded actions or [remembered approvals](#remember-approvals).

To change it:

1. Run `/approval auto` to switch to automatic mode.
2. Open **F10 → Safety → Approval**, choose **Direct review** or **Individual risk checks** under **Automatic review strategy**, and close Settings.

## Handle approval requests in the TUI

Tool calls requiring approval open the **Approval Required** dialog showing the tool name, arguments, and planned file diff for edits:

- Press **Y** to approve or **N** to decline (or click the buttons; **Esc** does not dismiss the dialog). If a [human approval timeout](#set-the-human-approval-timeout) is set, unanswered requests are declined automatically when it expires.
- When declining, you can enter a reason to guide the agent's next step (entering a reason disables Approve).
- In automatic mode, **Reviewing** appears while the judge evaluates a call; safe calls run silently, while flagged calls open the dialog with **Flagged by Auto-Review** explaining why. To view every call as it is evaluated, disable **Show the approval dialog only when Auto-Review flags a call** under **F10 → Settings → Safety**.
- While a dialog awaits your input, the terminal tab prefixes its title with `?` (see [Follow a task in the terminal tab](../daily-use/sessions.md#follow-a-task-in-the-terminal-tab)).

In the local terminal, wait for the preview before approving a file overwrite. If the file changes during review, iCode asks you to review the changes again or stops the write.

## Remember approvals

For Shell commands and file edits, you can remember an approved request so identical calls do not ask again:

1. Check **Don't ask again for this command** (or **Don't ask again to modify these files**).
2. Choose a scope: **This session** (persists when restored) or **This working directory** (**This workspace** inside workspace sessions, shared across sessions using the same directory or workspace).
3. Click **Approve**.

The following are never remembered: judge-approved calls in automatic mode (flagged calls you approve manually can still be remembered), requests edited in the dialog, commands specifying a custom run folder, writes outside the working directories, calls touching sensitive files, and subagent, workflow, or MCP tool calls.

For simple commands, **Advanced options** offers **Allow arguments added to the end of this command**. Enabling it allows extra trailing arguments without prompting (for example, remembering `git push origin main` also allows `git push origin main --force`), so leave it unchecked unless you trust every possible argument.

### Manage remembered approvals

Use `icode approval` to inspect or clear remembered approvals:

```bash
icode approval list                          # list all remembered approvals
icode approval list --workdir /work/demo     # filter by working directory
icode approval list --session SESSION_ID --json
icode approval revoke GRANT_ID               # remove one approval by ID
icode approval clear --workdir /work/demo    # clear all for a working directory
icode approval clear --session SESSION_ID    # clear all for a session
icode approval clear --workspace NAME        # clear all shared approvals for a workspace
icode approval clear --all                   # clear everything
```

If some stores cannot be read, `icode approval list` still prints the records it could read, writes an explanation to stderr, and exits with status 1 so the failure is not mistaken for an empty list. When the unreadable store belongs to one session, the message suggests `icode approval clear --session <id>` to repair only that session; when the shared store itself cannot be read, it also suggests `icode approval clear --all`, which clears every workspace, workdir and session approval. A store that cannot be repaired is reported by path and reason instead of a command: the store is a directory, a link or another user's file; its `.lock` sidecar is not a regular file, or that lock cannot be opened for reading and writing (the lock is opened for read and write, so a read-only or write-only `.lock` blocks every clear even though the store itself could be replaced); the session folder name is not a session ID; or the name cannot be written on one line or would need shell quoting, so `--session` would not reach this store. When the obstacle is the parent directory — it is not writable, or a link or reparse point sits in the parent chain — the hint names that directory rather than the store file, because the store file is not in the way. Paths in these repair hints are an escaped display form, not the file name: `\\` stands for one literal backslash and `\xNN` for one control character, so two stores whose names differ only in that way stay distinguishable on one line. On POSIX a read-only store *mode* is not such a case, because clearing replaces the file instead of writing into it; on Windows the read-only attribute does block the rename, so it is reported. `clear --all` clears the shared store first, so it stops there rather than deleting session grants that still work.

Session-scoped approvals are removed when the session is deleted and are not copied by `/fork`. Working-directory and workspace approvals remain until cleared (use the full ID for a deleted workspace).

## Personalized approval baselines

If you already know which command or files to approve again, select [Remember Approval](#remember-approvals) in the dialog. Your choice takes effect as soon as you approve. To review past decisions and choose which operations to allow on which files, ask iCode to suggest personalized rules.

For example, you can let the main agent edit part of `docs/guide.md`. Overwriting the whole file or creating a file requires separate permission. Personalized rules apply only to the built-in file write and edit tools. Sensitive files and Shell commands keep their usual approval requirements.

### Review and enable suggestions

**A one-time approval covers only that request.** iCode can use it to suggest a rule. You must enable the rule before it can approve future requests.

1. Find the [session ID](../daily-use/sessions.md#find-the-session-id-and-storage-location) in `/sessions`. In a terminal, run `icode model list` and choose a model profile ID. During learning, iCode may send relevant user messages, file paths, operations and approval information to that model.
2. Substitute both IDs below to learn from the saved session and list the rules.

   ```sh
   icode approval baseline learn --session SESSION_ID --model MODEL_PROFILE_ID
   icode approval baseline list
   ```

3. Find a rule marked `candidate`. Check the supporting decisions, operation, file paths and which sessions the rule covers. For example, `file.edit` on `docs/*.md` allows edits to all files ending in `.md` directly under `docs/`, including files added later. It excludes subdirectories.
4. If the scope suits you, replace `RULE_ID` with the rule's `id` below. To enable a shared suggestion for just one session, append `--session SESSION_ID` to the command.

   ```sh
   icode approval baseline activate RULE_ID
   ```

Run `icode approval baseline list` again to check that the rule is `active`. Shared rules also apply to other sessions in the same workspace or working directory.

Learning saves withdrawals before opening the model client. If setup or a later step fails, saved withdrawals still apply. The terminal reports how many withdrawal records were processed, including earlier ones. Run `icode approval baseline list` to check which rules are active.

### Revoke a rule

**To stop using a rule immediately**, run the following commands and check that the state changes to `revoked`.

```sh
icode approval baseline revoke RULE_ID
icode approval baseline list
```

To stop using a shared rule in just one session, append `--session SESSION_ID` to the `revoke` command. Look for a separate `revoked` entry for that session. The shared rule stays active in other sessions.

In your next message after an edit, you can also say “Ask me before editing `docs/guide.md` again.” **A request in chat takes effect only after iCode recognizes and saves it during learning.** By default, you need to run `learn` manually. Even with automatic learning on, the next operation may happen first. Check with `list` and use `revoke` if the rule is still active.

When a turn touches several files, use the exact path and capitalization shown for the call. For example, say “Ask me before editing `A.md` again” if a personalized rule covered `A.md` and another edit used a remembered approval or BYPASS mode. If iCode cannot identify the target of another call, such as creating a file in a new directory, “that file” will not revoke a rule. A different spelling must refer to the same file for iCode to accept it.

If you reject a file write or edit in the approval dialog, the next round of learning may withdraw matching suggestions or rules. If the request was marked as session-only, mentioning “this project” in the original task does not extend the rejection to other sessions. A timeout, cancellation or failed approval request blocks that call without changing your rules or suggestions.

Older sessions may record both a timeout and a refusal as a user rejection. When the saved call lacks a structured authorization record, learning ignores that rejection. If the older approval log is unreadable, iCode skips calls that depend on it and continues processing structured records. Use `revoke` to withdraw a rule directly.

After you revoke a rule, other rules, [remembered approvals](#manage-remembered-approvals) or [automatic approval for Git repositories](#understand-automatic-approval-and-safety-protections) can still allow the same operation.

### Turn on automatic learning

Automatic learning is off by default. To learn without running `learn` manually, set a learning interval. For example, with an interval of `3`, iCode starts learning after every three successfully saved replies from the main agent in each session. It uses the current model in the background while you continue chatting.

**Edit your user settings file**

Use `~/.chrys/settings.yaml` on macOS and Linux or `%APPDATA%\chrys\settings.yaml` on Windows. If the file already has an `approval` section, add or update the interval there.

```yaml
approval:
  baseline_learning_interval_replies: 3
```

Save the file and run `/reload` in iCode when the agent is idle.

**Check the results**

Run `icode approval baseline list` in a terminal. Learning can revoke existing rules and suggest new ones. You still need to review and enable each `candidate` manually. The list may stay the same if there are no suitable suggestions.

If the model returns an invalid format, iCode asks it to try again. If the second response is also invalid, iCode skips that batch and continues with later records. It retries the affected records on the next automatic run. After another failed run, automatic retries stop for those records with that model. You can still run `learn` manually.

**Counting replies and pausing learning**

- A reply counts once even if it uses several tools. Failed or interrupted replies do not count. A retry counts once if iCode saves the successful reply.
- Resuming a session keeps its count. A session created with `/fork` starts its reply count at zero. It inherits the identifiers of evidence already processed and tracks its own learning progress from then on.
- Changing the interval keeps the count. iCode checks the new interval the next time it saves a successful reply.
- Set the interval back to `0` to pause counting and automatic learning and clear queued tasks. Requests already sent can finish and save their progress. While paused, iCode sends no further batches or retries for malformed responses. Enabled rules stay active, and you can still run `learn` manually.

Each trigger records the current model and the saved session version. If multiple triggers for a session are waiting, iCode keeps only the latest one. If the saved version has changed when the task reads it, iCode skips the task. Requests already sent may finish, but earlier tasks cannot send later messages to the previous model or apply later withdrawals.

Pausing keeps your history. Content saved during the pause may still be used when you run `learn` manually or when automatic learning next triggers after you resume it.

## Understand automatic approval and safety protections

These operations normally run without prompting:

- Safe, read-only Shell commands with unambiguous, non-sensitive targets (such as `ls`, `cat`, `grep`); commands with unresolved wildcards or variable expansions still go through approval.
- Bash commands matching an optional user-level [Structured Shell Pre-Judge](./prejudge.md) policy (applies across agent profiles and workspaces, satisfying `shell: require` before remembered approvals or the AUTO judge; mandatory sensitive-target checks and the Shell Command Filter still apply, and `DEFER` falls back to normal approval).
- File writes inside a Git repository in the session's working directories that do not touch sensitive targets (can be turned off under **Settings → Safety → Approval → Allow file edits in Git repositories**).

With `approval.default: auto` and `approval.overrides: {}` explicitly set, Bash commands such as `if command -v git; then echo ok; fi` and `xargs -n1 wc -l` can run without prompting (omitting `approval.overrides` keeps the default `shell: require` override). With `shell: require`, `xargs -n1 wc -l` does not qualify for the read-only shortcut; use `xargs -n 1 wc -l` instead.

These operations are protected by default in MANUAL and AUTO modes (BYPASS skips them):

- **Sensitive targets**: Shell commands or file reads/writes accessing `.env` files, credentials, or private keys always require approval, even for reads or inside a Git repo. Commands that print environment variables, such as `printenv` or `env` without a program, also require approval, including when quoted or run through wrappers such as `sudo`.
- **Skill scripts**: These run locally and request approval by default. When enabled, the [process sandbox](file-sandbox.md) limits their file access. Inspect third-party skills before running them.
- **Web tools**: `web_search` and `web_fetch` require approval by default (explicit `approval.overrides` still win; provider-run web search is outside these rules). See [Approve web tool calls](./web-tools.md#approve-web-tool-calls).

## Verify approval modes in the TUI

Select the built-in Code Agent and send:

```text
Use the Shell tool to run icode --version
```

- **MANUAL**: Opens the approval dialog, then prints the version after you approve.
- **AUTO**: Shows **Reviewing**, usually approves automatically and prints the version (or flags it for your decision).
- **BYPASS**: Runs immediately and prints the version without prompting.

## Approval modes in other ways of running iCode

- **Headless CLI (`icode run`)**: Always runs in bypass mode.
- **iCode ACP server**: Defaults to manual; pass `icode acp --approval manual|auto|bypass` to set the initial mode, or switch from capable ACP clients.
- **Browser-hosted TUI (`icode serve`)**: Uses the same TUI controls described above.

## Set the human approval timeout

Open **F10 → Settings → Safety → Approval** and set **Human approval timeout (seconds)** (applies to both TUI and ACP). The default is **0 (no timeout)**; positive values set a limit in seconds. Restart iCode after saving.

When a timeout is set, unanswered requests are automatically declined once it expires. Without a timeout, requests wait until answered, cancelled, the session closes, or the ACP server stops.

### Sandbox access requests

An optional sandbox's access request belongs to the execution that raised it. Stopping or replacing that execution invalidates its pending access requests, including those of its children. Late replies and unavailable previews cannot grant new access. A valid access grant still leaves ordinary tool approval and the final execution check in place.
