# Tool kinds and names

iCode groups tools by purpose or source using tool kinds (`tool_kind`) and identifies each tool by its tool name (`tool_name`). For example, `filesystem.write` includes `write_file` and `edit_file`.

In the TUI, enter `/runtime` (or click the tool count on the right side of the status bar) to open "Runtime Details". The "Tools" tab lists built-in, extension, context, and sub-agent tools; the "MCP" tab lists MCP tool names by server (skill tools are not listed). An agent can only call tools that are currently loaded.

## Overview of kinds and names

"Built-in" means the kind can be enabled via `tools.builtins` in an agent profile.

| Tool kind | Built-in | Purpose or source | Tool names |
| --- | --- | --- | --- |
| `shell` | Yes | Run shell commands | Current shell name; also `git_bash` on Windows when Git Bash is detected, and `list_workspace_dirs` when the session has additional working folders |
| `filesystem.read` | Yes | Read files and view images | `read_file`, `view_image` |
| `filesystem.write` | Yes | Create, overwrite, and edit files | `write_file`, `edit_file` |
| `search` | Yes | Search file contents and filenames | `grep`, `glob` |
| `web_search` | Yes | Search the web for URLs and summaries | `web_search` |
| `web_fetch` | Yes | Read a web page by URL | `web_fetch` |
| `ask_user` | Yes | Ask the user questions during a task | `ask_user` |
| `sleep` | No; every agent has it | Wait | `sleep` |
| `doc_converter` | Yes | Convert PDF and Office documents | `convert_document` |
| `todo` | Yes | Maintain to-do items | `todo_write` |
| `sub_agent` | No | Call sub-agents | `sub_agent` |
| `mcp` | No | MCP server tools and on-demand loading controls | Determined by the MCP server and its configuration |
| `extension.<extension id>` | No; enabled with `extensions` | Tools from a [Python extension](../guides/extensions/python-extensions.md) | Determined by the extension |
| `skill` | No | Load skills, read resources, and run scripts | `load_skill`, `read_skill_resource`, `run_skill_script` |
| `context` | No | Compact and query conversation context | `compress_context`, `recall_context`, `list_compressed_contexts` |

Availability also depends on the current agent, model capabilities, and entry point. For example, `view_image` is only exposed to models with image input, and headless `icode run` omits `ask_user`.

Every agent includes `sleep` regardless of `tools.builtins`.

Built-in agents do not enable `web_search` or `web_fetch` by default. Even when enabled on an agent, either tool is omitted while its mode is `off` or if the model provider runs a server-side web tool with the same name. See [Configure web tools](../guides/configuration/web-tools.md).

## Shell tool names

The primary tool in `shell` takes the detected shell name, such as `zsh`, `bash`, `pwsh`, `powershell`, or `cmd`. On Windows, `git_bash` is also provided when Git Bash is detected.

When a session has additional working folders (workspace reference folders or extra directories from an ACP client), `list_workspace_dirs` is also provided to list those folders and flag any unavailable ones.

## Sub-agent tool names

Chat and workflow nodes with sub-agents expose one `sub_agent` tool. The previous [`tool_name`](./agent-profile.md#sub_agents) becomes the `profile` argument and defaults to the profile name. The system reminder lists available aliases, descriptions and concurrency limits. In custom instructions, replace `explore_agent(prompt="Check tests")` with `sub_agent(action="start", profile="explore_agent", prompt="Check tests")`. Existing synchronous calls still replay in saved sessions.

`start` immediately returns a `run_id`. The parent can keep working or call `sleep` in the next batch. Completion wakes `sleep` and delivers a report automatically. If the parent tries to finish while work remains active, it receives a reminder. Interrupting the parent stops its children. CLI progress goes to stderr. Only the final answer reaches stdout or the workflow node output.

Starts and follow-ups use the alias for approval and hooks. Prefer `sub_agent.<full alias>` for approval overrides, such as `sub_agent.code.review` for `code.review`. Result hooks review each child answer once before approved content reaches the parent and the audit log. The parent asks the user any questions. Children can still request tool approvals.

Use `sub_agent(action="list")` to recover IDs and see running, paused and retained follow-up tasks. A paused child still occupies a slot while the parent continues. Both concurrency limits must be positive integers. Excess starts are rejected immediately.

External ACP tasks are single-use. When a native task reports `can_follow_up=true`, pass `run_id` in place of `profile` with a new prompt. The accepted request replaces the old ID and keeps the child's history. The session keeps up to `max_total_concurrency` idle conversations, evicting the oldest first. Use `sub_agent(action="cancel", run_id=...)` to stop a run. Its receipt confirms cleanup. The report carries the outcome. Existing edits remain in place.

## Extension tool names

Each [Python extension](../guides/extensions/python-extensions.md) has its own kind `extension.<extension id>` (for example, `extension.tracker`), and defines its own tool names. Extension tools cannot collide with built-in tools, sub-agents, MCP tools, or tools from other extensions on the same agent; any collision prevents the extension from loading.

In `approval.overrides` and a hook's `match.tool_kind`, `extension.<extension id>` is valid whether or not the extension is installed.

## MCP tool names

The `mcp` kind contains tools from MCP servers. Special characters in tool names are normalized; when `tool_name_prefix` is set, names take the form `<prefix>_<tool_name>` (for example, prefix `github` with tool `search` yields `github_search`).

When configuring `approval.overrides` or a hook's `match.tool_name`, **use the actual tool name shown in the "MCP" tab of "Runtime Details"**.

When on-demand loading is enabled, iCode also exposes three control tools:

- `<prefix>_list_mcp_tools`
- `<prefix>_load_tool`
- `<prefix>_unload_tool`

Without `tool_name_prefix`, control tools use `mcp_<encoded_server_name>`, encoding each non-alphanumeric character as `-<hex>-` (for example, `my-server` yields `mcp_my-2d-server_list_mcp_tools`; long names are truncated with a hash suffix). Control tools are not listed in the "MCP" tab of "Runtime Details".
