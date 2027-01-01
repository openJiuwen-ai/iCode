# Workflow reference

This page documents the Python API, data and scheduling rules, execution environment, lifecycle hooks, and CLI commands for iCode workflows.

## Workflow files

### File definition and validation

Workflows are defined in `.py` files. Minimal example that echoes its input:

```python
from chrys.workflows import WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Echo")


def echo(value: WorkflowValue) -> WorkflowValue:
    return value


node = wf.python("echo", echo)  # Register the node
wf.start(node)                 # Declare the single top-level start
wf.output(node)                # Declare at least one output (may be the start)
workflow = wf.build()          # Validate, build, and assign to module-level `workflow`
```

The module must define a top-level variable named `workflow` assigned to the `Workflow` object returned by `WorkflowBuilder.build()`. You may name the builder variable anything (e.g., `wf`), but `workflow` is fixed and must not be placed inside a function or `if __name__ == "__main__":` block.

Syntax errors, top-level exceptions, build validation failures, or a missing `workflow` object prevent loading. See [`WorkflowBuilder.build()`](#workflowbuilderbuild) for graph rules, and use [`icode workflow validate`](#icode-workflow-validate) to check files before running.

### File discovery

A native workflow is either a single `.py` file or a workflow folder containing an entry file of the same name (e.g., `code-review/code-review.py`). The workflow ID is the filename without `.py`, or the folder name—independent of the `WorkflowBuilder` title.

iCode searches these locations:

| Location | Source |
| --- | --- |
| `.chrys/workflows/` in the current working directory | `workdir` |
| Under the iCode config directory: `%APPDATA%\chrys\workflows\` (Windows); `~/.chrys/workflows/` (Linux/macOS) | `global` |
| Built-in examples shipped with iCode | `builtin` |
| Plugins enabled in the primary working directory | `plugin` |

Use the full ID from `icode workflow list` for a [packaged workflow](../guides/extensions/plugins.md#package-a-workflow), such as `acme/review-kit:workflow/check`. It can coexist with a native workflow named `check`.

When multiple workflows share an ID, the first readable one wins in this order:

| Priority | Workflow |
| --- | --- |
| 1 | Working directory workflow folder |
| 2 | Working directory `.py` file |
| 3 | Global workflow folder |
| 4 | Global `.py` file |
| 5 | Built-in workflow |

Working directory workflows are scanned only in `.chrys/workflows/` directly under the current working directory (parent directories are not searched). Each location checks only immediate children, ignoring names starting with `.` or `_` and folders without a matching entry file (e.g., `data/`, `.venv/`). The global directory reserves the name `sdk` for iCode.

User workflow files and folder contents cannot be symlinks (or Windows junctions), must pass file ownership checks, and must stay within size and count limits (4 MiB per single file; 1,000 entries, 512 MiB total, and 16 levels deep per folder, excluding hidden `.` entries and `__pycache__`). Unreadable workflows are skipped with a warning, falling back to the next workflow with the same ID.

### Workflow folders

Move a workflow into a folder of the same name to split code and resource files:

```text
.chrys/workflows/
  code-review/
    code-review.py        # Entry file: same name as folder
    steps.py              # Imported via `from steps import ...`
    prompts/summary.md    # Read relative to __file__
```

- The folder is prepended to `sys.path`, so import sibling or subfolder modules by name (`from steps import check`, `from helpers.git import diff`). Relative imports (`from .steps import check`) are not supported because the entry file is not part of a package.
- Read resource files relative to `__file__` (e.g., `Path(__file__).parent / "prompts" / "summary.md"`). Plain relative paths such as `open("summary.md")` resolve against the workspace.
- Avoid naming files after standard library or installed packages (such as `json.py`), and do not import the entry file from another module in the folder.
- Moving `review.py` to `review/review.py` changes its path, requiring re-confirmation of trust and a new workflow session.

### Trust confirmation

Custom workflows require trust confirmation before first load:

- **TUI**: Selecting a workflow opens the “Trust workflow” dialog; inspect the source and execution environment and click “Trust”.
- **CLI**: Pass `--trust` to `icode workflow run`:

```shell
icode workflow run echo --trust --input "Hello"
```

Trust is saved so subsequent runs can omit `--trust`. Re-confirmation is required whenever the workflow source, built workflow definition, or selected Python interpreter environment changes (changes to installed third-party packages are not tracked). For a single `.py` file, trust checks only that file—other Python files it imports are not checked; for a workflow folder, it covers every non-hidden file excluding `__pycache__` (reopen the workflow in the TUI after editing folder files to re-confirm).

> **Warning**: Workflow code executes with your user account's permissions. Previewing a trusted workflow executes top-level code, and starting a run loads it again. Keep side effects inside node functions, leaving only imports, definitions, and workflow construction at module level.

## Python API

`chrys.workflows` exports these public symbols:

| Symbol | Purpose |
| --- | --- |
| `WorkflowBuilder` | Create top-level nodes, edges, loops, start node, and outputs |
| `BuilderScope` | Create nodes and edges inside a loop body |
| `NodeHandle` | Node reference returned by builder methods; read-only `node_id` is the node name |
| `Workflow` | Built workflow returned by `build()`, assigned to top-level `workflow` |
| `WorkflowValue` | Text and structured data passed between nodes |
| `SourceValue` | Source item passed to a `combine` function |
| `NodeContext` | Progress reporting and user questions for Python nodes |
| `Question` | A question for `NodeContext.ask`, with optional single- or multi-select options |
| `Option` | One option of a `Question` |
| `Answer` | The user's answer to one `Question` |
| `Retry` | Node retry count and backoff configuration |

### `WorkflowBuilder`

Create a top-level workflow builder:

```python
WorkflowBuilder(title: str, *, description: str | None = None)
```

`title` must be a non-empty string; `description` is optional. Neither is passed as node input or agent instructions.

`WorkflowBuilder` inherits from `BuilderScope`, exposing [`python()`](#builderscopepython), [`agent()`](#builderscopeagent), [`edge()`](#builderscopeedge), [`chain()`](#builderscopechain), [`switch()`](#builderscopeswitch), and [`join()`](#builderscopejoin).

#### `WorkflowBuilder.start`

```python
start(node: NodeHandle) -> None
```

Declare the single top-level start node (callable only once). `node` must be a top-level handle created by this builder.

#### `WorkflowBuilder.output`

```python
output(node: NodeHandle) -> None
```

Mark `node` as a workflow output. Call multiple times for distinct top-level nodes; the same node cannot be declared twice.

Declaring a node as an output does not halt downstream execution—the workflow waits for remaining active branches to finish. See [Input scheduling and output collection](#input-scheduling-and-output-collection).

#### `WorkflowBuilder.build`

```python
build() -> Workflow
```

Validate and freeze the workflow into a `Workflow` (succeeds at most once per builder):

- Requires one start node (`start()`) and at least one output (`output()`).
- Every top-level node must be reachable from the start node, and every node inside a loop body must be reachable from the loop entry.
- Duplicate edges, self-edges, edges crossing loop boundaries, and cyclic edges are rejected (use `loop()` for repetition).

#### `WorkflowBuilder.loop`

Wrap a group of nodes in a loop that repeats until a stop condition holds or the iteration limit is reached.

```python
loop(name, body, until, max_iterations, on_exhausted="continue") -> NodeHandle
```

| Parameter | Rules |
| --- | --- |
| `name` | Loop node name, unique across the workflow; non-empty, cannot start with `join:` or contain `->` |
| `body` | Synchronous callback `(scope: BuilderScope) -> tuple[NodeHandle, NodeHandle]` returning `(entry, exit)` within the loop (may be the same node); nested loops are not allowed |
| `until` | Synchronous predicate `(value: WorkflowValue) -> bool` evaluated on each iteration's `exit` output; `True` stops the loop |
| `max_iterations` | Required maximum iterations (integer ≥ 1) |
| `on_exhausted` | Behavior when `max_iterations` is reached with `until` still `False`: `"continue"` (default; emit the last exit value downstream) or `"fail"` (end run with `loop_exhausted`) |

**Execution rules**:

1. Iteration 1 passes the loop node's input to `entry`; subsequent iterations pass the previous `exit` output to `entry`.
2. Each iteration waits for the body to finish and reads `exit`; if no branch reaches `exit`, the loop fails with `loop_no_value`.
3. `until` runs after each iteration (so the loop runs at least once). `True` finishes the loop with that value; `False` starts the next iteration if iterations remain.

### `BuilderScope`

Provides methods to register nodes and edges. Use `WorkflowBuilder` at the top level and the `scope` passed to `loop(body=...)` inside a loop body (do not construct `BuilderScope` directly).

**Node naming rules**: Unique across the workflow, non-empty, cannot start with `join:`, and cannot contain `->`.

#### `BuilderScope.python`

Define a node running a Python function:

```python
python(name, fn, *, timeout=300.0, retry=None) -> NodeHandle
```

| Parameter | Meaning |
| --- | --- |
| `name` | Node name |
| `fn` | Synchronous or asynchronous (`async def`) Python function |
| `timeout` | Seconds per attempt (default `300.0`; positive number or `None` for unlimited) |
| `retry` | [`Retry`](#retry) instance; omitted means 1 attempt (no automatic retry) |

`fn` takes one or two positional arguments: [`WorkflowValue`](#workflowvalue) and an optional [`NodeContext`](#nodecontext). Positional parameters cannot have defaults, and `fn` cannot declare `*args`, `**kwargs`, or required keyword-only parameters.

```python
def transform(value: WorkflowValue) -> str:
    return value.text.strip()


def report(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    ctx.emit("Preparing result")
    return value
```

`fn` must return a `str` (converted to `WorkflowValue(text=..., data=None)`) or a `WorkflowValue`. Relative file paths resolve against the workflow session's working directory.

#### `BuilderScope.agent`

Define a node running an agent task:

```python
agent(
    name,
    *,
    profile,
    model=None,
    instructions_suffix=None,
    timeout=None,
    retry=None,
    context_mode="isolated",
) -> NodeHandle
```

| Parameter | Meaning |
| --- | --- |
| `name` | Node name |
| `profile` | Required ID, name, or display name of an existing agent profile (ID from `icode agent list` recommended) |
| `model` | Optional model profile ID or name (see `icode model list`) |
| `instructions_suffix` | Optional extra instructions for this node |
| `timeout` | Seconds per attempt (unlimited by default; positive number or `None`) |
| `retry` | [`Retry`](#retry) instance; omitted defaults to 3 attempts with 0 backoff |
| `context_mode` | Context lifecycle across loop iterations: `"isolated"` (default, fresh context every iteration) or `"loop"` (continue conversation across iterations of the enclosing `loop()`, regular iCode agents only) |

##### Profile and model resolution

- `profile` matches in this order: ID → exact name → exact display name → case-insensitive name → case-insensitive display name; missing or ambiguous matches raise an error.
- `model` matches in this order: ID → exact name → case-insensitive name; missing or ambiguous matches raise an error.
- A packaged workflow resolves its declared agent and model aliases first. Other nodes can use authorized plugin profiles by qualified name. Each workflow uses the plugins enabled in its primary working directory.
- Select the workflow default in **Run Settings**. Chat attachments do not carry over. Review the workflow bindings before running. If the approval judge resolves to a plugin model, the workflow requests manual approval.
- Regular iCode agents resolve models in priority order:
  1. Explicit `model` argument to `agent()` (errors if unavailable).
  2. Model bound to the agent profile (falls back if missing).
  3. Workflow default model (from “Run Settings” in TUI, or saved session model with CLI `--session`), falling back to the [iCode default model](settings.md#agents-models-and-requests).

##### Input, output, and loop context continuation

Agent nodes receive upstream `WorkflowValue.text` as the user message (`WorkflowValue.data` is not automatically included) and normally return `WorkflowValue(text=reply, data=None)`. If the final response contains no text, intermediate text emitted during execution is concatenated in order. Edges never pass conversation history or tool logs between different nodes.

The workflow continues by default even if the main model didn’t receive all subagent reports. A downstream Python node can check `(value.data or {}).get("unsent_subagent_reports")` before using the reply.

By default (`context_mode="isolated"`), every activation—including each iteration of a `loop()`—starts with an isolated context. Setting `context_mode="loop"` on a regular iCode agent inside a `loop()` body keeps that node's own conversation history across iterations of the same loop activation:

- Only valid inside a `loop()` body (`wf.agent(..., context_mode="loop")` fails at build time) and only supported for regular iCode agents (external ACP agent profiles with `context_mode="loop"` are rejected by `icode workflow validate` and at run admission).
- Different nodes inside the same loop never share history; skipped iterations leave the node's prior history intact for later iterations.
- Loop-continuing nodes gain full independent context management across iterations (`compress_context`, `recall_context`, `list_compressed_contexts`, automatic compaction, and an isolated compaction archive catalog). Like other workflow nodes, `todo_write` remains unavailable.
- Each iteration still saves its own sliced transcript archive and incremental usage, and the node's session is closed when the enclosing loop finishes or the run is cancelled.

##### Agent profile support

Regular iCode agent nodes apply profile settings as follows (see [Agent profile reference](agent-profile.md)):

| Setting | Behavior in a node |
| --- | --- |
| `instructions` | Uses profile instructions with `instructions_suffix` appended |
| `model` | Participates in model selection |
| `tools.builtins` | Loads built-in tools; CLI runs omit the user-question tool, and `todo_write` is unavailable |
| `tools.shell_filter` | Applies Shell command filters |
| `tools.mcp` | Loads MCP tools with allowed-tool scope, progressive disclosure, and result limits |
| `extensions` | Loads Python extensions with their tools, context, and tool hooks |
| `tools.web_search`, `tools.web_fetch` | Applies web search and fetch settings |
| `approval` | Uses standard [tool approval rules](../guides/configuration/approval.md) |
| `compaction` | Applies context compaction settings |
| `sub_agents` | Exposes one [`sub_agent` tool](tool-kinds-and-names.md#subagent-tool-names). Each node attempt owns its children and receives automatic completion or failure reports. |
| `skills` | Loads skills and provides `load_skill` |
| `memory` | Loads configured memory files and directories |

##### External ACP agents

`profile` can reference any configured external ACP agent, including those marked subagent-only (see [External ACP agents](../guides/extensions/external-acp-agents.md) and [`acp` configuration](agent-profile.md#acp)).

Differences for ACP nodes:

- Omitting `model` uses the remote agent's default model rather than the workflow default. Passing `model` sends only its `model_id` to request a remote switch; if unsupported or rejected, the remote default is used.
- `instructions_suffix` is appended to the user prompt sent to the remote agent.
- Output follows [`acp.result_mode`](agent-profile.md#acp) (last message segment or full transcript).
- The external agent runs its own tools; only ACP permission requests enter iCode's approval flow.
- `context_mode="loop"` is not supported; ACP nodes must omit `context_mode` or use `"isolated"`.

#### `BuilderScope.edge`

Connect a source node to a destination:

```python
edge(src: NodeHandle, dst: NodeHandle, *, when=None) -> None
```

Omitting `when` passes output unconditionally. When provided, `when` is a synchronous single-argument function (no default value) receiving `WorkflowValue` and returning a `bool`. Outgoing edge conditions are evaluated independently, allowing multiple branches to activate; exceptions fail the source node. Both handles must belong to the same scope.

#### `BuilderScope.chain`

```python
chain(*nodes: NodeHandle) -> None
```

Connect at least two nodes in sequence within the same scope: `chain(a, b, c)` equals `edge(a, b)` followed by `edge(b, c)`.

#### `BuilderScope.switch`

Route a source node's output to a single downstream branch:

```python
switch(
    src: NodeHandle,
    cases: Sequence[tuple[Callable[[WorkflowValue], bool], NodeHandle]],
    default: NodeHandle,
) -> None
```

Evaluates `(condition, destination)` pairs in order, taking the first branch whose condition returns `True`, or the required `default` if none match. Conditions must be synchronous single-argument functions; exceptions fail the source node. A source may have at most one `switch()`, which can coexist with `edge()` calls. All handles must share the same scope.

#### `BuilderScope.join`

Combine outputs from multiple sources into a destination node:

```python
join(
    sources: Sequence[NodeHandle],
    dst: NodeHandle,
    *,
    combine=None,
) -> None
```

`sources` is a non-empty sequence of handles; `join()` creates a `join:<dst-name>` node connected to `dst` (`dst` cannot have other direct incoming edges, and all handles must share the same scope).

- Without `combine`, [default merge rules](#input-scheduling-and-output-collection) apply.
- With `combine`, the synchronous single-argument function receives `list[SourceValue]` ordered by `sources` declaration (excluding skipped sources) and returns a `str` or `WorkflowValue`. It is invoked whenever at least one source provides output; if all sources are skipped, both the join node and `dst` are skipped.

### `NodeHandle`

```python
class NodeHandle:
    node_id: str  # read-only property
```

Returned by `python()`, `agent()`, and `loop()`. Do not instantiate manually.

### `Workflow`

```python
class Workflow:
    definition: WorkflowDefinition  # read-only property
```

Returned by `WorkflowBuilder.build()`; assign to top-level `workflow`.

### `WorkflowValue`

```python
class WorkflowValue:
    text: str
    data: dict | list | str | int | float | bool | None = None
```

Value passed between nodes. `text` is required; `data` holds optional JSON-compatible values (`str`, `int`, finite `float`, `bool`, `None`, nested `list`, and string-keyed `dict`—no `set`, `tuple`, `bytes`, `NaN`/infinity, or custom objects).

### `SourceValue`

```python
class SourceValue:
    node_id: str
    activation_id: str
    value: WorkflowValue
```

Source item passed to `combine`, containing the source `node_id`, per-execution `activation_id` (distinct per loop iteration), and `WorkflowValue`.

### `NodeContext`

Optional second positional argument to Python node functions. A fresh instance is created for each invocation (including loop iterations and retries); do not store cross-call state on it.

#### `NodeContext.emit`

```python
emit(text: str) -> None
```

Emit a progress message to the TUI “Output” tab or CLI stderr (text mode) without affecting the node's return value.

#### `NodeContext.ask`

```python
async ask(prompt: str) -> str
async ask(prompt: Question) -> Answer
async ask(prompt: list[Question] | tuple[Question, ...]) -> tuple[Answer, ...]
```

Ask the user a question from an `async def` node using `await ctx.ask(...)`:

- Non-empty `str`: asks one open-ended question and returns the typed answer.
- [`Question`](#question): supports single- or multi-select options and returns an [`Answer`](#answer).
- List or tuple of 1–5 `Question` items: displays a tabbed dialog and returns a tuple of `Answer` objects in order (even for a single-element list).

Invalid types raise `TypeError`; an empty list or more than five questions raises `ValueError`. CLI runs do not support interaction and fail with `ask_unavailable`. Time spent waiting for an answer counts toward the node's `timeout` (independent of the agent question tool's timeout); set `timeout=None` on the node to wait indefinitely.

### `Question`

```python
Question(
    question: str,
    header: str = "",
    options: list[Option | str] | tuple[Option | str, ...] = (),
    multi_select: bool = False,
)
```

- `question`: Question body rendered as Markdown (must not be blank).
- `header`: Short tab label when asking multiple questions (max 64 characters).
- `options`: Up to 8 options; a plain string is shorthand for `Option(label=...)`.
- `multi_select`: Allows selecting multiple options when `True` (requires at least one option).

Option labels are trimmed and must be unique within a question; invalid arguments raise `TypeError` or `ValueError` on construction. Users may always type a custom answer or attach a note alongside selected options.

### `Option`

```python
Option(label: str, description: str = "")
```

- `label`: Option label (max 200 characters), returned in `Answer.selected`.
- `description`: Short description shown beneath the label (max 500 characters).

### `Answer`

```python
class Answer:
    selected: tuple[str, ...] = ()
    text: str = ""
    answered: bool       # read-only property
    choice: str | None   # read-only property
```

- `selected`: Matching option labels in option order.
- `text`: Custom text entered by the user, or a note attached to a selection.
- `answered`: `False` only when the user skipped the question.
- `choice`: Single selected label, or `None` if none selected (raises `ValueError` if multiple options are selected; use `selected` for multi-select).

| `selected` | `text` | Meaning |
| --- | --- | --- |
| Non-empty | Note or `""` | Selected one or more options (at most one for single-select) |
| `()` | Non-empty | Custom answer matching no option label |
| `()` | `""` | Skipped |

`Answer` cannot be returned directly as a node output; put selections in both `WorkflowValue.text` and `WorkflowValue.data` when passing downstream:

```python
async def pick_areas(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    answer = await ctx.ask(Question("Which areas?", options=["API", "Storage", "UI"], multi_select=True))
    text = "\n".join(part for part in (", ".join(answer.selected), answer.text) if part)
    return WorkflowValue(text=text, data={"selected": list(answer.selected), "text": answer.text})
```

### `Retry`

```python
Retry(max_attempts: int, backoff: float = 0.0)
```

`max_attempts` is total attempts including the first (≥ 1); `backoff` is a fixed, finite, non-negative delay in seconds.

## Data and scheduling rules

### Data and output limits

Workflows are designed for task text and lightweight JSON data. Unserializable return values or values exceeding these limits fail the node or attempt rather than being silently truncated:

| Item | Limit |
| --- | --- |
| Single `WorkflowValue` message | 16 MiB UTF-8 JSON; max nesting depth 64; max 200,000 values; max 4,194,304 chars per string |
| `combine` combined inputs | 12 MiB total |
| `ctx.emit()` (per attempt) | 200 messages per rolling 1s; 10,000 total messages; 8 MiB total |
| Direct `sys.stdout` / `sys.stderr` (e.g., `print()`) | Retains the first 64 KiB (UTF-8) per attempt; excess output is truncated without failing the node or changing its return value |

### Input scheduling and output collection

A node with multiple incoming edges waits until every incoming edge resolves, then executes or skips based on the received values. Except for joins with a custom `combine`, default merge rules apply:

| Sources providing output | Behavior |
| --- | --- |
| Zero | Skip the node and successors depending solely on it |
| One | Pass through that source's `WorkflowValue` unchanged (retaining `data`) |
| Multiple | Concatenate `text` in incoming-edge declaration order with node-name headings; set `data=None` |

Default multi-source merge format:

```text
## first_node
First output

## second_node
Second output
```

Ready branches execute in parallel; each run permits up to 4 concurrent agent attempts (additional agent nodes queue for a slot). Outputs are collected in `output()` declaration order for completed nodes with values; skipped outputs are omitted.

### Timeouts and retries

A node's `timeout` caps each attempt (including time spent waiting for questions or approvals) and resets on retry. Workflow loading has a fixed 60-second limit, and conditions (outgoing edges, `switch`, `until`) and `combine` have fixed 30-second limits even when `timeout=None`.

Automatic retry depends on error type and `Retry` settings:

| Situation | Automatic retry behavior |
| --- | --- |
| Python node exception or timeout | Retried until `Retry.max_attempts` is reached |
| Non-ACP agent transient request error (network drop, rate limit, request timeout) | Retries the request within the attempt as in Chat mode; if it still fails, retries the node up to `Retry.max_attempts` |
| Non-ACP agent node reaches timeout | Retried up to `Retry.max_attempts` |
| Non-ACP agent context window exceeded | Compacts and retries once within the attempt if compaction is enabled; does not auto-retry the node if it still fails |
| External ACP agent disconnect, hang, error, or timeout | Retried up to `Retry.max_attempts`; startup failure, rejected config, refusal, or empty reply is not retried |
| Permanent errors (exhausted quota, login required, condition/combine errors, invalid/oversized return value, `ctx.ask()` in CLI, etc.) | Not retried automatically |

How retries execute:

- **Non-ACP agent nodes**: Continue from the existing conversation so completed tool calls do not rerun; an interrupted reply is regenerated. Any background shell commands started by an agent node stop when the attempt ends and are not inherited by retries (see [Commands that keep running in the background](../guides/configuration/tools.md#commands-that-keep-running-in-the-background)).
- **External ACP agent nodes**: Start a fresh session with the same input.
- **Python nodes**: Re-execute the entire function. If a loop node fails while evaluating its `until` or outgoing conditions, manual retry re-evaluates only the failed condition while preserving completed iterations.

In the TUI, a node that fails without automatic retries enters `awaiting_retry`, allowing you to inspect diagnostics and manually retry or cancel the run. The CLI does not support manual retry and terminates the run immediately.

> **Note**: Retries may repeat file writes or external requests—design side effects to be idempotent. Timeouts and cancellations do not roll back prior side effects and cannot immediately interrupt blocking synchronous Python code.

## Execution environment

By default, workflows run with the Python interpreter running iCode. To use third-party packages, declare an existing Python 3.9+ virtual environment or executable via PEP 723-style `# /// script` metadata at the top of the file:

```python
# /// script
# [tool.chrys]
# python = "../../.venv"
# ///
```

- Relative `python` paths resolve from the directory containing the workflow file (inside a workflow folder, use `".venv"` for a local venv or `"../../../.venv"` for the workspace root). Absolute executable paths (e.g., `"/opt/homebrew/bin/python3.12"`) are also accepted; iCode does not search `PATH`.
- iCode **does not install dependencies automatically**—install required packages in your target environment beforehand. `chrys.workflows` is injected at runtime.

Two optional top-level metadata fields are supported above `[tool.chrys]`:

| Field | Rules |
| --- | --- |
| `requires-python` | Python version constraint string (e.g., `">=3.10,<3.13"`); loading is refused if the selected interpreter does not match |
| `dependencies` | Array of dependency strings; when non-empty, `[tool.chrys] python` must also be set (iCode neither installs nor verifies installed versions) |

Full example:

```python
# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["requests"]
# [tool.chrys]
# python = "../../.venv"
# ///
```

## Sessions, runs, and records

Workflow sessions are separate from chat sessions and store multiple runs of the same workflow in the same workspace. Each run receives a new `run_id` and fresh input without carrying over prior conversations.

### Session settings

| Session and workflow source | Working directory rule |
| --- | --- |
| New session with no runs (built-in or global workflow) | Editable in “Run Settings” |
| New session with no runs (working directory workflow) | Fixed to the working directory where the workflow was discovered |
| Session with existing runs | Fixed; create a new session to change directory or workflow |

When a workflow includes iCode agent nodes, “Run Settings” lets you choose a workflow default model. Workflow sessions share the TUI's active approval mode; CLI runs always use `bypass`.

### Run outcomes and recovery

Reopening a session lets you inspect history or start a new run, but does not resume an interrupted run. The `outcome` field in `icode workflow run --json` reports the final status:

| `outcome` | Meaning |
| --- | --- |
| `completed` | Run completed |
| `node_failed` | A node failed |
| `loop_exhausted` | A loop exhausted iterations with `on_exhausted="fail"` |
| `cancelled` | Run cancelled (`reason="deadline_exceeded"` for overall timeout) |
| `worker_lost` | Execution process was lost |
| `storage_failed` | Failed to persist run records |
| `orphaned` | Original process terminated abnormally before finalizing |

Cancellation, retries, and reruns never automatically roll back file changes.

### View and export records

Use the run tabs in the TUI to browse past runs in a session; viewing history does not execute workflow source code. Records are stored under the [session directory](../guides/daily-use/sessions.md#find-the-session-id-and-storage-location) for inspection and export only (not resuming).

Export trajectory data (workflow sessions support JSON and Perfetto formats):

```shell
icode trajectory export --session <session-id> --format json --out workflow.json
icode trajectory export --session <session-id> --format perfetto --out workflow.perfetto.json
```

## Lifecycle hooks

Workflows invoke configured external hooks (see [Hooks reference](hooks.md)). Runs must pass startup checks (source, environment, and agent bindings) before any event below fires; individual node executions do not fire session events.

| Event | When it fires | Additional fields |
| --- | --- | --- |
| `session_start` | First run of a new workflow session (before `workflow_run_start`) | None |
| `session_restored` | First new run of a restored workflow session in the current iCode process (before `workflow_run_start`) | `restored_session_id` |
| `session_end` | When a workflow session that ran in this process is deleted, iCode exits normally, or a CLI run finishes | None |
| `workflow_run_start` | After startup checks pass, before nodes execute | `run_id`, `input_text` |
| `workflow_run_end` | After a run finishes and its outcome is finalized (including failure and cancellation) | `run_id`, `outcome`, `reason` |

Within an iCode process, a session fires `session_start` or `session_restored` only once; each run fires one `workflow_run_start` and one `workflow_run_end` (not repeated on node retry). All events include `session_kind: "workflow"`, `workflow_id`, `session_id`, `cwd`, and an empty `profile` (see [Hook base fields](hooks.md#base-fields)).

`workflow_run_start` and `workflow_run_end` are informational only: even when configured as blocking, `action: block` is ignored and `on_error: block` is treated as a warning.

## Command line

### `icode workflow list`

List available workflows using [file discovery](#file-discovery) rules without executing workflow code (`icode workflow` is equivalent):

```shell
icode workflow list [--json]
```

Text mode displays `ID`, `Source`, `Title`, and `Path` (`-` for unknown titles; custom titles come from saved trust records). `--json` outputs an object with a `workflows` array containing `id`, `source` (`builtin`/`global`/`workdir`/`plugin`), `layout` (`file`/`package`), `title`, and `path`. Warnings for skipped files go to stderr.

### `icode workflow validate`

Validate and load a workflow before running it, reporting file, line, column, and fix hints:

```shell
icode workflow validate <path> [--json]
```

`<path>` is a `.py` file or [workflow folder](#workflow-folders) relative to the current directory (need not be in a discovery location). Validation executes module-level code without running nodes, calling models, or saving trust confirmation.

Checks run in order and stop at the first failing stage:

| Stage | What it checks | Common diagnostic codes |
| --- | --- | --- |
| `resolve` | Path exists, is not a link, uses a loadable name, and folders contain a matching entry file | `path_not_found`, `path_is_link`, `path_not_workflow`, `name_ignored`, `name_reserved`, `entry_missing`, `shadowed` (warning) |
| `read` | Files are readable, entry file is UTF-8, and size/count limits are met | `source_too_large`, `package_too_large`, `source_unreadable`, `package_unreadable`, `package_link`, `source_not_utf8` |
| `metadata` | `# /// script` block syntax and fields are valid | `metadata_invalid` |
| `environment` | Selected Python interpreter exists and starts | `environment_invalid` |
| `load` | Files compile, top-level code succeeds, and `workflow` is built via `build()` | `syntax_error`, `load_error`, `sdk_validation_error`, `missing_workflow`, `load_timeout` |
| `graph` | Built graph is valid; flags risky structures | `manifest_invalid`, `loop_exit_all_conditional` (warning) |
| `bindings` | Every agent node's profile and model exist locally | `agent_profile_missing`, `model_unresolvable` |

#### Text report

Problems print as `file:line:column: error: message [code]` with source excerpts, `note:` trace lines, and `help:` suggestions. Passing workflows print a single summary line (e.g., `PASS code-review (package) · 1 node · 0 edges`); warnings do not fail validation.

```text
./.chrys/workflows/code-review/steps.py:2:10: error: NameError: name 'summarise' is not defined [load_error]
    2 | PROMPT = summarise("diff")
      |          ^~~~~~~~~
  note: imported from ./.chrys/workflows/code-review/code-review.py:3
captured output (load):
  | loading steps
FAIL code-review (package): 1 error
```

#### JSON report

`--json` writes one JSON object to stdout with these primary fields:

| Field | Type and meaning |
| --- | --- |
| `version` | Integer: report schema version (currently `1`) |
| `status` | String: `pass` or `fail` |
| `target` | Object: `path`, `layout` (`file`/`package`), `workflow_id`, `entry`, `package_dir`, `source_digest`, `files` |
| `stages` | Array of objects: each stage's `name` and `status` (`pass`/`fail`/`skipped`) |
| `diagnostics` | Array of objects: each with `severity`, `code`, `stage`, `message`, `file`, `line`, `column`, `end_line`, `end_column`, `node`, `source_line`, `notes`, `hint`, `traceback` |
| `diagnostics_truncated` | Boolean: `true` if some load problems were omitted |
| `sites_truncated` | Boolean: `true` if too many nodes prevented recording all declaration sites (graph/binding diagnostics may omit line numbers) |
| `workflow` | Object or `null`: `title`, `node_count`, `edge_count`, `outputs` once loaded |
| `output` | Object: captured load `text` and `truncated` flag |

#### Exit codes

| Exit code | Meaning |
| --- | --- |
| `0` | Pass (possibly with warnings) |
| `1` | Validation failed |
| `2` | Argument parsing error |
| `130` | Keyboard interrupt |

### `icode workflow run`

Run a workflow and print its outputs.

#### Arguments

```shell
icode workflow run <workflow-id> [--input TEXT] [-s SESSION] [--trust] [--confirm-bindings DIGEST] [--timeout SECONDS] [--json] [-q]
```

| Argument | Description |
| --- | --- |
| `<workflow-id>` | Workflow ID from `icode workflow list` |
| `--input TEXT` | Input `WorkflowValue.text` for the start node, default `""` (see [Multi-line input](#multi-line-input)) |
| `-s` / `--session` | Start a new run in an existing workflow session (does not resume prior runs); `<workflow-id>` must match the session's workflow |
| `--trust` | Confirm trust for custom source and environment (not needed for built-ins) |
| `--confirm-bindings DIGEST` | Confirm the plugin bindings shown by `--trust`. Plugins must also be enabled and authorized |
| `--timeout SECONDS` | Overall run timeout in seconds (finite positive number); unlimited by default |
| `--json` | Emit single-line JSON output |
| `-q` / `--quiet` | Suppress progress logs on stderr while keeping warnings, errors, load output, output outside nodes, and final output |
| `-h` / `--help` | Show help |

#### Multi-line input

In bash and zsh, use `$'...'` with `\n` for line breaks:

```shell
icode workflow run demo-workflow --input $'interactive: false\ndepth: deep\nhow are errors handled?'
```

In PowerShell, use `` `n `` inside double quotes (PowerShell does not interpret `$'...'`):

```powershell
icode workflow run demo-workflow --input "interactive: false`ndepth: deep`nhow are errors handled?"
```

#### Text output

Default text mode writes output nodes' `text` to stdout in declaration order (separated by blank lines) and streams node states, agent tool calls, `ctx.emit()` messages, loop iterations, and run diagnostics to stderr. `--quiet` hides progress while keeping warnings, errors, load output, output outside nodes, and final output.

#### JSON output

`--json` suppresses progress on stderr and writes errors (and startup warnings) to stderr as JSON objects. When a run result is available, it writes a single-line JSON object to stdout:

| Field | Type and meaning |
| --- | --- |
| `session_id` | String or `null`: session ID |
| `run_id` | String: run ID |
| `outcome` | String: final outcome; see [Run outcomes and recovery](#run-outcomes-and-recovery) |
| `reason` | String: outcome reason code, or `""` |
| `node_id` | String: failed node ID, or `""` |
| `error` | String: error message, or `""` |
| `duration` | Number: elapsed seconds |
| `diagnostics` | Object or `null`: captured load/non-node diagnostics (excludes per-node `print()`); may contain optional `load` (`text`, `truncated`), `native` (`text`, `dropped_bytes`), and `error` (included when collecting or reading diagnostics fails; `error` can appear alongside `load` while omitting `native`) |
| `outputs` | Array of objects: final outputs in declaration order, or `[]` |

Each entry in `outputs` contains:

| Field | Type and meaning |
| --- | --- |
| `node_id` | String: output node ID |
| `activation_id` | String: activation ID for that node execution |
| `text` | String: `WorkflowValue.text` |
| `data` | JSON value: `WorkflowValue.data` (workflow-defined structure, or `null`) |

#### Node diagnostics

Standard output and error written inside a node (such as `print()`) are not sent to CLI stderr or the result JSON `diagnostics` field. Instead, they are saved in diagnostic JSON files under `workflows/<run_id>/nodes/` in the [session directory](../guides/daily-use/sessions.md#find-the-session-id-and-storage-location), with captured text in `phases[].stdout.text`. In the TUI, you can also inspect them on the node's “Output” tab.

#### Error handling and exit codes

Text and JSON modes share the same exit codes. On failure or cancellation, text mode writes error text to stderr while JSON mode writes error JSON to stderr; argument parsing errors are written to stderr as plain text in both modes.

If failure occurs before a run result exists (for example, the workflow is missing or trust is not confirmed), stdout remains empty; if a run result was produced before failure, stdout may still contain output. Scripts should always check the exit code.

| Exit code | Meaning |
| --- | --- |
| `0` | Completed |
| `1` | Run failed, rejected, or cancelled |
| `2` | Argument parsing error |
| `124` | Workflow run timed out |
| `130` | Keyboard interrupt |
