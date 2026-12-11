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

## Personalized approval baselines

Use a baseline when you want to review the evidence for a recurring file operation and grant a precise scope. For example, an overwrite rule for `docs/*.md` covers existing Markdown files directly under `docs/` in the same physical root and workspace. Creating a file, editing a paragraph and changing a file in a subdirectory each require their own matching permission. A single approval can support a candidate. Only an explicit `activate` grants ongoing permission.

| What you want | Which control to use |
| --- | --- |
| Allow ordinary writes in a workspace Git repository | Enable direct Git writes. This native shortcut runs before baseline matching. |
| Repeat a known command or modify the same files | Choose **Remember Approval** in the dialog. The grant takes effect when you approve. |
| Restrict permission by operation and path, or review past decisions first | Inspect a baseline candidate’s evidence, operation, selector and scope before activating it. |
| Review intent on each remaining call | Use the approval judge in automatic mode or decide yourself in manual mode. |

**To stop using a rule immediately**, find its ID with `icode approval baseline list` and run `icode approval baseline revoke RULE_ID`. Add `--session SESSION_ID` to pause it in one session. The command prints the affected rule ID and scope. Check for `revoked` with `list`. Git shortcuts, remembered grants and other applicable rules can still approve future calls.

A chat instruction such as “Ask me before editing that file again” takes effect only when learning recognizes and saves the withdrawal. Use the filename if the previous turn involved several targets or other tools. With the default settings, run `learn` manually. Even with scheduling enabled, another call can arrive before the worker processes the message. Use `revoke` for immediate confirmation.

### Schedule suggestions

This user setting schedules a run after every three successfully saved main-agent replies.

```yaml
approval:
  baseline_learning_interval_replies: 3
```

The default `0` pauses counting and new scheduling. Tool calls, failures, interruptions and failed saves contribute zero. A successful saved retry counts once. Resuming keeps the count. A fork starts at zero. Changing the interval preserves progress and checks the new threshold on the next successful save. For example, lowering it from five to two after two replies triggers on the next saved reply and resets the count. Use **Safety → Approval** or run `/reload` while idle after editing settings. If you tested an earlier revision, rename `approval.baseline_learn_every` to the key above and use `CHRYS_APPROVAL_BASELINE_LEARNING_INTERVAL_REPLIES` for the environment override.

Each engine runs one extraction at a time. Repeated triggers for a session share one pending request. The worker reads the latest saved history when it reaches that session and uses the last requested profile. It checks all withdrawals first. Automatic extraction records fingerprints of processed evidence in the session’s `approval-learning.json`. It skips unchanged evidence for the same model, including successful empty results. When saving progress, it keeps the current fingerprints and up to 4,096 others so switching back to a recent model can reuse earlier results. Evicted evidence may be processed again. Failed batches can retry on a later trigger. Closing iCode cancels background work. Manual `learn` reconsiders the full selection.

Extract preferences using a saved session ID and a configured iCode model profile ID:

```sh
icode approval baseline learn --session SESSION_ID --model MODEL_PROFILE_ID --anchors both
icode approval baseline list
icode approval baseline activate RULE_ID
icode approval baseline revoke RULE_ID
```

Choose `query` for preference-bearing user instructions, `call` for approved calls, or `both` to combine them. Overlapping anchors in one turn and workspace share a slice. Learning sends the selected user text, actions, paths and decision sources to the chosen model. Rejections, changed arguments and follow-up corrections supply counterexamples. Older sessions with missing historical state or decision provenance provide limited candidate evidence. A baseline match never reinforces its own rule. Inspect the selector, regex, operation and evidence IDs with list before activating a candidate.

Learning reads the original calls and approval decisions from saved history, including compressed turns. A clear instruction in the next turn can withdraw an earlier approval, even after an interruption. For example, “Ask me before editing `docs/guide.md`” counts as a counterexample. “Don’t ask me before editing `docs/guide.md`; allow it directly” preserves the approval. For a file with a single-word name, use backticks when referring to it. A reference such as “that action” needs a single identifiable target. Conditional or ambiguous wording does not create a durable counterexample.

A single manual approval, judge approval or native auto-approval can support a candidate with no quoted preference. The learner labels a preference inferred from decisions as `inferred`, an explicit standing preference as `ongoing`, and a one-time permission as `once`. A repeated permission limited to the current session is labeled `session`. The inferred, ongoing and session durations can produce candidates after validation. One-time suggestions are skipped. Every new rule needs manual activation. Relearning merges evidence and preserves existing active or revoked states. Entries live in `approval-baselines.json` in the user configuration directory.

Each candidate in `list` shows its proposed `scope` and `session_id`. Plain `activate RULE_ID` uses that scope. The default covers future sessions in the same named workspace and physical root, or the same root outside named workspaces. For a shared candidate, use the following commands to limit your decision to one saved session. Both accept the short ID shown by iCode or its full UUID.

```bash
icode approval baseline activate RULE_ID --session SESSION_ID
icode approval baseline revoke RULE_ID --session SESSION_ID
```

A session decision has its own rule ID. Activating a shared candidate for one session leaves the shared candidate available for later review. Revoking a shared rule for one session makes matching calls fall back to native approval there, even when another personalized allow rule overlaps. Other sessions keep their decisions. To undo the exception, activate the revoked session rule by ID. Session decisions follow the saved session when resumed. A fork or a new session has a different ID.

After `learn`, “For this session, ask me before editing `docs/guide.md`” creates an exception for the observed path. “For this project, ask me before editing `docs/guide.md`” withdraws matching grants in that workspace. Learning saves recognized withdrawals before requesting model suggestions. A session withdrawal follows the message that requested it, including when a fork replays that message. If an older fork lacks the original session for a message, the learner skips its session-only withdrawal. The config file retains session records for inspection after the session is deleted. Version 4 records shared counterexample IDs. Version 5 tracks processed session withdrawals separately from the 64 evidence entries displayed per rule. The store reads older versions and imports session withdrawal IDs still present in their evidence. After manual reactivation, replaying the same evidence preserves the active rule. A new counterexample can withdraw it again. Older formats saved only paths, so the first identified counterexample after upgrade counts as new evidence.

For older records the learner uses the recorded workspace ID when available. Otherwise it looks up the saved session in the iCode workspace registry and verifies the primary directory. Without a reliable binding, the rule applies only to sessions in the same directory outside a named workspace. To use a previously stored rule with an empty `workspace` in a named workspace, run `icode approval baseline activate RULE_ID --workspace "Workspace name"`. A workspace ID also works. The primary directories must match. After binding, use `list` to find the new rule ID. The previous unscoped rule appears as `revoked`.

Personalized baselines cover creates and overwrites through the built-in `write_file` tool and edits through `edit_file`. Each operation needs its own rule. Shell commands, including writes to the same file, follow the existing Shell approval and execution settings. The learner uses only calls to the two file tools.

Personalized rules use the operation and the path relative to the physical workspace root. iCode resolves parent directory links before checking scope and sensitive destinations. A final symlink or a file with multiple hard links is ineligible for personalized approval. Other approval mechanisms still apply. iCode checks the target again before writing. Rules do not follow files across renames or track past hard links.

Grants require the recorded spelling or a matching selector. Withdrawals also check case and Unicode variants against the filesystem. On a case-sensitive volume, rejecting an overwrite of `docs/README.MD` leaves `docs/*.md` and its candidates intact when the rejected file has one link and the spelling `docs/README.md` inferred from the wildcard is confirmed absent. A create normally targets a missing name. If a recorded edit or overwrite target disappears, or identity cannot be checked, withdrawals remain conservative. A missing recorded spelling cannot establish that two case variants were independent approvals. A reference such as “that file” still needs a unique target.

### Withdrawing permission for a particular operation

If one turn both edited and overwrote the same file, “Ask me before overwriting `docs/guide.md`” selects only the overwrite. The learner distinguishes creating, overwriting and editing. A general request to ask before modifying the file needs a unique operation. If the named operation did not occur or the target is ambiguous, inspect `list` and revoke the intended rule by ID. The withdrawal count from `learn` includes previously processed records.

You can quote the path used in the call, `./docs/guide.md`, the recorded workspace-relative target or its absolute path. For a directory link, iCode associates the recorded spelling with the physical target captured at approval time. Changing the link later does not redirect the withdrawal. Historical aliases are usable only when the original spelling was saved. These aliases do not extend grants.

### If personalized approvals are paused

Normal updates allow up to 1,000 active or candidate rules and a 2 MiB store. Withdrawals can use up to 4 MiB in total. Session vetoes and shared counterexamples do not consume grant slots. iCode keeps prior withdrawals when space runs low.

While replacing the store for a withdrawal, iCode creates `approval-baselines.paused` beside it. If the lock or initial read fails, iCode tries to save a separate `approval-baselines.blocked` marker so another writer cannot clear it. If the update fails or is interrupted, either marker disables personalized approvals across restarts. Native shortcuts and remembered grants still apply. Automatic learning logs the error. The CLI reports the pause and the marker path. An `active` row in `list` cannot approve calls while paused.

Stop other writers before recovery. Back up the store, restore write access or address the size limit, retry affected withdrawals and verify the resulting rules. If you must start with an empty store, keep the old file as a backup and review any grants before reactivating them. Remove the listed markers only after checking all affected permissions. A later successful write cannot confirm an earlier failed withdrawal. If even the marker cannot be written, only the current process can enforce the pause. Stop other sessions and retry before restarting.

### Review the evidence behind a selector

If a shared counterexample arrives first, learning filters out matching proposals. If the candidate already exists, it becomes `revoked`. Its original evidence stays available and `candidate_withdrawal` records one triggering counterexample. Discarding a session candidate does not create a session veto. Replaying the affected session also repairs older stale candidates. After explicit activation by ID, replaying the same evidence preserves that decision. A new counterexample can withdraw the rule again.

`approval baseline list` shows up to 64 matching shared counterexamples in `shared_counterexamples`, including paths and evidence IDs. The total is in `shared_counterexample_count`. Check the rule state as well. A reactivated rule can still have historical counterexamples.

`approval baseline list` shows each decision source (human, judge, native policy or unknown), the observed file and references to the original guidance. Rules report `ongoing` for explicit standing grants and `inferred` for behavior-based suggestions. A candidate stays inactive until you activate it.

One observed approval can support an exact file. A suggested direct-child wildcard requires a matching explicit grant or independent human approvals for two different matching files in the same scope. Inspect `generalization` and the cited evidence IDs. To choose a wider scope yourself, run `icode approval baseline activate RULE_ID --selector 'docs/*.md'` on an exact candidate. To widen a revoked session rule, first activate its exact rule ID, then run the command with `--selector`. Other session exceptions still apply.

On Windows, saving a session, forking it or rolling it back writes the primary `session.json` with the current user as owner and access restricted to that user. This also applies when personalized approval is off. The writer verifies the temporary file before replacing the previous checkpoint. Existing files keep their permissions until rewritten.

New decisions keep their original identity and message references across compression, restore and fork. One-off instructions still apply after mid-turn guidance. An image-only message counts as present. If any original guidance is missing or has no usable text, the learner skips new suggestions from that call.

A verified rejection in the approval dialog still counts as a counterexample when learning runs. Editing the arguments counts against the original proposal only. A recorded session restriction or a session limit in the available guidance keeps that withdrawal local. Once saved, a session withdrawal stays local even if a later replay lacks the original message. A later verified user withdrawal can still identify the target of the call.
