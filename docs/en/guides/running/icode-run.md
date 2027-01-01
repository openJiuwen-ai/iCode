# Run headless tasks with icode run

`icode run` executes a task directly in the terminal and outputs the agent's final response without opening the TUI. Progress prints line by line as the agent works, making it ideal for one-off jobs, scripts, and automation.

## Before you begin

Make sure you have:

- Installed iCode and configured at least one model. See [Getting started with iCode](../../start/getting-started.md) and [Configure models](../configuration/models.md).
- Chosen an agent: the built-in `QA` agent ("Q&A Agent" in the TUI) is read-only oriented but can still run shell commands; `Code` edits files and runs commands. Custom agents follow their [agent configuration](../configuration/agents.md).
- Saved unsaved edits and committed changes in a recoverable working directory (such as a Git repository) if the task may modify files.

> **Note**
>
> `icode run` always bypasses tool approval—shell commands, file writes, and skills run without confirmation. Only run trusted tasks in trusted directories.

Because `icode run` is non-interactive, include all requirements and context in the prompt upfront.

## Run a task

Run the command in your working directory and specify an agent with `-a` / `--agent` (quote task text containing spaces):

```shell
icode run "Summarize this project's directory structure and main modules" --agent QA
```

Progress prints as the agent runs, followed by a summary line and the final response:

```text
• Q&A Agent ready · Example Model · session 8de5057d58ff · ~/projects/demo
I'll start with the top-level layout.
→ shell  ls
  ✓ 0.1s
→ read   README.md
  ✓ 0.0s

✓ Done · 8.2s · 2 tool calls · session 8de5057d58ff
The project has three main parts: ...
```

On failure, errors go to `stderr` with a nonzero exit code (recognized model errors show both the cause and a `detail:` line with the raw error).

Use `Code` for tasks that modify or test code:

```shell
icode run "Fix the login form validation error and run the relevant tests" --agent Code
```

Background shell commands started during a run stop automatically when the run finishes, with a warning. See [Commands that keep running in the background](../configuration/tools.md#commands-that-keep-running-in-the-background). Run `icode run --help` for all options.

## Read the progress

Progress lines go to `stderr` and the final response goes to `stdout`, so redirecting output saves only the reply:

```shell
icode run "Write release notes for the latest changes" --agent QA > notes.md
```

Each progress line shows one step:

| Line | Meaning |
| --- | --- |
| `• Q&A Agent ready · …` | Agent started, showing model, session, and working directory |
| Plain text | Agent commentary between steps, or partial output on interruption/failure |
| `→ read   README.md` | Tool call |
| `✓ 0.1s` or `✗ exit 1 · 2.5s` | Tool outcome and duration |
| `↳ Explore → grep   TODO` | Subagent tool step |
| `↻ … Retrying in 7s (attempt 2/18)` | Automatic retry after a transient model error |
| `Todo 1/3 · → Running tests` | To-do list update |
| `Warning: …` | Non-fatal warning |
| `✓ Done · 8.2s · 2 tool calls · session …` | Completion summary |

To show only warnings, errors, and the final response, pass `-q` / `--quiet`:

```shell
icode run "Summarize this project" --agent QA --quiet
```

You can combine `-q` with `-C` or `-s`. For example, `-qC DIR` and `-qs SESSION` use the same directory and sandbox settings as `-q -C DIR` and `-q -s SESSION`.

## Specify a working directory

Pass `-C` / `--workdir` with an existing absolute or relative directory:

```shell
icode run "Review the uncommitted changes and explain the risks" --agent QA --workdir <working-directory>
```

Or pass `--workspace <name-or-id-prefix>` to run in a workspace's primary folder (with access to its reference folders). `--workspace` and `-C` cannot be combined.

## Read a task from a file

Place longer or generated prompts in any text file and pass `-t` / `--task`:

```shell
icode run --task prompts/review.md --agent Code --workdir <working-directory>
```

Relative task paths resolve against `--workdir` or the `--workspace` primary folder (or the current directory if neither is set). Provide either an inline prompt or `--task`, not both.

## Choose an agent and model

`--agent` is required. List available agent profiles with `icode agent list`:

```text
Default  Name  Display Name  ID            Model
   *     Code  Code Agent    b011c0de0001  active
         QA    Q&A Agent     b0119a000005  Example Model
```

Pass `Name`, `Display Name`, or `ID` to `--agent`. When `Model` is `active`, override the model for this run with `-m` / `--model` (`--model` is ignored for agents bound to a specific model).

List model profiles with `icode model list` (pass `ID` or `Name` to `--model`; `*` marks the default):

```text
Active  ID            Name           Provider  API   Model          Context  Flags
   *    0123456789ab  Example Model  openai    chat  example-model  200k     stream
```

## Get JSON output

Pass `--json` to suppress progress and emit JSON—results to `stdout`, errors and key warnings to `stderr` (omit `--json` or use `--quiet` to see all runtime warnings):

```shell
icode run "hello" -a QA --json
```

Success output (`stdout`):

```json
{"session_id": "8de5057d-58ff-477e-9158-2f1b8d8e9fc0", "result": "Hello! How can I help with this codebase?", "duration": 9.018}
```

`session_id` is the session ID, `result` is the final reply, and `duration` is the runtime in seconds.

A command can succeed even if the main model missed a subagent report. iCode warns you in text mode. With `--json`, check for `unsent_subagent_reports` before relying on the reply.

Error output (`stderr`, e.g. missing task file):

```shell
icode run --task missing.md -a QA --json
```

```json
{"error": "Task file does not exist: missing.md", "code": "task_file_not_found"}
```

`error` describes the failure and `code` gives a machine-readable category. When the error is tied to an identified session (such as failing after session creation or failing to open a resolved session), the JSON may also include optional `session_id` and repair hints; errors where no single session could be identified (such as `session_not_found` or an ambiguous ID) omit `session_id`.

## Continue an existing session

Use `-s` / `--session` to resume a session by its 12-character short ID or full UUID (case-insensitive, hyphens optional; combine with `--workspace` to open inside a workspace). If restoration fails, iCode exits before running the prompt.

Restored sessions default to their saved working directory. Pass `-C` / `--workdir` to override it (recommended for automation, and required if the saved directory no longer exists).

In multi-turn scripts, extract `session_id` from the first run and pass it to the next:

```shell
icode run "Review the current changes and list the tests that need to be added" --agent Code --json
icode run "Add the missing tests based on the previous turn's findings" --agent Code -s <session-id> --json
```

Sessions created or continued with `icode run` appear in the TUI's **Chat Sessions** window when **CLI** is checked. See [Resume an existing session](../daily-use/sessions.md#resume-an-existing-session).

## Exit status

| Status | Meaning |
| --- | --- |
| `0` | Completed normally |
| `1` | Configuration, task file, agent, model, session restore, or execution error (details on `stderr`) |
| `2` | Invalid CLI arguments (usage text is written as plain text to `stderr`, even with `--json`) |
| `124` | An operation timed out (`icode run` has no overall task timeout) |
| `130` | Interrupted |

## Sandbox startup policy

`--sandbox` requests the optional file-access sandbox; `--no-sandbox` turns it off for this start. `--sandbox-on-unavailable=refuse` stops startup if a requested sandbox cannot start; `--sandbox-on-unavailable=warn` permits startup with an explicit warning. This option overrides `CHRYS_FILE_SANDBOX_ON_UNAVAILABLE` and the user's `sandbox.files.on_unavailable` setting.

A working-directory setting can request the sandbox only when you enable working-directory configuration. If that is the only request, an unavailable sandbox warns instead of stopping startup. It cannot weaken a sandbox request in your own settings or your failure policy. A forked TUI window keeps its parent's sandbox choice and effective failure policy.

When restoring a session with `icode run -s`, startup reads the saved session's working directory (or its current registered workspace) before deciding sandbox policy. The lookup uses the same session storage settings as runtime restoration, including `storage.session_root_dir` in your settings file and the higher-priority `CHRYS_SESSION_ROOT_DIR` environment override. A nonempty explicit `-C` overrides the saved directory for `run`; an empty `-C ""` is treated as omitted by both startup and restoration; `--workspace` selects its own primary directory. A TUI session restore follows the saved session/workspace even when its launch directory differs.

Help, version, read-only workflow listing and workspace management (`workspace` / `workspaces`) do not start the process sandbox. Workspace management edits saved definitions; agent runs in those workspaces still follow the sandbox policy. `workflow validate` executes workflow top-level code and remains protected, as does `workflow run`. A literal `--help` after the argument separator `--` does not bypass protection.

The failure policy uses the settings loader's whitespace and case normalization, so `" warn "` means `warn`. Invalid sandbox environment values produce a diagnostic naming the variable, without echoing its value, and retain the lower-priority policy; they cannot silently turn off an enabled user request.

When resuming with -s and -C, naming the registered workspace’s current primary directory retains its reference directories, including equivalent relative or symbolic-link paths. Choosing another directory leaves that workspace. Temporary sandbox grants end when the logical answer completes or is stopped; steering the same answer does not start a new turn.
