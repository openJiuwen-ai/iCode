# Python extensions

A Python extension is a Python module that extends what agents can do. Each component is an `async def` function:

- **Tool**: Callable by the model. The model sees its name, description, and parameters; when called, iCode runs your function and returns the result to the model.
- **Context**: Automatically gathers per-turn context before each turn starts (such as the ticket for the current Git branch). See [Give the agent context each turn](#give-the-agent-context-each-turn).
- **Tool hook**: Intercepts every tool call made by the agent—before execution to block or edit arguments, or after execution to modify the result returned to the model. See [Check or change tool calls](#check-or-change-tool-calls).

Extensions run directly inside the iCode process with your user permissions: they can access anything you can, see all arguments passed to their tools, and (with tool hooks) observe every tool call and result. Install only extensions you trust, just as with any Python package.

Brief follows the current session model in the TUI and `icode run`. To use a fixed model instead, put its local profile ID in `maintenance-profile.txt` in Brief’s extension data directory and restart iCode. Remove the file and restart to follow the session again. If Brief cannot verify the selection, it pauses model requests and keeps local recording and lookup available.

If you use the optional Brief extension, `review_brief()` sends the original task and follow-ups to the review model along with the extracted requirements, Claims and current excerpts from changed files. The model uses your wording to determine which code paths the requirement covers and what each must do. The model decides whether each requirement is met. References help you trace its reasoning. Missing or invalid references do not change the verdict. A separate check is required only if the task calls for one. For each open item, read `why` for the gap and `check` for the suggested next step.

When a shell command edits files and runs a check, Brief tracks the write and the check separately. If the command may have changed the code, Brief asks the model to reassess affected requirements. The exit code alone does not determine the verdict.

Brief keeps shortcut expansions separate from your original request. If a file is unavailable, the review model receives the corresponding evidence ID. When a run reports only a count, Brief may list the relevant test files. The count alone cannot identify which cases passed. You can still look up failed checks after a Claim is replaced.

By default, Brief updates Claims and skips the separate model call to compare them with requirements. Call `review_brief()` to assess the work. Enabling `auto_update_requirement_status` also enables that comparison during maintenance. In either mode, a passing check alone cannot close a requirement. Brief asks the model to reassess it when relevant evidence changes. A status lookup shows pending reviews alongside the last verdict.

The Brief maintenance model uses actual results, scope and subsequent edits to decide whether one Claim replaces another. Brief logs and skips invalid replacement links without retrying them or delaying review. Replacing a Claim neither marks a requirement as met nor makes an old test result current.

After installing or updating the Brief shortcut, try `/brief Which requirements are still open?`. The `check` prefix is optional. The result shows open counts for the whole Brief and records related to your question. A lookup leaves the task unchanged and does not run a new review.

`review_ready` means the review is available. Check `open_items` for remaining work. A Claim maintenance warning alone does not require another review.

## Extensions, MCP servers, and skills

| Option | Best for |
| --- | --- |
| Python extension | A few local Python functions (for example, reading a version from `pyproject.toml` or querying an issue tracker with your personal token). |
| [MCP server](./mcp.md) | Tools that already exist as an MCP server, are written in another language, or need to be shared across applications. |
| [Skill](./skills.md) | Reusable instructions, reference files, or scripts rather than parameterized tool calls. |

## Quick start

1. Save this file as `~/.chrys/extensions/hello.py` (Windows: `%APPDATA%\chrys\extensions\hello.py`):

   ```python
   """Greetings for trying out extensions."""

   from typing import Annotated

   from chrys.extensions import Extension

   extension = Extension()


   @extension.tool(requires_approval=False)
   async def hello_greet(name: Annotated[str, "Who to greet"]) -> str:
       """Greet someone by name."""
       return f"Hello, {name}!"
   ```

2. Start iCode, enter `/agents tools`, check `hello` under **Local Tool Extensions**, and click **Save**.
3. Ask the agent: "Use hello_greet to greet Ada." The tool call appears in chat with its arguments and result.

Larger extensions can be structured as multi-file folders; see [Install an extension](#install-an-extension).

## Install an extension

The **Local Tool Extensions** list includes Python extensions from two sources. iCode never loads them automatically from working directories.

- **File or folder**: Copy the extension into the `extensions/` folder inside the iCode configuration directory (`~/.chrys/extensions/` on macOS/Linux, `%APPDATA%\chrys\extensions\` on Windows). Use either a single file `<extension_id>.py` or a folder `<extension_id>/` containing `__init__.py` (see [Split an extension into several files](#split-an-extension-into-several-files)):

  ```text
  extensions/
  ├── hello.py             # extension "hello"
  └── tracker/             # extension "tracker"
      ├── __init__.py
      └── client.py
  ```

  Names starting with `_` or `.` are ignored. File/folder extensions can import only their own modules and packages already present in iCode's environment.

- **Python package**: Install a published package into iCode's environment. With uv, pass `--with`:

  ```bash
  uv tool install iCode-TUI --with icode-pyproject
  ```

  uv keeps only the `--with` packages from the most recent command, so list every extension package each time. Installing as a package pulls in its third-party dependencies automatically. Offline iCode bundles do not accept extra packages—use file installation instead.

An extension's ID is its file name, folder name, or package entry-point name. IDs may contain only lowercase letters, digits, and `_`, must start with a letter, and cannot match a built-in tool category (such as `shell`, `todo`, or `sleep`). If the same ID is installed in both places, neither copy loads—remove one.

## Turn an extension on for an agent

For extensions installed with `icode plugin install`, use [F2 → Plugins](./using-plugins.md).

1. Enter `/agents tools` to open the current agent's **Tools** tab (or select another agent on the left).
2. Under **Local Tool Extensions**, check the extensions to enable (duplicate installations cannot be checked).
3. Click **Save**.

This corresponds to the top-level `extensions` list in the agent profile (see [extensions](../../reference/agent-profile.md#extensions)). Uninstalled extensions stay in the profile so you can enable them before installing. Each agent has its own list—subagents and workflow nodes only get extensions listed in their own profile.

iCode imports an extension the first time an agent using it starts; listing extensions in the **Tools** tab runs no code. Restart iCode after editing or updating an extension.

If an extension fails to load, the agent starts without it and shows a warning. Enter `/runtime` and open **Tools** to inspect loaded tools, contexts, tool hooks, and any unavailable extensions (see [Troubleshoot](#troubleshoot)).

## Approve extension tools

Extension tools require approval by default—even when the agent's approval `default` is `auto`—unless the author sets `requires_approval=False` (for read-only tools). Agent profile approval rules take precedence. Every tool in an extension has tool kind `extension.<extension_id>`, for example:

```yaml
approval:
  overrides:
    extension.tracker: auto
    extension.tracker.tracker_create_issue: require
```

Here, all `tracker` tools run automatically except `tracker_create_issue`, which still prompts. Hooks match extension tools the same way (`match.tool_kind: extension.tracker`). See [Configure approval modes](../configuration/approval.md) and [Tool kinds and names](../../reference/tool-kinds-and-names.md#extension-tool-names).

> `icode run` never prompts for approval: all tools, including extension tools, run directly. See [Run headless tasks with icode run](../running/icode-run.md).

## Write an extension

Define an `Extension` instance named `extension` and register async tool functions with `@extension.tool`. This `pyproject.py` example reads a project's version from `pyproject.toml`:

```python
"""Read details from the project's pyproject.toml."""

import tomllib
from typing import Annotated

from chrys.extensions import Extension, ToolContext, ToolError

extension = Extension()


@extension.tool(requires_approval=False)
async def pyproject_version(
    ctx: ToolContext,
    path: Annotated[str, "Path to pyproject.toml, relative to the working directory"] = "pyproject.toml",
) -> str:
    """Read the project's version from pyproject.toml."""
    try:
        data = tomllib.loads((ctx.cwd / path).read_text(encoding="utf-8"))
        return data["project"]["version"]
    except (OSError, tomllib.TOMLDecodeError, KeyError) as exc:
        raise ToolError("pyproject.toml is missing or names no project version.", code="no_version") from exc
```

The first line of the module docstring is shown as the extension description in the **Tools** tab. Use `@extension.tool` for defaults, or pass options:

- **Name**: Function name by default, or `@extension.tool(name="...")`. Up to 64 characters (letters, digits, `_`, `-`); must not collide with built-in tools, subagents, MCP tools, or other extensions on the same agent. Prefixing with the extension ID avoids clashes.
- **Description**: Function docstring by default, or `@extension.tool(description="...")`. The model uses this to decide when to call the tool.
- **Parameters**: Every parameter requires a type annotation; use `Annotated[type, "description"]` to document it for the model. Supported types: `str`, `int`, `float`, `bool`, `None`, `Any`, `Literal[...]`, `list[...]`, `dict[str, ...]`, unions (such as `str | None`), and `TypedDict`. Parameters with defaults are optional; `*args`, `**kwargs`, and positional-only parameters are not allowed.
- **Context**: Add one parameter typed `ToolContext` (any name) to receive runtime context. It is hidden from the model.
- **Result**: Return a string, `None`, or a JSON-serializable value (`dict`, `list`, primitives); convert other types (such as dates) to strings first. Results over 8,000 tokens are truncated with the full output saved in the session directory. Override with `@extension.tool(max_result_tokens=...)` (`0` disables the per-tool limit; the global [`tools.result.ceiling_tokens`](../../reference/settings.md) default of 64,000 tokens still applies).
- **Errors**: Raise `ToolError("message", code="...")` to report an actionable failure to the model (`code` is logged in the session). Any other exception returns only a generic failure so paths, URLs, or tokens are never leaked into chat.
- **Approval**: Tools prompt by default; set `@extension.tool(requires_approval=False)` only for read-only tools so they follow the agent's normal approval policy.

iCode validates all tools on import. Non-`async def` functions, missing or unsupported parameter types, or duplicate tool names prevent the extension from loading and trigger a warning.

### Keep iCode responsive

- Tools run on iCode's main event loop. Offload blocking I/O, synchronous HTTP calls, or heavy computation with `await asyncio.to_thread(...)`.
- The model can invoke multiple tools concurrently; guard shared state (such as a file) with `asyncio.Lock`.
- If the user interrupts the agent, iCode cancels in-flight calls with `asyncio.CancelledError`. Let it propagate and clean up in `finally` blocks.

### Tool context

| `ToolContext` field | Description |
| --- | --- |
| `cwd` | Current [working directory](../daily-use/workspaces.md); resolve relative paths against it |
| `workspace_dirs` | Primary working directory followed by any additional working directories |
| `agent_name` | Profile name of the agent calling the tool |
| `caller_name` | Main agent profile name, registered subagent tool name (e.g., `Explore`), or workflow node ID |
| `invocation_type` | `turn`, `sub_agent`, or `workflow_node` inside callbacks; `None` outside an invocation |
| `invocation_id` | Unique ID for the current turn, subagent call, or workflow node activation (`None` outside an invocation) |
| `session_id` | Current session ID, or `None` |
| `data_dir` | Persistent per-extension directory across sessions (`extension-data/<extension_id>` in the config dir) |
| `runtime` | Shared instance for this scope, or `None` if no runtime is declared |
| `session_data_dir` | Session-scoped directory for extension files (`None` if the session has no directory); copied when forking a session, so store paths relative to it |

For example, when a profile named `Researcher` is registered as subagent `Explore`, callbacks receive `agent_name="Researcher"` and `caller_name="Explore"`. Parallel calls to `Explore` share `caller_name` and `invocation_type` but have distinct `invocation_id` values so you can isolate per-call state.

iCode creates `data_dir` and `session_data_dir` on first access (readable only by you). Do not retain a `ToolContext` past the call that received it.

### Share resources across calls

Declare an async factory to reuse a browser, connection, or cache. The host calls it before collecting the first turn’s contexts. Tools and context functions access the instance through `ctx.runtime`, and tool hooks through `call.context.runtime`. Inside the factory, `ctx.runtime` is `None`.

```python
class Cache:
    def __init__(self):
        self.items = {}

    async def aclose(self):
        self.items.clear()


@extension.runtime(timeout=10)
async def open_cache(ctx: ToolContext) -> Cache:
    return Cache()
```

The main agent shares its instance across turns in the current session build. Each subagent invocation gets a separate instance. Workflow nodes follow their `context_mode`: the default `isolated` mode creates a separate instance for each node activation, reuses it on retries that resume retained work, and creates a new instance with a `restart` history event when starting over; `loop` mode reuses one extension instance across all iterations of the same node within a loop, and fresh retries or whole-iteration rollbacks neither recreate the instance nor emit `restart`—instead, the host restores host-owned conversation history, removes spill records added during the rolled-back iteration (older records already evicted by global FIFO under the shared quota cannot be restored), and notifies observers via `on_history_change` which iteration events were revoked. The host does not automatically roll back an extension instance's internal state or external side effects; extensions must reconcile those themselves while keeping state from earlier committed iterations intact. Synchronize access if parallel tools can modify the same state.

The host calls `await instance.aclose()` on scope exit. Opening and closing each have their own timeout of 10 seconds by default. Clean up partial acquisitions in the factory if it fails or is cancelled before returning. A failed factory disables the whole extension for that scope with a warning. If the extension declares tool hooks, the invocation stops.

To save state, implement synchronous `snapshot() -> bytes` on the instance. Return up to 1 MiB of already prepared data without blocking. The next factory receives `ctx.snapshot` for that history version, including a fork or rollback. Handle `None` by starting fresh. Live handles and files under `session_data_dir` do not roll back automatically.

### Observe execution

Each decorator accepts an async function of one read-only event. Use `event.context.runtime` to maintain your own state and `event.event_id` for deduplication. `history_version` is opaque. Callbacks have a two-second default timeout, adjustable with `timeout=`, and share a five-second callback budget per step. Failures are logged.

| Decorator | Event | What it reports |
| --- | --- | --- |
| `on_user_input` | `UserInput` | Accepted text, source, injected flag and original typed shortcut when expanded |
| `after_model` | `ModelReply` | Complete text, readable reasoning and summaries, calls including discarded proposals, and host fallback |
| `on_tool_result` | `ObservedResult` | Proposal and execution ID in `call`, final text, status, truncation, withholding and reported exit code |
| `on_history_change` | `HistoryChange` | Invalidated event IDs or a reset of the prior event sequence |

`call.arguments` and `executed_arguments` are JSON strings. Execution arguments are absent when execution could not be observed, including rejected calls and provider-hosted tools. Parallel tools report in completion order. A reset starts a new sequence from the state supplied to the factory.

When you stop a run, the host finishes notifying observers about accepted inputs, replies, tool results and history invalidations within the remaining callback budget. A reply precedes its provider-hosted results. Local calls stopped before dispatch report `interrupted` with no execution arguments.

Retry keeps the original input. When a new turn removes unanswered input, or when a `context_mode="loop"` workflow node revokes an iteration's events during a fresh retry or whole-iteration rollback, `on_history_change` lists the revoked event IDs in `invalidated_ids` (with `reason` set to `"withdraw"` or `"retry"` and `reset=False`). The host notifies observers of the revoked events without automatically rolling back instance memory or external resources; remove or reconcile your extension's internal state and external side effects derived from those `invalidated_ids` while keeping earlier committed iterations intact, even when the notification arrives during restore.

If a required tool hook fails to initialize, the host preserves the last valid extension snapshots. On the next successful activation, `on_history_change` reports any inputs or replies withdrawn in the meantime. When a retry proceeds, `on_user_input` delivers any retained inputs the extension missed before the new retry note.

### Update context before the next model request

`before_model` sees a read-only snapshot before compaction, after any tool batch and additional input. It also runs for the first request and the final wrap-up. This example tracks the most recent failure using a tool's output conventions without calling another model.

```python
from chrys.extensions import ContextUpdate, Extension, ModelRequest, withdraw

extension = Extension()

@extension.before_model
async def track_tests(request: ModelRequest):
    for message in reversed(request.messages):
        for result in reversed(message.results):
            if result.text.startswith("FAILED "):
                return ContextUpdate("tests", result.text[:500], "Tests failed")
            if result.text == "All tests passed":
                return withdraw("tests")
```

`request.messages` includes sources, text, tool proposals and results. Match calls and results by `execution_id`. The snapshot excludes internal reminders and host-generated compaction summaries. If an approval edit replaced the original proposal in history, the snapshot puts the saved JSON in `call.replay_arguments` and sets `call.arguments` to `None`. Capture the original proposal in `after_model` if you need it. When `incremental` is true, the request carries only a delta. To track state across deltas, update the shared runtime in `on_tool_result`.

Return one update, a list or a tuple. Returning `None` keeps existing targets. Call `withdraw(key)` to retire one. Each extension owns its keys, which accept 1–64 ASCII letters, digits, dots, underscores or hyphens. Each body can use up to 4,000 tokens. Delivery may wait for room. Read `request.states` for your extension's target versions, text, visible versions and confirmations. Transparent retries of the same input reuse the collected updates.

The optional `display` accepts up to 160 printable characters. Chat shows one line on delivery and stays silent when it is omitted. The TUI prefixes a subagent’s update with its name. The headless `InvocationContextUpdate` event and ACP `chrys/context_update` notification include the source, key, version, action and display, with no model-only body. Replaying a delivered version emits no duplicate notice.

### Inspect catalogs, reminders and summaries

Read `request.visible_context` in `before_model` to inspect the candidate input before compaction. It includes summaries already in effect, even between tool calls in the same turn. It includes the confirmed remote prefix even when `request.messages` contains only a delta. Compaction may still change the final request.

```python
from chrys.extensions import ContextUpdate, Extension, ModelRequest, withdraw

extension = Extension()

@extension.before_model
async def remind(request: ModelRequest):
    view = request.visible_context
    if view.has_catalog("skills") is True:
        return withdraw("skill_hint")
    if view.has_catalog("skills") is False and view.has_compacted_history is True:
        return ContextUpdate("skill_hint", "Check available skills again when needed.")
```

`view.items` lists distinct read-only entries in order of first appearance. It omits internal text.

- `Catalog(name)` indicates that a `skills` or `mcp` directory appears in the input. An older catalog still counts if its body remains visible after a withdrawal. Check tool availability separately.
- Each `HookNotice(notice_id)` in `view.hook_notices` identifies one rendered hook reminder across retries and replay. Identical reminders coalesced in a turn share one ID. Injecting the same text in a later turn creates a new ID.
- The `HistorySummary(kind)` entries in `view.summaries` distinguish `history_fold`, `tool_group` and `progress_note`. The first two set `has_compacted_history` to true.

Both queries return `True` for known presence and `False` for known absence. When `view.complete` is false, check `view.incomplete_reason`. With `unknown_prefix`, missing items return `None`. With `legacy_reminders`, only the list of hook notices may be incomplete. Mid-turn inputs retain their known source after saving and restoring. A text match alone cannot establish who sent a legacy input.

Folding can temporarily hide a reminder. When a history edit removes the last input carrying it, `on_history_change` lists it in `event.removed_hook_notices`. An interrupted request can expose a reminder in `before_model` before the host records its text. A live retry can reuse it. When a new prompt abandons that turn or the session is restored, the host reports its removal before the next `before_model` unless a retained input, including a folded one, has a recorded copy. Clear local tracking when `event.reset` is true.

### Call the active model

Tools, turn contexts, tool hooks and observers can directly await `ctx.model.complete(...)`. Only the supplied `user` and `assistant` text is sent. Auxiliary requests omit session history, the main prompt and tools, and never trigger extension callbacks. Read `ctx.model.info` for the provider, model ID, context window and output limit. If no model is available, `ctx.model` is `None`. Keep the handle in the current callback and task.

```python
from chrys.extensions import Extension, ModelMessage, ToolContext, ToolError

extension = Extension()

@extension.tool
async def summarize(ctx: ToolContext, text: str) -> str:
    if ctx.model is None:
        raise ToolError("No local model is configured.")
    result = await ctx.model.complete(
        [ModelMessage("user", "Summarize this text in one sentence.\n" + text)],
        max_output_tokens=512,
        timeout=10,
    )
    return result.text
```

The result includes `text`, `truncated` and `usage` (absent if unreported). Failures, timeouts, exhausted budgets and tool requests raise `ModelError`. The host attributes reported usage to the extension and callback, including discarded responses. The usage report groups these requests under **Extensions**. They leave the main context meter unchanged.

Within each turn, subagent invocation or workflow node invocation, extensions share two concurrent slots, eight requests and 65,536 tokens of estimated input plus reserved output. Each request accepts up to 128 messages. The output cap is the smaller of the model limit and 4,096 tokens. The maximum timeout is 30 seconds. Callback deadlines still apply. Use explicit tools for longer calls.

### Example: search your team's issue tracker

This `tracker.py` example reads a token from the environment, calls an HTTP API in a worker thread, and converts errors into `ToolError` messages (replace the URL and fields with your own):

```python
"""Search issues in the team's issue tracker."""

import asyncio
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Annotated, Literal

from chrys.extensions import Extension, ToolError

extension = Extension()

API = "https://tracker.example.com/api"


def _get(path: str) -> dict:
    token = os.environ.get("TRACKER_TOKEN")
    if not token:
        raise ToolError("TRACKER_TOKEN is not set; set it before starting iCode.", code="missing_token")
    request = urllib.request.Request(API + path, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        raise ToolError(f"The tracker answered HTTP {exc.code}.", code="http_error") from exc
    except OSError as exc:
        raise ToolError("The tracker cannot be reached.", code="unreachable") from exc


@extension.tool(requires_approval=False)
async def tracker_search(
    query: Annotated[str, "Words to look for in issue titles"],
    status: Annotated[Literal["open", "closed", "any"], "Which issues to include"] = "open",
) -> list[dict[str, str]]:
    """Search the team's issue tracker; returns each matching issue's id, title, and status."""
    data = await asyncio.to_thread(_get, "/issues?" + urllib.parse.urlencode({"q": query, "status": status}))
    return [{"id": i["id"], "title": i["title"], "status": i["status"]} for i in data["issues"]]
```

### Give the agent context each turn

Register an async function with `@extension.context` to inject per-turn context automatically (such as the ticket for the current branch or on-call service). It takes a `TurnContext` and returns a string, or `None` when nothing should be added:

```python
"""Tell the agent which ticket the current branch is for."""

import asyncio
import re
import subprocess

from chrys.extensions import Extension, TurnContext

extension = Extension()


def _current_branch(cwd) -> str:
    result = subprocess.run(
        ["git", "branch", "--show-current"],
        cwd=cwd,
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,  # never read iCode's own input
    )
    return result.stdout.strip()


@extension.context
async def ticket(ctx: TurnContext) -> str | None:
    """Name the ticket in a branch such as ABC-123-fix-login."""
    branch = await asyncio.to_thread(_current_branch, ctx.cwd)
    match = re.match(r"[A-Z]+-\d+", branch)
    if match is None:
        return None
    return f"The current branch {branch} is for ticket {match[0]}. Mention the ticket in commit messages."
```

- **When it runs**: Concurrently at the start of every turn (user message, subagent task, or workflow node). The turn waits for all contexts to finish, so keep them fast and offload blocking work with `await asyncio.to_thread(...)`.
- **Available fields**: `ctx.prompt` holds the turn input (user message, subagent task, or node prompt); all other fields match [`ToolContext`](#tool-context).
- **Injection and updates**: Returned text is sent alongside the turn message and resent only when it changes. Returning `None` or blank text (or disabling the extension) clears previous context. Output over 4,000 tokens is truncated.
- **Name**: Function name by default, or `@extension.context(name="...")` (up to 64 chars of letters, digits, `_`, `-`; unique within the extension). Sessions track contexts by name, so renaming creates a new entry.
- **Failures**: Raising an exception, timing out (default 10 s; configure with `@extension.context(timeout=...)`), or returning a non-string behaves like returning `None` and displays a warning on the first failure.

### Check or change tool calls

Tool hooks observe every tool call made by the agent—built-in tools, MCP tools, subagents, and extension tools (a subagent's own calls go only through hooks enabled on its own profile). Use `@extension.before_tool` to inspect or rewrite arguments before execution, and `@extension.after_tool` to edit what the model reads afterward:

```python
"""Keep .env files unchanged and tokens out of tool results."""

import re
from pathlib import PurePath

from chrys.extensions import Extension, ToolCall, ToolError, ToolResult

extension = Extension()

TOKEN = re.compile(r"ghp_[A-Za-z0-9]{36}")


@extension.before_tool
async def protect_env(call: ToolCall) -> None:
    if call.kind == "filesystem.write" and PurePath(call.arguments.get("path", "")).name == ".env":
        raise ToolError("Changing .env files is not allowed; ask the user to change them.")


@extension.after_tool
async def hide_tokens(call: ToolCall, result: ToolResult) -> str | None:
    if TOKEN.search(result.text):
        return TOKEN.sub("[token removed]", result.text)
    return None
```

- **Before a call (`before_tool`)**: Receives a `ToolCall` with `name`, [`kind`](../../reference/tool-kinds-and-names.md), `arguments` (JSON values), `call_id`, and `context`. Raise `ToolError` to reject the call; return a full replacement `dict` to rewrite arguments; or return `None` to leave them unchanged. Downstream [hooks](./hooks.md) and approvals see the modified arguments, and if the user edits arguments during approval, `before_tool` hooks run again on the edited arguments.
- **After a call (`after_tool`)** receives `ToolCall` and `ToolResult` (`text`, `failed`, `rejected`, `duration_ms`, `image_count`). Return `None` to keep the result or a nonempty string to replace its text while keeping attachments. Return `""` to withhold both text and attachments, including an error from a tool that raised. A nonempty replacement cannot override a raised exception or the advice to check the action’s state after an invalid image. iCode saves the full text of a long extension or MCP result only if review leaves it unchanged.
- **Execution order**: Hooks run sequentially in the order extensions are enabled on the agent, then in declaration order within each extension, passing each hook's modifications to the next. Python extension tool hooks run before `hooks.yaml` hooks.
- **Failures**: A `before_tool` hook that raises anything other than `ToolError`, times out (default 10 s; configure with `timeout=...`), or returns a non-dict blocks the call. An `after_tool` hook that raises, times out, or returns a non-string withholds the original result and replaces it with a notice. Underlying errors are hidden from the model and written to `logs/debug.log` in the TUI configuration directory.
- **Excluded calls**: Provider-side tools (such as built-in provider web search), calls with invalid arguments, and tool calls made by [external ACP agents](./external-acp-agents.md).

Because multiple tool calls in one model response run concurrently, hooks for different calls may also run concurrently.

### Split an extension into several files

Install multi-file extensions as `<extension_id>/` with `extension` defined in `__init__.py` (its docstring's first line becomes the description in the **Tools** tab). Use relative imports for sibling modules:

```python
# tracker/client.py
def search_issues(query: str) -> list[dict[str, str]]:
    ...  # the request to the tracker, as in the example above
```

```python
# tracker/__init__.py
"""Search issues in the team's issue tracker."""

import asyncio
from typing import Annotated

from chrys.extensions import Extension

from .client import search_issues

extension = Extension()


@extension.tool(requires_approval=False)
async def tracker_search(query: Annotated[str, "Words to look for in issue titles"]) -> list[dict[str, str]]:
    """Search the team's issue tracker; returns each matching issue's id, title, and status."""
    return await asyncio.to_thread(search_issues, query)
```

The extension folder is not on Python's global import path, so always use relative imports (`from .client import ...`) rather than `import client`.

### Test an extension

Tools, contexts, and hooks are standard async functions. Install `iCode-TUI` in your development environment to test them directly with test contexts:

```python
import asyncio

from chrys.extensions import ToolContext

from icode_pyproject import pyproject_version


def test_reads_the_version(tmp_path):
    (tmp_path / "pyproject.toml").write_text('[project]\nname = "demo"\nversion = "1.2.0"\n', encoding="utf-8")
    ctx = ToolContext.for_testing(tmp_path)
    assert asyncio.run(pyproject_version(ctx)) == "1.2.0"
```

`ToolContext.for_testing(cwd, data_dir=..., session_data_dir=..., agent_name=..., session_id=..., caller_name=..., invocation_type=..., invocation_id=...)` exposes only the directories you pass (`ctx.data_dir` raises if omitted; `ctx.session_data_dir` defaults to `None`).

Test contexts with `TurnContext.for_testing(tmp_path, prompt="...")` and hooks with constructed `ToolCall` / `ToolResult` instances:

```python
import asyncio

import pytest
from chrys.extensions import ToolCall, ToolContext, ToolError

from icode_guard import protect_env


def test_refuses_to_change_env_files(tmp_path):
    call = ToolCall(
        name="write_file",
        kind="filesystem.write",
        call_id="call-1",
        arguments={"path": ".env", "content": "KEY=1"},
        context=ToolContext.for_testing(tmp_path),
    )
    with pytest.raises(ToolError):
        asyncio.run(protect_env(call))
```

### Publish an extension as a package

Register the extension under the `chrys.extensions` entry-point group in `pyproject.toml` (entry key = extension ID, value = `module:attribute`):

```toml
[project]
name = "icode-pyproject"
version = "0.1.0"
description = "Read details from the project's pyproject.toml"
requires-python = ">=3.14"
dependencies = []

[project.entry-points."chrys.extensions"]
pyproject = "icode_pyproject:extension"

[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[dependency-groups]
dev = ["iCode-TUI", "pytest"]
```

- The package `description` is shown in the **Tools** tab.
- iCode requires Python 3.14+. List your extension's own libraries in `dependencies`, and keep `iCode-TUI` in `dev` dependencies only.
- Run `uv sync` locally to install dev dependencies for testing, and `uv build` to build distributables into `dist/`. Once installed into iCode's environment, the extension appears in the **Tools** tab.

## Troubleshoot

| Symptom | What to check |
| --- | --- |
| Extension missing from **Tools** tab | Confirm it lives in `extensions/` under the config directory (not the working directory), ends in `.py` or is a folder with `__init__.py`, and does not start with `_` or `.`. For packages, confirm it is installed in iCode's environment. |
| Extension shown as skipped | The ID violates naming rules or clashes with a built-in tool category; rename the file or folder. |
| Warning that agent started without the extension | Check the warning reason: not installed, installed twice, import error, or tool name collision. |
| Tool call returns a generic failure | The tool raised an exception other than `ToolError`. Check `logs/debug.log` in the TUI config directory, and raise `ToolError` for errors the model should see. |
| Warning about a missing context | The context raised an exception, timed out, or returned a non-string, and was skipped for that turn. |
| `before_tool` hook blocks a call unexpectedly | The hook raised a non-`ToolError` exception, timed out, or did not return an arguments dict; inspect `logs/debug.log` in the TUI config directory. |
| An `after_tool` hook withholds a tool result | Check whether the hook returned `""`, raised an exception, timed out, or returned an invalid value. The TUI logs hook failures in `logs/debug.log` in the configuration directory. |
| Code changes do not take effect | Restart iCode—extensions are imported once per process. |
