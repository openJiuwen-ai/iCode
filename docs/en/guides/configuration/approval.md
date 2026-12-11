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

In MANUAL and AUTO modes, built-in file writes or edits targeting paths outside the session's working directories always ask for human confirmation and display the resolved destination (BYPASS skips this check).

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

## Remember approvals

For Shell commands and file edits, you can remember an approved request so identical calls do not ask again:

1. Check **Don't ask again for this command** (or **Don't ask again to modify these files**).
2. Choose a scope: **This session** (persists when restored) or **This working directory** (**This workspace** inside workspace sessions, shared across sessions using the same directory or workspace).
3. Click **Approve**.

The following are never remembered: judge-approved calls in automatic mode (flagged calls you approve manually can still be remembered), requests edited in the dialog, commands specifying a custom run folder, writes outside the working directories, calls touching sensitive files, and sub-agent, workflow, or MCP tool calls.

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

Session-scoped approvals are removed when the session is deleted and are not copied by `/fork`. Working-directory and workspace approvals remain until cleared (use the full ID for a deleted workspace).

## Understand automatic approval and safety protections

These operations normally run without prompting:

- Safe, read-only Shell commands with unambiguous, non-sensitive targets (such as `ls`, `cat`, `grep`); commands with unresolved wildcards or variable expansions still go through approval.
- Bash commands matching an optional user-level [Structured Shell Pre-Judge](./prejudge.md) policy (applies across agent profiles and workspaces, satisfying `shell: require` before remembered approvals or the AUTO judge; mandatory sensitive-target checks and the Shell Command Filter still apply, and `DEFER` falls back to normal approval).
- File writes inside a Git repository in the session's working directories that do not touch sensitive targets (can be turned off under **Settings → Safety → Approval → Allow file edits in Git repositories**).

These operations are protected by default in MANUAL and AUTO modes (BYPASS skips them):

- **Sensitive targets**: Shell commands or file reads/writes accessing `.env` files, credentials, or private keys always require approval, even for reads or inside a Git repo.
- **Skill scripts**: Run locally with your user permissions and no sandbox, so they request approval by default; inspect third-party skills before running them.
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
