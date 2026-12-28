# Create and run workflows

A workflow splits a task into nodes connected by edges that define execution order and data flow. Python nodes handle deterministic logic, while agent nodes handle tasks that require a model to reason or generate content. Branches, joins, and loops compose more complex flows.

This tutorial starts with a built-in example in the TUI, then walks through six standalone Python examples. For complete API signatures and runtime rules, see the [Workflow reference](../../reference/workflows.md).

## Run the built-in workflow in the TUI

First, [configure a working model](../../start/getting-started.md#3-configure-a-model) and prepare a local working directory. The built-in example below reads files in that directory with agents to write a project overview, incurring model usage costs.

### Select a workflow

Open a terminal in your working directory and run `icode` to launch the TUI. Enter `/workflow` in the input box and select `demo-workflow` (source: `builtin`).

You can also click “APP MODE: Chat” in the upper left, switch to “Workflow”, and click “New Session” to pick a workflow.

### Explore the workflow interface

After selecting a workflow, inspect its tabs:

- **Workflow**: Displays the execution graph (nodes, edges, and states); drag with the mouse to pan when the graph exceeds the panel. Once running, click any node to inspect its input, output, progress messages, and—for agent nodes—its transcript.
- **Info**: Displays the workflow name, description, script path, execution environment, and node agent/model settings.
- **Source**: Shows the Python source code (read-only). To modify a workflow, edit its `.py` file directly.
- **Input**: Displays the input submitted for the run, with a button to copy the raw text.
- **Output**: Updates node states and progress logs in real time and shows the final output.

### Run and observe the workflow

Agent nodes use the same tool approval flow as Chat mode. Adjust “APPROVAL MODE: …” in the upper right before starting if needed, and respond to approval prompts during execution.

1. On the “Workflow” tab, click “▶ Start” and confirm the working directory and default model under “Run Settings”.
2. Optionally describe what you want to learn about the project, such as `Explain this project's entry points and main modules. Answer in English.`, or leave it blank for the default task. Click “▶ Start” to begin.

The example asks how deeply to read the project: choose `deep` for parallel analysis by multiple agents, or `quick` for a faster single-agent pass with fewer model calls.

Watch the execution graph to follow running, completed, and skipped nodes. To stop a run, click “■ Cancel” and confirm.

If an error puts a node in the “awaiting retry” state, click the node to inspect the error, resolve the issue, and click “Retry”, or cancel the entire run. Note that retrying may repeat file writes or external requests; changes already made are not automatically undone.

After drafting the project overview, the example presents it in a question dialog for review. Reply `ok` to accept or provide revision feedback. It performs at most two writing rounds before outputting the final overview; the `deep` path also includes suggested further reading.

When the run finishes, click “Result” next to “■ Cancel” to view the final output (multiple output nodes appear as separate tabs). The full record stays saved in the session; click “▶ Start” again to run with new input.

A workflow session can store multiple runs. Use the “Run 1”, “Run 2”, etc. tabs along the top to switch between runs. After restarting iCode, switch to “Workflow” mode and press `F1` to open the session list and review past workflow sessions.

## Create your first workflow

Now create your own workflow. Make sure a `.chrys/workflows/` directory exists in your working directory; save all example files below inside it.

Create `.chrys/workflows/greeting.py`:

```python
from chrys.workflows import WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder(
    "greeting",
    description="Greet the person named in the input."
)


def greet(value: WorkflowValue) -> str:
    text = value.text
    name = text.strip() or "friend"
    return f"Hello, {name}!"


hello = wf.python("hello", greet)
wf.start(hello)
wf.output(hello)
workflow = wf.build()
```

The first argument to `WorkflowBuilder` sets the title, and the optional `description` explains its purpose. Neither is passed as node input or agent instructions.

Nodes are the execution steps of a workflow. Here `greet()` receives a `WorkflowValue`, reads `value.text`, and returns a greeting. `wf.python("hello", greet)` registers it as a Python node named `hello` (pass the function itself without parentheses).

`wf.start(hello)` declares the start node and `wf.output(hello)` declares an output node. Here `hello` serves as both:

```text
Input → hello node → Workflow output
```

Finally, `wf.build()` validates and builds the workflow. **Assign the result to a module-level variable named `workflow` so iCode can load it.**

You do not need to restart iCode after saving. Click “New Session” and pick `greeting` from the workflow picker.

The first time a custom workflow loads—or whenever its source changes—the TUI asks you to review the code and confirm trust, because loading a workflow executes top-level Python code.

After confirming trust, click “▶ Start”, enter `Alex`, and run to get `Hello, Alex!` (leaving the input blank returns `Hello, friend!`).

## Use another Python environment

By default, workflows run with the Python interpreter running iCode. To use third-party packages, declare an existing interpreter or virtual environment with inline `# /// script` metadata and install dependencies beforehand. See [Workflow reference: Execution environment](../../reference/workflows.md#execution-environment). All examples in this tutorial use only the standard library.

## Pass data and ask the user

### Pass data between two nodes

Create `.chrys/workflows/fruit_list.py`:

```python
from chrys.workflows import NodeContext, WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Fruit list")


def parse_items(value: WorkflowValue) -> WorkflowValue:
    text = value.text
    items = [item.strip() for item in text.split(",") if item.strip()]
    return WorkflowValue(text=", ".join(items), data={"items": items})


def describe(value: WorkflowValue, ctx: NodeContext) -> str:
    items = value.data["items"]
    ctx.emit(f"Received {len(items)} items; preparing the list")
    return f"{len(items)} items: {value.text}"


parse = wf.python("parse", parse_items)
report = wf.python("report", describe)
wf.start(parse)
wf.chain(parse, report)
wf.output(report)
workflow = wf.build()
```

Here `parse` converts the input into a list of fruits, and `report` summarizes it:

```text
Input → parse node → report node → Workflow output
```

`wf.chain(parse, report)` connects the nodes in sequence, passing `parse`'s return value into `report`. `chain()` is shorthand for consecutive `edge()` calls—for example, `wf.chain(a, b, c)` is equivalent to `wf.edge(a, b)` followed by `wf.edge(b, c)`.

Nodes exchange data through `WorkflowValue`, which carries `text` and an optional JSON-compatible `data` field (default `None`):

- Returning a string automatically wraps it as `WorkflowValue(text=..., data=None)`.
- Returning a `WorkflowValue` passes both text and structured data downstream.

Python node functions take one or two positional arguments: `parse_items(value)` receives only the input value, while `describe(value, ctx)` also receives a `NodeContext` to emit progress messages via `ctx.emit()`.

Select `fruit_list` in the TUI, enter `apple, banana, pear`, and run. The output is:

```text
report
3 items: apple, banana, pear
```

### Wait for a user response during execution

A node can also pause to ask the user a question and continue with their answer.

Replace `describe()` and the `report = ...` registration in `fruit_list.py` (keeping the rest of the file intact):

```python
async def describe(value: WorkflowValue, ctx: NodeContext) -> str:
    title = await ctx.ask("Please give this fruit list a title.")
    items = value.data["items"]
    return f"{title}: {len(items)} items: {value.text}"


# Disable node timeout while waiting for user input.
report = wf.python("report", describe, timeout=None)
```

Save, reopen the workflow in the TUI, confirm trust, and run with `apple, banana, pear`. Enter `Shopping List` when prompted to get `Shopping List: 3 items: apple, banana, pear`.

Because `ctx.ask()` is asynchronous, define the node with `async def` and call it with `await`. Use the TUI or an [ACP client](icode-acp.md#run-a-workflow) that supports `chrys/request_input` to answer questions. Unattended CLI runs cannot answer them.

You can also pass `Question` objects to offer single- or multi-select options, or ask multiple questions in one dialog. Add `Question` to the imports at the top of the file and replace `describe()` again:

```python
async def describe(value: WorkflowValue, ctx: NodeContext) -> str:
    title, extras = await ctx.ask(
        [
            Question("Please give this fruit list a title.", header="Title"),
            Question("What else goes on the list?", header="Extras", options=["milk", "bread", "eggs"], multi_select=True),
        ]
    )
    items = value.data["items"] + list(extras.selected)
    return f"{title.text}: {len(items)} items: {', '.join(items)}"
```

Passing a list of questions returns a tuple of `Answer` objects in order, where `selected` holds chosen option labels and `text` holds typed input. Running with the same input, entering `Shopping List` on the “Title” tab, checking `milk` and `eggs` on the “Extras” tab, and submitting produces `Shopping List: 5 items: apple, banana, pear, milk, eggs`.

For full details on `Question`, `Option`, and `Answer`, see [Workflow reference: `NodeContext.ask`](../../reference/workflows.md#nodecontextask).

## Define agent nodes

### Use an iCode agent

Create `.chrys/workflows/learning_plan.py`:

```python
from chrys.workflows import WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Learning plan")


def make_prompt(value: WorkflowValue) -> str:
    text = value.text
    topic = text.strip() or "Python basics"
    return (
        f"Create a three-step learning plan for a beginner studying {topic}. "
        "Use one sentence per step. Answer in English using only this input. Do not call tools."
    )


prepare = wf.python("prepare", make_prompt)
plan = wf.agent("plan", profile="QA")
wf.start(prepare)
wf.chain(prepare, plan)
wf.output(plan)
workflow = wf.build()
```

Here `prepare` builds the prompt and `plan` invokes the `QA` agent:

```text
Input → prepare (Python) → plan (agent) → Workflow output
```

`wf.agent()` declares an agent node using an agent profile (`profile`) and an optional model override (`model`). List available profiles with:

```shell
icode agent list
icode model list
```

To bind a specific model to the node, replace the registration with an actual model profile name:

```python
plan = wf.agent("plan", profile="QA", model="My model")
```

An explicit `model` overrides the model bound to the agent profile; when omitted, the agent's bound model takes precedence, falling back to the workflow default model.

Agent nodes read only the upstream `WorkflowValue.text` as the user message (not `data`). Format any needed structured fields into `text` in an upstream Python node. The agent's reply is passed downstream in `WorkflowValue.text`.

Select `learning_plan` in the TUI, enter `Python file handling`, and run. Open `plan`'s “Transcript” tab to watch execution and check “Output” for the finished three-step plan.

#### Add node instructions

Use `instructions_suffix` to add fixed guidance or formatting rules for a single node:

```python
plan = wf.agent(
    "plan",
    profile="QA",
    instructions_suffix="Assume the learner has no programming experience. Explain unfamiliar terms briefly.",
)
```

For regular iCode agents, `instructions_suffix` is appended to the profile's `instructions` as part of the system prompt, while upstream `text` stays the user message.

### Use an ACP agent

If you have [configured an external ACP agent](../extensions/external-acp-agents.md#create-a-profile-and-test-the-connection), pass its profile name to `profile`:

```python
plan = wf.agent("plan", profile="My ACP agent")
```

Replace `My ACP agent` with an ACP profile from `icode agent list` and make sure its external executable can start.

ACP nodes default to the remote agent's own model configuration rather than the workflow default model, and append `instructions_suffix` to the user prompt sent to the remote agent.

## Set timeouts and retries

Both Python and agent nodes accept `timeout` (seconds per attempt) and `retry` (total attempts and retry interval):

| Node type | Default timeout per attempt | Default max attempts (including first) |
| --- | --- | --- |
| Python | 300 seconds | 1 (no automatic retry) |
| Agent | Unlimited | 3 |

For example, import `Retry` at the top of `learning_plan.py` and configure `plan` with a 120-second timeout, up to three attempts, and a two-second backoff:

```python
from chrys.workflows import Retry

plan = wf.agent(
    "plan",
    profile="QA",
    timeout=120,
    retry=Retry(max_attempts=3, backoff=2),
)
```

Python nodes accept the same parameters in `wf.python(...)`. Set `timeout=None` to remove the deadline—because time spent waiting for user answers or approvals counts toward `timeout`, interactive nodes typically set `timeout=None`.

Retries do not undo earlier file writes or external requests, and not every error is retried automatically. For retry eligibility, conversation continuation, and background shell cleanup, see [Workflow reference: Timeouts and retries](../../reference/workflows.md#timeouts-and-retries).

## Define conditional branches

### Select one branch with `switch()`

Create `.chrys/workflows/route_text.py`:

```python
from chrys.workflows import WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Route by length")


def normalize(value: WorkflowValue) -> str:
    text = value.text
    return text.strip()


def is_short(value: WorkflowValue) -> bool:
    return len(value.text) <= 10


def is_medium(value: WorkflowValue) -> bool:
    return len(value.text) <= 20


def short_reply(value: WorkflowValue) -> str:
    text = value.text
    return f"Short text: {text}"


def medium_reply(value: WorkflowValue) -> str:
    text = value.text
    return f"Medium text: {text}"


def long_reply(value: WorkflowValue) -> str:
    text = value.text
    return f"Long text: {len(text)} characters"


check = wf.python("check", normalize)
short = wf.python("short", short_reply)
medium = wf.python("medium", medium_reply)
long = wf.python("long", long_reply)
wf.start(check)
wf.switch(
    check,
    cases=[(is_short, short), (is_medium, medium)],
    default=long,
)
wf.output(short)
wf.output(medium)
wf.output(long)
workflow = wf.build()
```

`check` trims whitespace and routes the text to one branch based on length:

```text
                 ┌─ length ≤ 10      → short  → Output
Input → check ───┼─ 10 < length ≤ 20 → medium → Output
                 └─ length > 20      → long   → Output
```

`wf.switch(check, cases=[...], default=long)` evaluates conditions in order and picks the first branch returning `True`, falling back to `default`. Text of 10 characters or fewer satisfies both `is_short` and `is_medium`, so it always routes to `short`.

Although all three branch nodes are registered with `wf.output()`, only the executed branch produces output; skipped branches are omitted.

Select `route_text` in the TUI and test these inputs:

| Input | Final output |
| --- | --- |
| `hello` | `Short text: hello` |
| `hello workflow` | `Medium text: hello workflow` |
| `hello workflow tutorial` | `Long text: 23 characters` |

### Run multiple branches with conditional `edge()` calls

`wf.edge(src, dst, when=cond)` attaches a condition to a single edge. Because edges are evaluated independently, multiple branches can run in parallel. Replace `wf.switch(...)` in the example with:

```python
wf.edge(check, short, when=is_short)
wf.edge(check, medium, when=is_medium)
wf.edge(check, long, when=lambda value: len(value.text) > 20)
```

Save, reopen the workflow, confirm trust, and run with `hello`. Both `is_short` and `is_medium` match, so both nodes run:

```text
short
Short text: hello

medium
Medium text: hello
```

## Process in parallel and combine results

Create `.chrys/workflows/text_stats.py`:

```python
from chrys.workflows import SourceValue, WorkflowBuilder, WorkflowValue

wf = WorkflowBuilder("Text statistics")


def normalize(value: WorkflowValue) -> str:
    text = value.text
    return text.strip()


def count_chars(value: WorkflowValue) -> WorkflowValue:
    text = value.text
    return WorkflowValue(text=str(len(text)), data={"chars": len(text)})


def count_words(value: WorkflowValue) -> WorkflowValue:
    text = value.text
    count = len(text.split())
    return WorkflowValue(text=str(count), data={"words": count})


def combine_stats(sources: list[SourceValue]) -> str:
    by_node = {source.node_id: source.value.data for source in sources}
    return f"Characters: {by_node['chars']['chars']}; words: {by_node['words']['words']}"


def format_report(value: WorkflowValue) -> str:
    text = value.text
    return f"Done. {text}"


prepare = wf.python("prepare", normalize)
chars = wf.python("chars", count_chars)
words = wf.python("words", count_words)
report = wf.python("report", format_report)
wf.start(prepare)
wf.edge(prepare, chars)
wf.edge(prepare, words)
wf.join([chars, words], report, combine=combine_stats)
wf.output(report)
workflow = wf.build()
```

The execution graph is:

```text
                    ┌→ chars ─┐
Input → prepare ────┤         ├→ join:report → report → Output
                    └→ words ─┘
```

Once `prepare` finishes, `chars` and `words` run in parallel. `wf.join([chars, words], report, combine=combine_stats)` waits for all sources to finish, passes their results to `combine_stats()`, and forwards the merged result to `report`.

A combine function receives `list[SourceValue]`—use `source.node_id` to identify each branch and `source.value` to read its output—and returns a string or `WorkflowValue`.

Select `text_stats` in the TUI and run with `hello workflow`:

```text
report
Done. Characters: 14; words: 2
```

When you only need to combine text outputs (such as merging analyses from multiple agents), omit `combine`:

```python
wf.join([chars, words], report)
```

By default, iCode concatenates each source's `text` in declaration order using node names as headings (see [Workflow reference: Input scheduling and output collection](../../reference/workflows.md#input-scheduling-and-output-collection)). Save, re-confirm trust, and run again to see:

```text
report
Done. ## chars
14

## words
2
```

## Loop until a condition is met

Create `.chrys/workflows/count_up.py`:

```python
from chrys.workflows import (
    BuilderScope,
    NodeContext,
    NodeHandle,
    WorkflowBuilder,
    WorkflowValue,
)

wf = WorkflowBuilder("Count up to three")


def increment(value: WorkflowValue) -> str:
    text = value.text
    return str(int(text) + 1)


def report_value(value: WorkflowValue, ctx: NodeContext) -> WorkflowValue:
    ctx.emit(f"Current value: {value.text}")
    return value


def reached_target(value: WorkflowValue) -> bool:
    return int(value.text) >= 3


def make_body(scope: BuilderScope) -> tuple[NodeHandle, NodeHandle]:
    increment_node = scope.python("increment", increment)
    report_node = scope.python("report", report_value)
    scope.chain(increment_node, report_node)
    return increment_node, report_node


count = wf.loop(
    "count",
    body=make_body,
    until=reached_target,
    max_iterations=5,
    on_exhausted="fail",
)
wf.start(count)
wf.output(count)
workflow = wf.build()
```

`wf.loop()` wraps a group of nodes in a loop node:

| Parameter | Meaning |
| --- | --- |
| `"count"` | Loop node name |
| `body=make_body` | Callback that builds internal nodes and edges via `scope`, returning `(entry_node, exit_node)` |
| `until=reached_target` | Stop condition receiving the exit node's `WorkflowValue`; `True` ends the loop, otherwise the next iteration runs |
| `max_iterations=5` | Maximum number of iterations |
| `on_exhausted="fail"` | Behavior if the limit is reached before `until` returns `True`: `"fail"` fails the workflow; `"continue"` emits the last exit value downstream |

In iteration 1, `increment` receives the workflow input. After each iteration, `report`'s output is checked by `reached_target()`; if it returns `False` and iterations remain, that value feeds the next iteration's `increment`.

Select `count_up` in the TUI and run with `0` to see three iterations producing `1`, `2`, and `3` (final output `3`). Click nodes inside the loop to inspect each iteration. Run with `-10` to see the workflow fail after five iterations.

## Split a workflow into several files

As a workflow grows, move it into a folder of the same name to split code and resource files. Create `.chrys/workflows/greeting_kit/` with an entry file matching the folder name, `greeting_kit.py`:

```python
from pathlib import Path

from chrys.workflows import WorkflowBuilder, WorkflowValue
from phrases import greet

wf = WorkflowBuilder("greeting kit")
TEMPLATE = (Path(__file__).parent / "template.txt").read_text(encoding="utf-8")


def hello(value: WorkflowValue) -> str:
    return greet(TEMPLATE, value.text.strip() or "friend")


node = wf.python("hello", hello)
wf.start(node)
wf.output(node)
workflow = wf.build()
```

In the same folder, create `phrases.py`:

```python
def greet(template: str, name: str) -> str:
    return template.format(name=name)
```

And `template.txt`:

```text
Hello, {name}!
```

Select `greeting_kit` in the TUI, confirm trust, and run with `Alex` to get `Hello, Alex!`.

Keep these folder rules in mind:

- Import sibling modules by name (`from phrases import greet`), not with relative imports (`from .phrases import greet`).
- Load resource files relative to `__file__`; plain relative paths such as `open("template.txt")` resolve against the workspace.
- Changing any non-hidden file in the folder (excluding `__pycache__`) requires re-confirming trust.
- Deleting a workflow folder from the picker removes only its entry file and leaves other files intact.

See [Workflow reference: Workflow folders](../../reference/workflows.md#workflow-folders) for the full rules.

## Run from the command line

The CLI is suited for unattended runs: `ctx.ask()` is not supported, and tool approval is fixed to `bypass` (skipping all approval prompts).

### List, validate, and run workflows

List available workflows in the current directory, global directory, and built-ins:

```shell
icode workflow list
```

Validate a workflow file or folder before running it (prints `PASS`, or each issue with file and line; see [`icode workflow validate`](../../reference/workflows.md#icode-workflow-validate)):

```shell
icode workflow validate .chrys/workflows/greeting.py
```

Run a workflow by its ID from `icode workflow list` (replace `WORKFLOW_ID`):

```shell
icode workflow run WORKFLOW_ID --input "Input text" --trust
```

- `--input` sets the start node's `WorkflowValue.text` (defaults to `""`; initial `data` is always `None`, so JSON strings must be parsed by the workflow). For multi-line input syntax, see [Multi-line input](../../reference/workflows.md#multi-line-input).
- `--trust` confirms trust for new or modified workflows and can be omitted once trusted; see [Trust confirmation](../../reference/workflows.md#trust-confirmation).
- To inspect CLI-started runs in the TUI, open “Workflow Sessions” and check “CLI”.

### Save text results

By default, output nodes' `text` values are written to stdout in declaration order (separated by blank lines), while progress—node states, agent tool calls, and `ctx.emit()` messages—goes to stderr:

```text
• Starting workflow review…
Workflow Code review (review) · run 0b337219bb2e · session 890c8ee93562
▸ [plan] running
  [plan] → read   src/app.py
  [plan]   ✓ 0.1s
✓ [plan] completed · 4.2s
▸ [report] running
✓ [report] completed · 2.0s
✓ Workflow completed · 6.5s
```

Redirect stdout with `>` to save final outputs to a file while keeping progress visible in the terminal:

```shell
icode workflow run WORKFLOW_ID --input "Input text" > result.txt
```

Add `-q` or `--quiet` to hide progress while keeping warnings, errors, load output, output outside nodes, and final output.

### Get JSON results

Add `--json` to suppress progress logs and emit a single JSON object to stdout when the run finishes, including the outcome, output node names, and each output's `text` and `data`:

```shell
icode workflow run WORKFLOW_ID --input "Input text" --json
```

For full JSON fields and exit codes, see [Workflow reference: Command line](../../reference/workflows.md#command-line).
