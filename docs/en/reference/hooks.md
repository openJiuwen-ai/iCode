# Hooks configuration reference

Hooks let iCode automatically run local scripts or commands when specific events occur. This page documents the complete configuration schema, defaults, event payloads, result-file protocol, and CLI commands. If you are new to hooks, start with [Configure and write hooks](../guides/extensions/hooks.md).

> **Security notice**
>
> Hooks run as your user without a tool approval prompt. When the process sandbox is active, its file restrictions also apply to hook commands. Inspect any working-directory hook configuration and its scripts before enabling it.
>
> Hooks may receive conversation content, tool arguments, and tool results. Check for sensitive data before sending payloads to external services.

## Configuration file locations

iCode can load up to one hook configuration file each from the global config directory and the current working directory:

| Scope | macOS / Linux | Windows |
| --- | --- | --- |
| Global | `~/.chrys/hooks/hooks.yaml` | `%APPDATA%\chrys\hooks\hooks.yaml` |
| Working directory | `<working-directory>/.chrys/hooks/hooks.yaml` | `<working-directory>\.chrys\hooks\hooks.yaml` |

Both locations accept `hooks.yaml`, `hooks.yml`, or `hooks.json`; when multiple exist in the same directory, only the first in that order is loaded. Use UTF-8 encoding. Working-directory configuration checks only `<working-directory>/.chrys/hooks/` (no parent or child directory lookup).

## Loading configuration files

Working-directory hooks are disabled by default. To enable them, press **F10** in the TUI and enable **Load working directory hooks** under **Settings → Safety → Working directory trust** (`workdir.hooks_enabled`). Global hooks always load.

Configuration edits do not hot-apply; run `/reload` while idle, switch sessions, or restart iCode. Edits to hook scripts take effect on the next trigger without reloading. Inspect loaded hooks via `/runtime` (**Hooks** tab), [`icode hook list`](#icode-hook-list), or [`icode hook validate`](#icode-hook-validate).

## Configuration file structure

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `version` | Integer | `1` | Schema version (currently only `1`). |
| `settings` | Object | Field defaults | Concurrency, shutdown grace, and durable retry settings shared by hooks in this file. |
| `hooks` | List | `[]` | Hook definitions. |

### Global settings

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `shutdown_grace_seconds` | Finite number (>= `0`) | `5.0` | Maximum seconds to wait for async hooks on `session_end` before cancelling them. |
| `max_parallel_hooks` | Integer (>= `1`) | `4` | Maximum concurrently running hooks (`detach: true` hooks are exempt). |
| `outbox_retry_age_seconds` | Finite number (>= `0`) | `60.0` | For `delivery: durable` only. Minimum seconds before retrying an unfinished task on startup (measured from last start or creation). |
| `outbox_max_retries` | Integer (>= `0`) | `3` | For `delivery: durable` only. Maximum total launch attempts per task (including the first); `1` disables retries, `0` fails even unstarted tasks. |

When both working-directory and global configs exist, `settings` merges field by field: working directory > global > defaults.

### Defining hooks

Each item in `hooks` supports:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | String | Required | Stable identifier (1–512 chars after trimming; no newlines/tabs; quote if containing spaces or symbols). Unique within a file; duplicate IDs across working-directory and global files both run. |
| `event` | String | Required | Triggering event; see [Events](#events). |
| `run` | Object | Required | Script, command, or shell snippet to run; see [Run configuration](#run-configuration). |
| `execution` | Object | See [Execution behavior](#execution-behavior) | Wait mode, timeout, and error policy. |
| `match` | Object | No filters | Filters which agents or tool calls trigger the hook; see [Match conditions](#match-conditions). |
| `enabled` | Boolean | `true` | Set to `false` to disable without deleting. |
| `description` | String | `""` | Human-readable note; does not affect behavior. |

## Events

All events include the [base fields](#base-fields), plus the event-specific fields below.

### Session events

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `session_start` | After the agent is ready (on launch, new session, or rollback to start; not on agent/model switch). | None |
| `session_restored` | After a saved session is restored (both `session_start` and `session_restored` may fire if restored immediately on startup). | `restored_session_id`: ID of the restored session |
| `session_end` | When the session ends (exit, switch/new/clear session, or rollback to start). | None |

### Turn events

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `before_turn` | Before a turn starts (a turn spans from user submission until the agent stops generating and calling tools). | `turn`: 1-based turn number<br>`user_text`: prompt text for this turn<br>`is_retry`: whether retrying the same turn |
| `after_turn` | After a turn ends (normal completion, interruption, or failure). | `turn`: 1-based turn number<br>`status`: `ok`, `interrupted`, or `failed`<br>`failed`: `true` for failure or interruption<br>`usage`: token usage (see below) |

### User action events

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `user_prompt_submit` | When submitting a new main-turn prompt, an injected message during a run, or a `/btw` side question. | `text`: submitted text (without `/btw` prefix for side questions)<br>`injected`: `true` for an injected message into a running main turn; `false` for a new main turn or side question<br>`side_question`: `true` for side questions; omitted for main conversation (treat missing as `false`)<br>`side_question_follow_up`: `true` for follow-ups in a side-question thread; omitted for new threads (treat missing as `false`)<br>`usage`: token usage (see below)<br>`system_prompt`: includes the system instructions and currently loaded static configured memory content (excluding Auto memory `MEMORY.md` index content), without appending outdated memories. The model receives memories through in-session system reminders. It is empty when no agent is loaded. `/btw` uses a separate prompt and includes applicable context-trimming notes on follow-up questions |
| `user_interrupt` | After the user interrupts the current turn. | None |

To detect a new main turn, check both `not payload.get("injected", False)` and `not payload.get("side_question", False)`. Side questions do not fire `before_turn` / `after_turn`, and opening saved side questions with bare `/btw` does not fire `user_prompt_submit`.

`usage` in `after_turn` and `user_prompt_submit` reports iCode's token accounting. `input_tokens` and `total_tokens` use the provider's reported figures, falling back to a local estimate when the provider omits context-window usage; `output_tokens` and all session totals (`total_session_*`) always reflect the provider's reported figures. Hooks checking context budgets should use these counts rather than re-tokenizing text locally.

| Field | Meaning |
| --- | --- |
| `input_tokens`, `output_tokens`, `total_tokens` | Counts for the most recently completed model call (`0` before any call completes). |
| `cache_hit_tokens` | Cache-hit tokens for the most recent call (`null` if that call reported none). |
| `total_session_tokens`, `total_session_input_tokens`, `total_session_output_tokens` | Cumulative totals for the session so far. |
| `total_session_cache_hit_tokens` | Cumulative session cache-hit tokens (`null` until first reported, then retained across calls). |

### Tool events

See [Tool event fields](#tool-event-fields) for `tool` and `result` schemas.

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `before_tool_call` | Before approval and execution (re-runs with updated arguments if edited during approval). | `tool`: tool name, kind, call ID, arguments<br>`origin`: caller invocation (see below) |
| `after_tool_call` | After a tool returns, fails, is rejected by approval, or is blocked by `before_tool_call`. | `tool`, `origin`, `result` |
| `tool_error` | After a tool raises a runtime exception (`after_tool_call` fires first, then `tool_error`). | `tool`, `origin`, `result` (`result.error` is `true`) |

`origin` identifies the calling invocation: `kind` (`turn`, `sub_agent`, or `workflow_node`), `session_id`, `invocation_id`, `attempt`, and recursive `parent` (`null` at root or when unbound). Key per-sub-agent state on `origin.invocation_id` rather than `session_id` to avoid collisions across concurrent sub-agents.

### Approval events

Approval events cover tool approvals handled by iCode (excluding approvals forwarded by external ACP agents). See [Approval event fields](#approval-event-fields).

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `approval_requested` | When tool approval begins waiting for a human decision. | `request_id`, `caller_name`, `tool` |
| `approval_resolved` | After a human approves or rejects, before iCode continues (not fired if interrupted). | Same as above, plus `approved` |

In `auto` mode, these fire only if human input is still required. Hooks on approval events are read-only and cannot alter the approval decision.

### Sub-agent events

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `sub_agent_start` | When a sub-agent invocation starts. | `sub_agent`: `name`, `tool_name`, `invocation_id`, `parent_call_id`, `parent_provider_call_id` |
| `sub_agent_end` | When a sub-agent invocation ends. | `sub_agent` (same), `status` (`ok`/`failed`/`cancelled`), `result_summary` (up to 500 chars) |

### Context compaction events

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `pre_compact` | Immediately before context compaction. | `trigger` (below), `usage_pct` (ratio where `1` = 100%), `tokens_before`, `sub_agent` (only for sub-agent compaction: `name`, `tool_name`) |

| `trigger` | Meaning |
| --- | --- |
| `phase1` | Reduce older tool results |
| `phase2` | Remove older tool calls and results |
| `phase3` | Summarize earlier completed turns |
| `phase4` | Generate Last Words and reduce current turn |

### Workflow events

| Event | When it runs | Additional fields |
| --- | --- | --- |
| `workflow_run_start` | After startup checks pass, before nodes run. | `run_id`, `input_text` |
| `workflow_run_end` | After a workflow run finishes (including failure/cancellation). | `run_id`, `outcome`, `reason` |

Fire only in workflow sessions for observation (`action: block` is ignored). See [Lifecycle hooks](./workflows.md#lifecycle-hooks).

### Effects of blocking hooks

Only these events act on decisions written to the result file by blocking hooks:

| Event | Supported effects |
| --- | --- |
| `user_prompt_submit` | Reject prompt, [ask you to confirm](#asking-you-to-confirm), or inject a system reminder. Rejected main prompts stay in the input box (without stopping a running turn); rejected side questions show the reason in their card, and reminders apply only to that side question. |
| `before_tool_call` | Reject call, [ask you to confirm](#asking-you-to-confirm), or modify arguments (cannot approve or bypass approval). |
| `after_tool_call` | Append context or replace result text (cannot undo the call). |
| `tool_error` | Append context or replace error text (cannot undo the call). |

### When iCode waits for async hooks

Async hooks (`mode: async`) launch concurrently without blocking the current step; if still running, iCode waits:

- At turn end: for async hooks started during that turn (except `user_interrupt` and side questions).
- At session end: for async hooks from session events or side questions (bounded by `shutdown_grace_seconds` and each hook's `timeout_seconds`).

## Match conditions

`match` narrows which occurrences fire a hook. Omit or set `{}` for no filter; multiple conditions are ANDed.

| Field | Type | Applicable events | Match rule |
| --- | --- | --- | --- |
| `profile` | String | All | Event's agent name equals value |
| `profiles` | List of strings | All | Event's agent name is in list (empty = no filter) |
| `tool_kind` | String | Tool, approval | Tool kind equals value |
| `tool_name` | String | Tool, approval | Tool name equals value |
| `args` | Object | Tool, approval | Tool arguments match conditions; see [Matching tool arguments](#matching-tool-arguments) |

For sub-agent events and tool/approval/compaction events inside a sub-agent, the agent name is the sub-agent's profile name. See [Tool kinds and names](./tool-kinds-and-names.md).

### Matching tool arguments

`args` maps tool argument names to operator objects (all parameters and operators must match):

```yaml
match:
  args:
    path:
      contains: "src/"
      regex: '\.py$'
```

| Operator | Requirement | Example |
| --- | --- | --- |
| `equals` | Exact string equality | `equals: "README.md"` |
| `contains` | Substring match | `contains: "src/"` |
| `regex` | Python regular expression match | `regex: '\.py$'` |

Rules:

- Missing or `null` arguments never match; `path: {}` checks only that `path` is present and non-`null`.
- Condition values must be strings (quote numbers and booleans in YAML, or the whole file is disabled).
- Non-string arguments are stringified with Python's `str()` (e.g., JSON `true` becomes `"True"`).
- Prefer single-quoted YAML strings for regexes; an invalid regex skips that hook with a warning while other hooks still load.

## Run configuration

Select how the hook launches with `run.type`. All three types support [environment variables and working directory](#setting-environment-variables-and-the-working-directory):

| `type` | Use case | Required field |
| --- | --- | --- |
| `script` | Run a script file using the runtime inferred from its extension | `path` |
| `command` | Execute a binary directly without a shell | `argv` |
| `shell` | Execute a shell command string | `shell` |

### Running scripts

```yaml
run:
  type: script
  path: scripts/check.py
  args: ["--strict"]
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | `script` | Required | Literal `script`. |
| `path` | String | Required | Script path (relative paths resolve from the hook config file's directory). |
| `args` | List of strings | `[]` | Arguments appended after the script path. |

Extension mapping:

| Extension | Runtime |
| --- | --- |
| `.py` | First found on `PATH`: `uv` (`uv run`), `python3`, `python`; falls back to iCode's bundled runtime |
| `.ps1` | `pwsh` or `powershell` |
| `.sh`, `.bash`, `.zsh` | `bash` or `sh` (Windows requires native Windows `bash` such as Git Bash; WSL `bash` is not used) |
| `.js`, `.mjs` | `node` |
| `.ts` | `npx tsx` |
| `.rb` | `ruby` |
| `.pl` | `perl` |
| Other | Run as Python |

On Windows, `.py` hooks automatically skip Microsoft Store Python stubs. Ensure runtimes for other extensions are on `PATH`.

### Running commands

```yaml
run:
  type: command
  argv: ["git", "status", "--short"]
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | `command` | Required | Literal `command`. |
| `argv` | List of strings | Required | Non-empty list: executable followed by fixed arguments (no shell parsing). |
| `args` | List of strings | `[]` | Extra arguments appended to `argv`. |

Prefer `command` over `shell` when shell syntax is unnecessary. On Windows, specify the full path to Python in `command` or `shell` hooks (or disable Microsoft Store App Execution Aliases) to avoid hitting Windows Store stubs.

### Running shell snippets

```yaml
run:
  type: shell
  shell: "echo hook triggered >> hook-events.log"
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | `shell` | Required | Literal `shell`. |
| `shell` | String | Required | Complete command string for the shell (`args` is not used). |

Uses `$SHELL` (or `/bin/sh`) on macOS/Linux, and CMD on Windows. Never interpolate untrusted input into `shell` strings.

### Setting environment variables and the working directory

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `env` | String map | `{}` | Environment variables added to the hook process (overrides iCode-supplied values on collision). |
| `cwd` | String | `""` | Hook working directory (defaults to session working directory; relative paths resolve against the iCode process's working directory rather than the session or hook config directory—use an absolute path or template; directory must exist). |

```yaml
run:
  type: script
  path: scripts/check.py
  env:
    CHECK_LEVEL: strict
    SESSION_NAME: "${session_id}"
  cwd: "${workspace_cwd}"
```

Literal templates supported in `env` values and `cwd` (other syntax such as `~` or `$VAR` is not expanded):

| Template | Value |
| --- | --- |
| `${workspace_cwd}` | Current session working directory |
| `${chrys_home}` | iCode config directory (`~/.chrys` or `%APPDATA%\chrys`) |
| `${session_id}` | Current session ID |
| `${profile}` | Event's agent name |

## Execution behavior

All `execution` fields are optional. Defaults: `fire_and_forget`, 30s timeout, warn on error.

### Choosing a run mode

| `mode` | Waiting behavior | Use case | Can alter operation? |
| --- | --- | --- | --- |
| `blocking` | Waits in order before continuing | Policy checks, blocking, or modifying calls | Yes, on supported events; see [Result file](#result-file) |
| `async` | Runs concurrently; awaited before turn/session ends | Notifications/logging that must finish before exit | No |
| `fire_and_forget` (default) | Continues immediately; never awaited | Best-effort notifications/logging | No |

### Setting time limits and failure handling

| Field | Type / values | Default | Description |
| --- | --- | --- | --- |
| `timeout_seconds` | Finite number (> `0`) | `30.0` | Maximum runtime in seconds (ignored with `detach: true`). |
| `on_error` | `block`, `warn`, `ignore` | `warn` | Applies to start failures, timeouts and nonzero exits. It also applies to invalid result files for blocking hooks on the four events below. |

| `on_error` | Behavior |
| --- | --- |
| `block` | A blocking hook failure rejects the operation on `user_prompt_submit` or `before_tool_call`. On `after_tool_call` or `tool_error`, it withholds the entire result. The action may already have run. Other events and non-blocking hooks use `warn`. |
| `warn` | Logs a warning and continues. |
| `ignore` | Logs at debug level and continues (timeouts/cancellations still warn). |

When a blocking hook fails, its result file is ignored and only `on_error` applies:

```yaml
execution:
  mode: blocking
  timeout_seconds: 5
  on_error: block
```

### Continuing after exit

`detach` (boolean, default `false`) requires `mode: fire_and_forget`. Detached hooks keep running after iCode exits, are exempt from `max_parallel_hooks` and `timeout_seconds`, and write stdout/stderr to `~/.chrys/hooks/logs` (Windows: `%APPDATA%\chrys\hooks\logs`).

### Retrying unfinished tasks

| `delivery` | Behavior |
| --- | --- |
| `best_effort` (default) | No retries. |
| `durable` | Persists pending tasks and retries unfinished ones on later startup per [Global settings](#global-settings) (valid only for `async` and `fire_and_forget`; already-failed or timed-out tasks are not retried). Scripts must be idempotent. |

With the process sandbox active, iCode manages the hook's input files and delivery records. The hook command runs in the calling workspace, including when you edit arguments during approval or a sub-agent triggers the hook.

A detached worker in the process sandbox records the command's exit status. If iCode has already exited, it processes this receipt during the next outbox recovery before retrying unfinished tasks. A pending job with a saved working directory waits until you reopen that directory as the primary workspace. Opening another workspace does not use up retries.

You can combine `detach` and `delivery: durable` as follows

```yaml
execution:
  mode: fire_and_forget
  detach: true
  delivery: durable
```

## Script input and output

Hooks receive UTF-8 JSON input and result file paths via environment variables (both temporary files are deleted when the hook exits):

| Environment variable | Description |
| --- | --- |
| `CHRYS_HOOK_ID` | Hook `id` |
| `CHRYS_HOOK_EVENT` | Event name |
| `CHRYS_HOOK_PAYLOAD_FILE` | Path to event payload JSON |
| `CHRYS_HOOK_RESULT` | Path to result JSON (initially empty) |
| `PYTHONUTF8` | Always `1` |
| `PYTHONIOENCODING` | Always `utf-8` |

Stdout and stderr are not parsed as decisions; iCode retains up to 256 KiB of each (head and tail), except detached hook log files.

### Base fields

Every event payload contains:

| Field | Meaning |
| --- | --- |
| `schema` | Payload schema version (currently `1`) |
| `event` | Event name |
| `timestamp` | UTC timestamp |
| `session_id` | Current session ID |
| `profile` | Agent profile name (sub-agent name for sub-agent events) |
| `cwd` | Current session working directory (unaffected by `run.cwd`) |
| `confirmation_available` | `user_prompt_submit` / `before_tool_call` only: `true` if this blocking hook can [ask you to confirm](#asking-you-to-confirm) (`false` in `icode run` and CLI workflows) |
| `extra_context_available` | `before_tool_call` only: `true` if `extra_context` from this blocking hook will be delivered to the model |
| `result_override_available` | `after_tool_call` / `tool_error` only: `true` if `result_override` from this blocking hook can replace tool result text |
| `withhold_result_available` | `true` when a blocking `after_tool_call` or `tool_error` hook can withhold the entire result. Older versions omit this field. |
| `operation` | `user_prompt_submit` / `before_tool_call` only: operation identity with `id` (stable for the operation), `revision` (argument revision), and `check` (1-based check count for this operation: `1` on the first check, `2`+ on re-checks after approval edits or `ask`). Deduplicate per-call counters on `operation.id` |

Example (`before_tool_call` base fields):

```json
{
  "schema": 1,
  "event": "before_tool_call",
  "timestamp": "2026-05-14T15:00:00Z",
  "session_id": "abc-123",
  "profile": "Code",
  "cwd": "/path/to/working-directory"
}
```

### Tool event fields

```json
{
  "tool": {
    "name": "edit_file",
    "kind": "filesystem.write",
    "call_id": "abcdef123456",
    "args": {
      "path": "src/example.py",
      "old_string": "old",
      "new_string": "new"
    }
  },
  "result": {
    "text": "OK",
    "duration_ms": 42,
    "error": false,
    "failed": false,
    "approval_rejected": false
  }
}
```

`before_tool_call` omits `result`. Status fields in `result` for `after_tool_call` and `tool_error`:

| Field | Meaning |
| --- | --- |
| `error` | `true` if the tool raised an exception; `false` on normal failure results or rejection. |
| `failed` | `true` on exception, failure result (e.g. nonzero exit code), or rejection. |
| `approval_rejected` | `true` when a call is rejected before execution, including when the approval request ends without a decision. |
| `rejection_source` | Present only for rejected calls. Values are `user`, `hook`, `sandbox`, `approval_invalidated` (the arguments changed after approval), or `approval_unanswered` (timeout, cancellation or request failure). |
| `hook_denied` | Present only when rejected: `true` only for hook rejection, `false` for all other rejection sources. |
| `hook_confirmation` | Present only when a hook [asked you to confirm](#asking-you-to-confirm) and the call did not proceed: `declined`, `timed_out`, or `unavailable` (`rejection_source` is `hook`). |
| `outcome` | Final state: `rejected`, `errored`, `failed`, or `ok`. Deduplicate per-call counts on `tool.call_id` or listen only to `after_tool_call`. |

`tool_error` fires only on exceptions; listen to `after_tool_call` and check `result.failed` to catch all failures.

### Approval event fields

```json
{
  "request_id": "approval-123",
  "caller_name": "Code",
  "tool": {
    "name": "edit_file",
    "kind": "filesystem.write",
    "call_id": "call-456",
    "args": {
      "path": "src/example.py",
      "old_string": "old",
      "new_string": "new"
    }
  },
  "approved": true
}
```

| Field | Meaning |
| --- | --- |
| `request_id` | Approval request ID (shared by `approval_requested` and `approval_resolved`). |
| `caller_name` | Calling agent's display name (or profile name; base field `profile` is always the profile name). |
| `tool` | Tool metadata when waiting began (subsequent approval edits do not update `args` here). |
| `approved` | `approval_resolved` only: `true` if approved, `false` if rejected. |

## Result file

Blocking hooks that exit with code `0` can write a UTF-8 JSON object (max 1 MiB) to `CHRYS_HOOK_RESULT`. Result files from non-blocking hooks have no effect.

| Field | Type | Applicable events | Description |
| --- | --- | --- | --- |
| `action` | `allow`, `block`, `modify`, `ask`, `warn` | `user_prompt_submit`, `before_tool_call` | Defaults to `allow`. `modify` is `before_tool_call`-only; `warn` allows and preserves text. |
| `reason` | String | `user_prompt_submit`, `before_tool_call` (`block` or `ask`) | Reason shown to the user (and to the model when a tool call is blocked). |
| `args_override` | Object | `before_tool_call` (`modify`) | Top-level fields merged into `tool.args` (matching keys replaced wholesale). |
| `system_reminder` | String | `user_prompt_submit` | System reminder added to each model call in the turn. |
| `extra_context` | String | `before_tool_call`, `after_tool_call`, `tool_error` | Appended to tool result text (`before_tool_call` text precedes `after_tool_call` text; omitted if rejected; on re-check only the last check's text is kept). |
| `result_override` | String | `after_tool_call`, `tool_error` | Replaces the text seen by the model. An empty string clears only the text. Images and `extra_context` remain. Later hooks may replace the text again. |
| `withhold_result` | Boolean | `after_tool_call`, `tool_error` | Set to `true` to discard text, attachments and all added context. This takes precedence over `result_override`. Later hooks cannot restore the result. |

Parsing rules:

- Empty file equals `{"action": "allow"}`.
- Invalid JSON, a non-object root or a file over 1 MiB triggers `on_error` for blocking hooks on `user_prompt_submit`, `before_tool_call`, `after_tool_call` and `tool_error`. iCode ignores the file.
- On `user_prompt_submit` and `before_tool_call`, an unrecognized `action` counts as a failed hook. iCode ignores the unknown action and keeps other valid fields unless the operation is blocked. Unknown fields are ignored.

### Asking you to confirm

A blocking `user_prompt_submit` or `before_tool_call` hook can defer the decision to you with `action: ask`:

```json
{"action": "ask", "reason": "This changes the production configuration. Continue?"}
```

iCode pauses and prompts you with the hook ID, reason, and target action (shown as a permission request in ACP clients):

- **Continue**: remaining hooks run and the operation proceeds (normal tool approval still applies if required).
- **Cancel**: aborts the operation (blocked tool calls report the reason to the model; blocked prompts stay in the input box, show `Input rejected:` in ACP, or exit with error in `icode run`).
- **No answer**: waits indefinitely by default unless **Human approval timeout (seconds)** is set. Immediately rejected when no user is present (e.g. `icode run`); hooks can inspect `confirmation_available`.

Waiting for confirmation does not count toward `timeout_seconds`. Approval applies only to this check; if later hooks or approval edits change arguments, you may be prompted again (place `modify` hooks before `ask` hooks).

## Execution order and configuration merging for multiple hooks

### Execution order

Each event runs in two phases:

1. **Blocking hooks**: working-directory hooks in file order, then global hooks in file order.
2. **Non-blocking hooks** (`async` / `fire_and_forget`): if not blocked, launched concurrently in working-directory then global order (completion order is not guaranteed).

Combining multiple blocking hooks:

| Field | Combination rule |
| --- | --- |
| `args_override` | Applies immediately so later hooks see updated arguments; later keys overwrite earlier ones. |
| `system_reminder`, `extra_context` | Accumulated in execution order. |
| `result_override` | Last hook setting it wins. |
| `action: block` or `on_error: block` | On `user_prompt_submit` and `before_tool_call`, stops all remaining hooks for the event, including unstarted non-blocking hooks. |
| `action: ask` | Prompts before the next hook runs; multiple `ask` hooks prompt sequentially, and any cancel aborts as a block. |

### Duplicate IDs do not override hooks

Duplicate `id` values within one file fail that file. Matching `id` values across working-directory and global files both run (with a warning); working-directory hooks never override or disable global hooks. To disable a global hook, edit the global file directly.

### Settings merging and load failures

`settings` merges field by field (working directory > global > defaults). An invalid config file disables only that file's hooks with a warning; the other valid file still applies. Missing files produce no warning. Run [`icode hook validate`](#icode-hook-validate) for full diagnostics.

## Command line

### `icode hook list`

Lists hooks that a session in the current directory would load without running them (`icode hook` is an alias):

```shell
icode hook list [--json]
```

Lists the working-directory file first, then the global file, each with a status:

| State | Meaning |
| --- | --- |
| `loaded` | A session here runs these hooks |
| `not loaded` | Working-directory hooks are disabled (shows the first error if also invalid) |
| `invalid, not loaded` | File has errors and none of its hooks load (run `icode hook validate` for all errors) |

Each hook entry displays its ID, event, mode, match conditions, and run target (arguments, environment values, and shell snippets are omitted to avoid exposing secrets; paths or binaries that cannot be resolved locally appear as `…`; hooks with invalid regexes appear under `skipped`). Exits with code `0` even when files are invalid.

```text
Working directory hooks: ./.chrys/hooks/hooks.yaml (loaded)
  record-turn (after_turn, fire_and_forget)
    run: script scripts/record_turn.py
  protect-env (before_tool_call, blocking)
    match: tool_kind=filesystem.write, args.path matches '(^|[\\/])\.env$'
    run: script scripts/protect_env.py
```

With `--json`, stdout outputs one JSON object:

| Field | Type and meaning |
| --- | --- |
| `version` | Integer: format version, currently `1` |
| `files` | Array of objects: each has `scope` (`workdir`/`global`), `path`, `state` (`loaded`/`not_loaded`/`invalid`), `error` (first load-blocking diagnostic object or `null`), `hooks` (each with `id`, `event`, `enabled`, `description`, `execution`, `match`, `run` where `run` has `type`, `path`, `program`—`null` when inapplicable or redacted as `…`), and `skipped` (each with `id`, `reason`) |
| `searched` | Array of strings: directories searched |

### `icode hook validate`

Validates hook configuration files using session loading rules and reports all errors and warnings with file and line numbers (without running hooks):

```shell
icode hook validate [<path>] [--json]
```

Without `<path>`, validates both the current working-directory config (even if disabled) and the global config. With `<path>`, validates that file or directory. Outputs `PASS` (exit `0`) when no errors exist or `FAIL` (exit `1`) otherwise; warnings do not cause failure.

```text
./my-hooks.yaml:2: warning: hook 'record-turn': match.tool_kind never matches on after_turn, which has no tool [match_never_fires]
./my-hooks.yaml:9: error: hook 'protect-env': execution.mode must be 'blocking' / 'async' / 'fire_and_forget', got 'block' [schema]
FAIL 1 file · 2 hooks: 1 error, 1 warning
```

Error codes (`syntax`, `decode`, `unreadable`, or `schema` prevents a session from loading any hook in that file):

| Code | Meaning |
| --- | --- |
| `syntax` | Invalid YAML or JSON |
| `decode` | Unreadable text encoding |
| `unreadable` | File cannot be read (e.g. permissions) |
| `schema` | Missing, unknown, or invalid field, or duplicate `id` in the same file |
| `regex_invalid` | Invalid regex in `match.args` (session skips that hook; disabled hooks are checked too) |
| `script_missing` | Script file for an enabled hook does not exist |
| `no_config` | No hook config file found |
| `not_found` | `<path>` does not exist |

Warning codes:

| Code | Meaning |
| --- | --- |
| `match_never_fires` | Tool match filter set on an event without tool calls |
| `unknown_tool_kind` | Unknown `match.tool_kind`; see [Tool kinds and names](tool-kinds-and-names.md) |
| `unknown_profile` | `match.profile` / `match.profiles` names an agent that does not exist locally |
| `on_error_block_ignored` | The hook cannot reject an operation or withhold a result on failure. iCode treats `block` as `warn`. |
| `durable_blocking` | `delivery: durable` set on a blocking hook (ignored) |
| `broad_before_tool_call` | `before_tool_call` hook has no match conditions and runs on every tool call |
| `retired_shell_arg` | `match.args` uses a renamed shell argument (`working_dir` → `workdir`, or `max_tokens` → `max_output_tokens` under `tool_kind: shell`) |
| `duplicate_id_across_files` | Working-directory and global files share an `id` (both run) |
| `shadowed_file` | Multiple config files in the same folder; only the first is read |
| `program_not_found` | Required program for an enabled hook not found on `PATH` (or only a Windows Microsoft Store Python stub) |
| `unknown_template_var` | Unsupported `${...}` variable in `run.cwd`/`run.env`, or any `${...}` in `run.argv`/`run.args` (passed verbatim) |

Missing scripts and programs are checked only for enabled hooks; program checks are skipped when `run.env` sets `PATH`.

With `--json`, stdout outputs one JSON object (all fields always present; unknown values are `null`):

| Field | Type and meaning |
| --- | --- |
| `version` | Integer: format version, currently `1` |
| `status` | String: `pass` or `fail` |
| `files` | Array of objects: each has `scope` (`workdir`/`global`/`path`), `path`, `loaded` (`null` for `path`), and `hook_count` |
| `searched` | Array of strings: directories or path searched |
| `diagnostics` | Array of objects: each has `severity` (`error`/`warning`), `code`, `message`, `file`, `line` and `column` (1-based), `hook_id`, and `entry` (0-based index in `hooks`) |
