# Configure tools

Built-in tools let agents read and edit files, search code, run shell commands, and more. This guide explains how to enable or disable built-in tool kinds for an agent in the TUI.

Manage [local Python extensions](../extensions/python-extensions.md) under **Tools → Local Tool Extensions**. For extensions installed with `icode plugin install`, open [Plugins](../extensions/using-plugins.md). For MCP tools, see [MCP configuration](../extensions/mcp.md).

For exact tool kind values and individual tool names used in profiles and hooks, see [Tool kinds and names](../../reference/tool-kinds-and-names.md).

## Open tool configuration

Enter `/agents tools` in the input field to open the current agent's "Tools" tab, or select another agent from the left list.

## Select built-in tools

Check the tool kinds your agent needs and click "Save" (changes to the active agent apply to subsequent requests):

| Tool kind | Available operations | When to enable |
| --- | --- | --- |
| Filesystem Read | Read files and view images (PNG, JPEG, WebP) | When analyzing files; viewing images requires a vision-capable model |
| Filesystem Write | Create, overwrite, and precisely edit files | Only when the agent needs to modify files |
| File search | Search file contents or find files by name pattern | When locating code and files |
| Web search | Search web links and summaries (uses Exa by default unless configured otherwise) | When looking up external docs or current info; queries go to an external service, so mind privacy |
| Web fetch | Fetch page text by URL | When reading search results or specific URLs |
| Shell | Run terminal commands in a subprocess | When running builds, tests, or CLI tools |
| Ask User | Ask clarifying questions or offer choices mid-task | For TUI and ACP sessions (unavailable in headless `icode run`) |
| Document Converter (PDF, Office) | Convert PDF, DOCX, PPTX, XLSX, and XLS to Markdown; extracts images from PDF/DOCX/PPTX when Filesystem Read is enabled and the model supports vision | When reading office documents or PDFs |
| Todo List | Track multi-step tasks with a live checklist | For complex tasks on main agents only |

Every agent also includes the `sleep` tool (pauses up to 3600 seconds; skippable in the TUI), so it is not listed separately. Todo List works only on main agents and should not be enabled for sub-agents or workflow nodes.

Built-in agents ship with Web search and Web fetch off by default. Before enabling them, review [Configure web tools](./web-tools.md) for request destinations, approval behavior, and network limits.

## Use the Ask User tool

The Ask User tool lets an agent ask 1 to 5 questions at once (single-select, multi-select, or free-text).

Questions open in a dialog by default. Click **Answer Inline** to switch the current prompt into the chat view, or enable **Show questions in the chat** in [Configure iCode settings](./settings.md) as the default. The wait limit is controlled by **Ask-user timeout (seconds)** in settings.

## Configure tools as needed

Follow least privilege and enable only the tool kinds an agent needs:

- Read-only analysis agents: enable "Filesystem Read" and "File search", leaving "Filesystem Write" and Shell off.
- Coding and testing agents: enable read, write, search, and Shell as needed.
- Untrusted directories: enable Shell and "Filesystem Write" with caution.

Enabling a tool only exposes the capability; operations requiring approval still follow your current approval mode (see [Configure approval modes](./approval.md)).

Filesystem, search, and Shell tools resolve relative paths and run commands in the current [working directory](../daily-use/workspaces.md) by default, though the working directory itself does not sandbox access—effective access still depends on approval rules and your OS user permissions. For large command output, the agent receives the start and end while full output is saved to the session directory when possible; very large outputs truncate the middle.

## Inspect and manage subagents

After iCode accepts a delegation, open **Subagents** in the sidebar to check the status and elapsed time of each task. Use the short IDs to distinguish similar tasks. Hover over a row for the agent alias, full ID, and task summary. Select a row or its original chat card to open **Output**. Select **Input** for the approved task and run ID. A follow-up adds a row. A retry resumes the same row.

- The current group of tool calls opens expanded while the task is running. Choose **Skip** on a sleep card to end just that sleep and let the subagent continue.
- During approval or hook confirmation, click **View subagent** beside the short ID on the lower-right border to inspect the transcript. You can also press **Ctrl+O**. Press **Esc** to return to the pending request. **Completed** means the subagent reported back. Check its transcript to see whether an operation was approved.
- Retry a paused task in its details. Choose **Stop** and confirm to end just that run. Completed edits stay in place.
- Historical runs are read-only. **Not included in reply** means the result did not reach the parent agent. If the transcript is missing, details show only the status iCode can verify.

## Commands that keep running in the background

Shell commands that exceed their time limit or leave child processes running (such as dev servers or file watchers) move to the background automatically so the agent can continue working, with access to the log path and stop controls. Up to 32 background commands can run per session, and the agent can use `sleep` to wait for them to finish.

Managing background commands in the TUI:

- **Send to background manually**: Press **Ctrl+T** while the main agent is waiting on a shell command.
- **Inspect and stop**: Open the sidebar's **Tasks** tab to see running commands, elapsed time, and live output under **Background Tasks**, stop any command, copy its output or log path, or click **Clear ended** to clean up finished items. The status bar also shows the active count.

Lifecycle:

- **Main agent**: Commands stay running across turns in TUI and ACP sessions and stop when the session ends—new session (including `/clear`), switching or deleting the session, or quitting iCode normally (the TUI prompts before stopping them). Rolling back turns with `/rollback` stops commands started in discarded turns, but `/rollback` may not restore files a command modified after moving to the background.
- **Unexpected exit**: On macOS and Linux, background commands may keep running if iCode crashes or is force-killed; the next TUI launch prompts whether to stop leftover commands, while restarting ACP automatically cleans up commands left by previous ACP sessions.
- **Sub-agents, workflows, and `icode run`**: Background commands stop automatically when the sub-agent, workflow node, or `icode run` invocation finishes.
- **Interrupts and detached daemons**: Interrupting the agent stops only the foreground command it is waiting on, not existing background commands. Programs that detach themselves (such as services started with `-d`) keep running after the session ends.
