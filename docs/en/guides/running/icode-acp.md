# Use the iCode ACP server

Editors and development tools that support the Agent Client Protocol (ACP) can connect to iCode to use iCode agents in the client. The ACP client provides the interface, while iCode communicates with it over standard input and output (stdio), runs agents, executes tools, and saves sessions.

Install iCode before connecting. Configure at least one model before sending your first message. For preparation steps, see [Getting started with iCode](../../start/getting-started.md) and [Configure models](../configuration/models.md).

## Connect to iCode

In the ACP client's "Add agent" or similar settings, enter the following:

| Field | Value |
| --- | --- |
| Executable | `icode` |
| Arguments | `acp` |

This is equivalent to the client starting:

```shell
icode acp
```

If the client provides only a single launch command field, enter the full command, `icode acp`.

If your client offers **Fetch models**, enter the provider connection details to look up model IDs before saving a model profile or starting a session. Leave the API key blank for a service that accepts anonymous requests. You can also enter a model ID manually.

After saving the configuration, verify the connection:

1. Start or connect to iCode in the client.
2. Create a session and send a message.
3. Confirm that the client displays a reply from iCode. A reply means the connection is configured successfully.

## Configure startup options

`icode acp` supports the following startup options. If the client has separate executable and arguments fields, append these options after `acp`.

| Option | Default | Purpose |
| --- | --- | --- |
| `-a`, `--agent <agent>` | `Code` | Specify the built-in or custom agent for new sessions, by name, display name, or ID. Restored sessions keep the agent they were saved with. To create a custom agent, see [Configure agents](../configuration/agents.md). |
| `--approval <mode>` | `manual` | Set the initial approval mode for every session this ACP server creates or restores: `manual`, `auto`, or `bypass`. The `bypass` approval mode skips approval and executes tool calls directly; use it with care. For the rules of each mode, see [Configure approval modes](../configuration/approval.md). |
| `-C`, `--workdir <directory>` | None | Provide a default working directory for sessions where the client does not send one. |
| `--ask-user-timeout <seconds>` | No time limit | Limit how long to wait for the client to answer an agent's question. Omit this option or set it to `0` or a negative value to wait without a time limit. |

## Working directories and sessions

You can find and open a workspace’s sessions through any path that points to its primary folder, including a case alias on a case-insensitive volume. iCode uses the path saved in the workspace for the session.

When creating or restoring a session, the client can pass the session’s working directory to iCode. The directory supplied by the client must be an existing absolute path. If the client does not provide a working directory, iCode uses the directory specified by `--workdir <working-directory>`. If both are provided, the client's working directory takes precedence.

The client can also pass its own MCP servers. Only HTTP servers are accepted: a stdio or SSE server is refused and the session is not created. Client headers are used exactly as sent, without expanding `{{ENV_VAR}}` placeholders. To use a stdio server, configure it in the agent's MCP settings instead; see [Connect MCP servers](../extensions/mcp.md). Those settings accept stdio and Streamable HTTP only, so a server that offers just the legacy SSE transport needs a Streamable HTTP endpoint, or a bridge that converts it.

iCode checks `--workdir` at startup. The specified directory must exist even if the client will later provide a working directory; otherwise, iCode cannot start.

Session data is saved in iCode's session storage directory. To find the actual location, see [Find the session ID and storage location](../daily-use/sessions.md#find-the-session-id-and-storage-location).

For sessions without a workspace, listing and deletion use the last saved working directory. Opening an already active session and viewing its history use its current directory. For workspace sessions, all four operations use the workspace's primary folder, as installed for an active session or as registered for a closed one.

For workspace sessions, the ACP session list shows the physical paths of the primary folder and available reference folders. The client can reuse those paths to open the session.

Sessions used through an ACP client also appear in the TUI's "Chat Sessions" window once you check "ACP" there. See [Resume an existing session](../daily-use/sessions.md#resume-an-existing-session).

Shell commands that the agent moved to the background keep running across turns, and stop when the client closes the session or iCode exits. See [Commands that keep running in the background](../configuration/tools.md#commands-that-keep-running-in-the-background).

## Branch to a new chat

While a chat is idle, an ACP client can create an independent conversation from its history. A client that supports fork cursors can also branch through a completed reply when iCode offers that position. The new conversation has its own ID and continues in the same working directory.

## Interact through the client

iCode sends agent replies and tool call status to the client. A reply reaches the client as the model writes it. When the model service returns the model's reasoning as readable text, iCode sends it as the agent's thoughts, also when it replays a restored session; reasoning of sub-agents is not sent. If a reply fails partway, the client keeps the part it already showed, and the error follows. When you retry, iCode first tells the client to remove the part of the reply that was cut off, and tool calls stay. A retry with a message goes on from that message; one without writes the reply again. When the client cancels a task, iCode interrupts the current task.

When a task fails, the error the client shows is the cause itself, such as `Error code: 402 - Insufficient Balance` when the model service account is out of credit, not a generic "Internal error". A client that reads iCode's error details can also tell you what kind of failure it is (for example, no credit left, a wrong API key or rate limiting) and whether trying again may help. When a sub-agent fails, the task goes on: the agent receives the error and decides what to do next. Only a client that can show the failure and let you click "Retry" or "Abort" pauses the sub-agent until you choose, as the TUI does.

If the current model supports image input, a prompt can include images in PNG, JPEG, GIF, or WebP format, up to 32 MB each. Together, the images in one prompt must stay under about 35 MB: the whole prompt is read as one message of at most 50 MB, and an image takes about a third more there than its file. A larger prompt breaks the connection. A prompt with an image in another format is rejected, and the client receives an error. An image larger than the image size limit, 256 KB by default, is compressed before it is sent to the model, as described in [Create a model profile](../configuration/models.md#create-a-model-profile). When the client restores a session, the images you sent with your prompts are shown again too, as the model now receives them: an image larger than the image size limit is shown compressed. After you lower the limit, earlier images are compressed again at the next turn or retry, and are then shown at the new size.

If the client supports session management, a closed session can still be restored in the same working directory. Deleting a session removes the session record saved by iCode, and the session can no longer be restored in iCode.

To use the question feature through an ACP client, the client must support iCode's `_chrys/request_input` extension request (shown as `chrys/request_input` in ACP SDKs that add the underscore prefix automatically). iCode uses this request to send the agent's questions to the client and receive the user's answers; a client that does not support it cannot complete tasks that require user answers. Use `--ask-user-timeout` to limit how long iCode waits for an answer.

When a tool call from the main agent needs approval, the approval request refers to the tool call the client is already showing, so the client can show the approval on that tool call.

Approval requests sent to the client wait without a time limit by default. To decline requests that stay unanswered, set a human approval timeout; see [Set the human approval timeout](../configuration/approval.md#set-the-human-approval-timeout).

If the client supports switching approval modes or models, it can change the corresponding settings for the current session. These switches, like the initial mode set with `--approval`, are not written to iCode's local configuration. If the client uses iCode's extension requests to change settings or agent and model profiles, however, those changes are written to iCode's local configuration. The next time the ACP server starts, the initial approval mode still comes only from `--approval`; other initial settings are determined by the local configuration and the startup arguments for that launch. Model profiles and available agents remain managed through iCode's local configuration.

If the client offers a full reload, you can pick up edited files without restarting the server: iCode rereads settings, agent and model profiles, memory, skills and hooks for the current session and reconnects its MCP servers. Unless you chose a model for this session or started the server with `CHRYS_MODEL_PROFILE` set, it then uses the model from the settings file; if the model you chose for the session was removed, the session switches to its default model and the reload says so. Sessions started afterwards use the settings file's model too, unless the client has set the server's default model, which sessions without a model of their own follow. Other open sessions keep their own model and connections. If one of them uses a model whose file you removed, its next settings, workspace or agent change may switch it to another model or leave it with none, until you choose one for it or run a full reload in it. New sessions still start with the agent and approval mode the server was launched with, and themes and prompt shortcuts belong to the TUI, so a full reload doesn't change them. If the session's agent file was removed, the session switches to the default agent and the reload says so. If the reload fails, the session keeps running with what it had.
