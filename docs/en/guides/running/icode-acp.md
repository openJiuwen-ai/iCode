# Use the iCode ACP server

Editors and development tools that support the Agent Client Protocol (ACP) can connect to iCode as an agent backend. The client provides the UI while iCode communicates over stdio to run agents, execute tools, and save sessions.

Install iCode and configure at least one model before connecting. See [Getting started with iCode](../../start/getting-started.md) and [Configure models](../configuration/models.md).

## Open a remote terminal chat

Configure a model on the host and check that SSH can run `icode acp` without
an interactive login. Run this command on your own machine, replacing
`dev` and `/srv/project` with the SSH destination and the absolute path on that host.

```sh
icode remote -C /srv/project -- ssh -T -o BatchMode=yes dev icode acp
```

If the host returns an incompatible ACP protocol version, the terminal stops before creating or restoring a session.

To request a sandbox on the host, append `--sandbox` to `icode acp` after the separator. The status line shows the sandbox state reported at connection time.

Everything after `--` is a command you trust. Its standard input and output
carry ACP. The host runs tools, applies its sandbox policy, and stores the
session. The terminal sends text only. Pasting a local path sends its name,
without uploading the file. To try two processes on the same machine, use
`icode remote -C "$PWD" -- icode acp`.

Press **Enter** to send or **Shift+Enter** for a new line. **Ctrl+C** cancels the current task or copies selected text while idle. Press **Ctrl+Q** to exit.

If the host rejects a message or retry note, it returns to the editor only if the field is empty.

Type `/help` for supported commands. Leading spaces are ignored when checking
commands. Unknown commands stay local. Use `//` at the start of a message
to send a literal slash.

- `/model` switches models for this chat without changing the default. Choose again if the remote host restarts.
- `/approval` lists modes. `/approval manual` changes this session only.
- `/retry` resumes the last interrupted or failed chat turn. You can add a text note without image references.
- `/diff` lists the files changed in this chat. Select a file to load its recorded changes. If the host only supports single files, use `/diff PATH`.
- `/diff src/main.py` shows one file’s recorded changes in this chat. Use `/diff --turn 2 src/main.py` for a single turn. Enter paths with spaces without quotes. Relative paths refer to the host’s primary workspace folder. For older hosts, use the recorded absolute path. The read-only viewer omits files excluded by the host’s snapshot settings. Press Esc to return.
- `/workflows` lists workflows. `/workflow ID [input]` runs a built-in or a
  workflow already confirmed on the host.

A completed subagent card marked as not included in the reply means the main model did not receive that report.

To choose a saved chat in the remote workspace, add `--resume` before `--`.

```sh
icode remote --resume -C /srv/project -- ssh -T -o BatchMode=yes dev icode acp
```

Use the arrow keys and **Enter** to select a chat or change pages. Press **Esc** to exit without opening a session. The host must support both `session/list` and `session/load`. If you know the session ID from the status line, use `-s FULL_UUID` instead of `--resume` to open it directly. Omitting both options starts a new chat.

Messages are not resent automatically after a disconnect. If the last task’s status is unknown, check the result on the host before trying again.

File attachments, profile editing and rollback are available in the local TUI only.

## Connect to iCode

In your ACP client's "Add agent" settings, enter:

| Field | Value |
| --- | --- |
| Executable | `icode` |
| Arguments | `acp` |

This runs:

```shell
icode acp
```

If your client uses a single command field, enter `icode acp`. If the client offers **Fetch models**, enter your provider connection details to list model IDs before saving a profile (leave the API key blank for anonymous endpoints), or type a model ID manually.

Verify the connection:

1. Start or connect to iCode in the client.
2. Create a session and send a message.
3. Confirm you receive a reply from iCode.

## Configure startup options

Append any of these options after `acp`:

| Option | Default | Purpose |
| --- | --- | --- |
| `-a`, `--agent <agent>` | `Code` | Agent for new sessions (by name, display name, or ID). Restored sessions keep their saved agent. See [Configure agents](../configuration/agents.md). |
| `--approval <mode>` | `manual` | Initial approval mode for created or restored sessions: `manual`, `auto`, or `bypass`. Use `bypass` with care—it skips approval and executes tools directly. See [Configure approval modes](../configuration/approval.md). |
| `-C`, `--workdir <directory>` | None | Default working directory when the client does not supply one. Verified to exist at startup. |
| `--ask-user-timeout <seconds>` | No time limit | Maximum wait time for the client to answer an agent question. Omit or set `<= 0` for no limit. |

## Working directories and sessions

- **Working directory precedence**: Clients may supply an existing absolute path when creating or restoring a session; when both are present, the client's directory overrides `--workdir`.
- **Workspaces and sessions**: Workspace sessions use the workspace's primary folder (and expose primary and available reference folder paths in the ACP session list), while Unspecified sessions use their saved working directory. Sessions are stored in iCode's session directory (see [Find the session ID and storage location](../daily-use/sessions.md#find-the-session-id-and-storage-location)) and appear in the TUI's **Chat Sessions** window when **ACP** is checked (see [Resume an existing session](../daily-use/sessions.md#resume-an-existing-session)).
- **Client MCP servers**: Only HTTP MCP servers passed by the client are accepted (stdio and SSE are rejected), and headers are sent as-is without expanding `{{ENV_VAR}}`. Configure stdio servers in the [agent's MCP settings](../extensions/mcp.md) instead (which support stdio and Streamable HTTP; legacy SSE requires a bridge).
- **Background commands**: Shell commands moved to the background keep running across turns and stop when the client closes the session or iCode exits. See [Commands that keep running in the background](../configuration/tools.md#commands-that-keep-running-in-the-background).

## Interact through the client

- **Streaming and retries**: Replies and readable main-agent reasoning stream in real time (subagent reasoning is omitted). If a reply fails partway, partial text stays visible, and retrying continues or regenerates while keeping completed tool calls. Canceling from the client interrupts the active task.
- **Errors and subagents**: Failures report the underlying cause (for example, `Error code: 402 - Insufficient Balance`) along with error category and retry hints. Subagent failures return to the main agent unless the client supports pausing for **Retry** / **Abort**.
- **Image input**: With vision-capable models, prompts accept PNG, JPEG, GIF, or WebP images up to 32 MB each and about 35 MB total per prompt (other formats are rejected; exceeding the total limit breaks the connection). Images exceeding the configured size limit (256 KB by default) are automatically compressed before being sent to the model; see [Create a model profile](../configuration/models.md#create-a-model-profile).
- **Session management**: If your client supports it, reopen the session in the same directory. Wait for history to load before continuing. Deleting a session permanently removes iCode’s local record.

- **Questions and approvals**:
  - Agent questions require client support for the `_chrys/request_input` extension request (exposed as `chrys/request_input` in SDKs that auto-prefix underscores), bounded by `--ask-user-timeout`.
  - Approval requests wait indefinitely by default; to auto-decline unanswered requests, configure a [human approval timeout](../configuration/approval.md#set-the-human-approval-timeout).
- **Session settings and full reload**:
  - Each successful `session/set_mode` sends one `current_mode_update`, even during a turn or when selecting the same mode again. Pending approval requests still need their own response.
  - The session model picker shows only profiles with a complete configuration. You can still edit incomplete profiles in model settings.
  - Switching a session's approval mode or model in the client does not modify local iCode config; using iCode's extension requests to edit settings, agents, or model profiles writes to local config.
  - When you save a default model by its unique local display name, iCode saves the model ID. Existing settings files can still use names. The session keeps the same model across reloads and workspace changes, even if another profile takes its name.
  - If the client supports full reload, you can pick up edited settings, agent/model profiles, memory, skills, hooks, and MCP connections for the current session without restarting the server (TUI-only themes and shortcuts are unaffected). A model chosen for the session (or set via `CHRYS_MODEL_PROFILE`) is kept unless its profile was removed, in which case iCode falls back to the default; on reload failure, the session continues with its previous configuration.

## Run a workflow

Clients can discover `workflows/list`, `workflows/run` and `workflows/cancel` through the iCode extensions. Choose a workflow in the session workspace and send its `workflowId`, the chat `sessionId`, optional text `input` and an optional `timeout` in seconds. Only built-in workflows and definitions already confirmed on the host can run. The client cannot grant trust.

The workflow uses the session’s workspace and approval policy. Changing the model for this chat alone does not override the workflow’s model settings.

A workflow occupies the session until it finishes. The `chrys/workflow_event` notifications carry the chat `sessionId`, a separate `workflowSessionId` for history and a `runId`. Pass the chat ID and run ID to `workflows/cancel` to stop that run. Approvals and questions use the usual client prompts. After automatic retries are exhausted, the call returns a failure instead of waiting for manual retry. The final response includes outputs and diagnostics. Its `session_id` identifies the workflow history.

Clients can match approvals to parallel agent nodes by `invocationId`. When a node question expires or the run stops, close the question whose `requestId` matches the `input_withdrawn` workflow event.
