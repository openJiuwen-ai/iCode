# Configure and write hooks

Hooks automatically run local scripts or commands when specified events occur—such as logging results after a turn, validating arguments before a tool runs, or adding instructions for the model when you submit a message.

This guide walks through creating and enabling hooks with practical examples. For the full schema, event list, defaults, and payload formats, see the [Hooks configuration reference](../../reference/hooks.md). To inspect or rewrite tool calls with in-process Python functions instead, see [Python extension tool hooks](./python-extensions.md#check-or-change-tool-calls) (which run before hooks configured here).

> **Security notice**: Hooks run directly with your user permissions without approval or sandbox isolation, and can receive conversation content, tool arguments, and tool output. Review repository hook configs and scripts before enabling them, and avoid leaking sensitive data to external services.

## Create your first hook

This example adds a working-directory hook that appends each turn's number and status to `hook-events.log`.

### 1. Create the configuration

Create `.chrys/hooks/hooks.yaml`:

```yaml
hooks:
  - id: record-turn
    event: after_turn
    run:
      type: script
      path: scripts/record_turn.py
```

`id` must be unique within the file. Relative script paths resolve from the directory containing `hooks.yaml`, so `scripts/record_turn.py` points to `.chrys/hooks/scripts/record_turn.py`.

### 2. Create the script

Create `.chrys/hooks/scripts/record_turn.py`:

```python
import json
import os
from pathlib import Path

with open(os.environ["CHRYS_HOOK_PAYLOAD_FILE"], encoding="utf-8") as payload_file:
    payload = json.load(payload_file)

with Path("hook-events.log").open("a", encoding="utf-8") as log_file:
    log_file.write(f"turn={payload['turn']} status={payload['status']}\n")
```

iCode passes the event's JSON payload path via `CHRYS_HOOK_PAYLOAD_FILE` (`after_turn` includes `turn` and `status`). By default, the script runs in the current session's working directory.

### 3. Load and verify

Validate the configuration from the working directory (no hooks are executed):

```shell
icode hook validate
```

When valid, it prints:

```text
PASS 1 file · 1 hook
```

Working directory hooks are off by default. In the TUI, press **F10** to open **Settings**, then enable **Load working directory hooks** under **Safety → Working directory trust** (if already enabled, run `/reload` while idle).

Verify that it works:

- Run `icode hook list` and confirm `Working directory hooks` shows `(loaded)` with `record-turn` listed.
- Enter `/runtime` in the TUI and check the **Hooks** tab. Send a message and wait for the turn to finish; `hook-events.log` should appear in the working directory with a line like `turn=1 status=ok`.

## Example: block an operation based on tool arguments

Use `before_tool_call` with `blocking` execution to inspect or reject calls before they run. This example blocks file-writing tools from modifying `.env` files.

Add this entry to `hooks` in `.chrys/hooks/hooks.yaml`:

```yaml
  - id: protect-env
    event: before_tool_call
    match:
      tool_kind: filesystem.write
      args:
        path:
          regex: "(^|[\\\\/])\\.env$"
    run:
      type: script
      path: scripts/protect_env.py
    execution:
      mode: blocking
      timeout_seconds: 5
      on_error: block
```

Create `.chrys/hooks/scripts/protect_env.py`:

```python
import json
import os

with open(os.environ["CHRYS_HOOK_RESULT"], "w", encoding="utf-8") as result_file:
    json.dump(
        {"action": "block", "reason": "Modifying .env with file-writing tools is not allowed"},
        result_file,
        ensure_ascii=False,
    )
```

The script returns its decision through the file path in `CHRYS_HOOK_RESULT` (stdout and stderr are not parsed as decisions). Setting `on_error: block` ensures the call is also rejected if the script fails to start, times out, or exits non-zero. This rule blocks only matching `filesystem.write` calls, not shell commands.

After running `/reload`, ask the agent to edit a test `.env` file with a file-writing tool to confirm the call is blocked with your reason.

## Example: ask before an operation

A hook can also defer the decision to you. This example prompts before any shell command containing `prod`.

Add this entry to `hooks` in `.chrys/hooks/hooks.yaml`:

```yaml
  - id: confirm-prod
    event: before_tool_call
    match:
      tool_kind: shell
      args:
        command:
          contains: prod
    run:
      type: script
      path: scripts/confirm_prod.py
    execution:
      mode: blocking
      timeout_seconds: 5
```

Create `.chrys/hooks/scripts/confirm_prod.py`:

```python
import json
import os

with open(os.environ["CHRYS_HOOK_RESULT"], "w", encoding="utf-8") as result_file:
    json.dump(
        {"action": "ask", "reason": "This command mentions prod. Run it?"},
        result_file,
        ensure_ascii=False,
    )
```

When a matching command runs, iCode displays the reason and command: choose **Continue** to allow it or **Cancel** to reject it. Time spent waiting for your confirmation does not count toward `timeout_seconds`. See [Asking you to confirm](../../reference/hooks.md#asking-you-to-confirm) for full rules.

## Example: add a system reminder for the model

A `user_prompt_submit` hook can attach reminders for the model when you submit a message. This example applies only to the `Code` agent and reminds it to run tests after editing Python files.

Add this entry to `hooks` in `.chrys/hooks/hooks.yaml`:

```yaml
  - id: remind-python-tests
    event: user_prompt_submit
    match:
      profile: Code
    run:
      type: script
      path: scripts/remind_python_tests.py
    execution:
      mode: blocking
      timeout_seconds: 5
```

Create `.chrys/hooks/scripts/remind_python_tests.py`:

```python
import json
import os

with open(os.environ["CHRYS_HOOK_RESULT"], "w", encoding="utf-8") as result_file:
    json.dump(
        {"system_reminder": "After modifying Python files, run the tests relevant to the changes."},
        result_file,
        ensure_ascii=False,
    )
```

Run `/reload` to apply. When the blocking hook succeeds, iCode wraps the reminder in `<system-reminder>` tags and sends it to the model alongside your message (it stays hidden in the chat UI). To inject reminders conditionally, read `text` from `CHRYS_HOOK_PAYLOAD_FILE` and write `system_reminder` only when needed.

Send a message with the `Code` agent, then open the sidebar **Hooks** tab and click the run entry to inspect its **Output** and confirm the reminder was applied.

## Choose an execution mode

Pick `execution.mode` based on whether the triggering operation needs to wait for the hook:

| Need | Mode | Behavior |
| --- | --- | --- |
| Inspect, block, or modify an operation before it runs | `blocking` | Waits for the hook to finish and applies its result file |
| Run without delaying the current step, but wait at turn/session end | `async` | Continues immediately; waits for completion (up to the wait limit) at turn or session end |
| Fire notifications or best-effort logging | `fire_and_forget` | Continues immediately and does not wait on exit (default) |

For wait limits, `delivery: durable` retries, and other options, see [Execution behavior](../../reference/hooks.md#execution-behavior).

## Apply edits with /reload

After editing a hooks file, run `/reload` while idle. iCode reloads the global hooks file and, if enabled, the working directory hooks file so subsequent events use your updates:

- If rules changed, the new set replaces the old one (running `async` hooks drain as on session end, and `session_start` does not re-run).
- If a file cannot be read or contains invalid rules, iCode keeps the currently active rules intact and reports the exact problem—fix it and run `/reload` again.

## See which hooks ran

While chatting, the bottom-right indicator shows any hook iCode is waiting on. Click it—or press **Ctrl+G** and switch to the **Hooks** sidebar tab—to view hook runs from the current launch along with status icons and durations. Click any run to inspect its **Input** (payload and execution mode) and **Output** (result file, applied decision, and stdout/stderr). To see all currently loaded hook rules, run `/runtime` and open the **Hooks** tab.

## Use global hooks

To apply hooks across all working directories, place your configuration in the global path (`~/.chrys/hooks/hooks.yaml` on macOS/Linux, `%APPDATA%\chrys\hooks\hooks.yaml` on Windows). Global and working directory hooks can load together; see [Configuration file locations](../../reference/hooks.md#configuration-file-locations) and [Execution order and configuration merging for multiple hooks](../../reference/hooks.md#execution-order-and-configuration-merging-for-multiple-hooks).
