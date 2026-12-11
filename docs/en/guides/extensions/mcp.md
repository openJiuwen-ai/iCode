# Connect MCP servers

Model Context Protocol (MCP) servers provide iCode agents with external tools, prompt templates, and usage instructions. This guide explains how to connect HTTP or STDIO MCP servers in the TUI and configure tool access, loading strategy, and context options.

Before connecting an MCP server, verify that you trust its source. A server receives tool arguments and may access local files, network services, or account data, and its prompt templates and instructions can influence agent behavior.

If you just want to expose a few Python functions as tools without running a separate server, see [Python extensions](./python-extensions.md).

## Add an MCP server configuration

Enter `/agents mcp` to open the current agent's **MCP** tab. Server configurations apply only to the selected agent.

Each server appears as a collapsible card—click its name to expand or collapse it, and click **✕** to delete it. Click **+ Add** to copy an existing configuration from another agent (the copy is independent) or choose **+ New MCP configuration…** to start a blank card.

Fill in the basic fields:

1. **Server Name**: Unique identifier within the current agent (case-insensitive).
2. **Description** (optional): Personal note about the server's purpose; not sent to the agent.

Both HTTP header values and STDIO environment variable values support dynamic placeholders:

- `{{ENV_VAR}}`: References an environment variable set before starting iCode (letters, digits, and underscores only; cannot start with a digit).
- `{{!command}}`: Uses the output of a command (for example, `Bearer {{!tokenprovider gettoken}}`). See [Get an API key from a command](../configuration/models.md#get-an-api-key-from-a-command) for command rules. HTTP servers refresh the value while running; STDIO servers read it once at startup and refresh only when restarted.

Next, complete either the HTTP or STDIO section.

### Connect over HTTP

1. Set **Transport** to `HTTP`.
2. Enter the server URL starting with `http://` or `https://`.
3. If authentication is required, add entries under **Headers**, for example:

   ```text
   Name: Authorization
   Value: Bearer {{MCP_API_TOKEN}}
   ```

4. Enable **Bypass proxy** if this server should connect directly without the system proxy.
5. Keep TLS verification enabled unless connecting to a trusted self-signed server, in which case you can enable **Skip TLS verification**.

### Connect over STDIO

1. Set **Transport** to `STDIO`.
2. In **Command**, enter the executable and any arguments. The TUI splits them into `command` and `args` in the agent YAML; when editing YAML by hand, set them separately.
3. Leave **Working Directory** blank to start the server in the [current session's working directory](../daily-use/workspaces.md) (the primary folder in a named workspace), or specify another folder (`cwd` in YAML).
4. Add any environment variables the process needs, either as literal values or with `{{ENV_VAR}}` / `{{!command}}`.

STDIO launches a local process—verify any startup command or downloaded package before running it. The process also inherits most of the environment iCode was started with (such as `PATH`, proxy settings, and terminal tokens). If a server should not see a credential, start iCode without that variable set.

#### Choose a working directory

| Value | Where the server starts |
| --- | --- |
| Blank | Current session's working directory |
| `tools/mcp` | `tools/mcp` inside the current session's working directory |
| `~/mcp-server` | `mcp-server` inside your home folder |
| Absolute path (e.g., `/opt/mcp-server` or `D:\mcp-server`) | The specified folder |

For example, if the session directory is `/work/demo`, setting **Working Directory** to `tools/mcp` and **Command** to `python server.py` runs `server.py` inside `/work/demo/tools/mcp`. Relative paths can use `..` to point outside the session directory (for example, `../shared-mcp`).

When you switch directories with `/chdir`, servers with a blank or relative working directory follow the new directory, while `~/` and absolute paths stay fixed. A relative command such as `./bin/server` is resolved from the server's working directory; a bare program name such as `python` is searched on `PATH`.

**Working Directory** supports `{{ENV_VAR}}` placeholders (for example, `{{MCP_HOME}}/weather`); a missing or empty variable causes the connection to fail. `{{!command}}` and shell syntax such as `$HOME` or `%APPDATA%` are not supported—use `~/` for your home folder.

## Import from other apps

iCode can import user-level MCP server configurations from Antigravity, ChatGPT (Codex), Claude Code, OpenCode, Pi, and ZCode:

1. Open `/agents mcp`, select the target agent, and click **Import from Other Apps**.
2. Select the servers to import and confirm. They appear at the top as disabled drafts.
3. Review each draft—especially **Working Directory** and any **⚠** notes in **Description**—click **Test** to verify the connection, check **Enabled** as needed, and click **Save**.

Keep in mind when importing:

- Only basic user-level connection fields (command, URL, working directory, environment variables, and headers) are copied. Project-level configs, permissions/approvals, OAuth settings, timeouts, and tool filters are skipped, and **Tool Name Prefix** starts blank.
- Replace `${VAR}` placeholders with `{{VAR}}`, replace Pi's `!command` with `{{!command}}` (or an environment variable / fixed value), and replace variable-based URLs with an actual `http://` or `https://` URL before testing or saving.
- If two servers share a connection and conflict, import one first, assign a **Tool Name Prefix**, save, and then import the other.

## Configure instructions, tools, and request options

These settings apply to both HTTP and STDIO servers.

### Server instructions and prompt templates

- **Include server instructions in model context (if available)**: Enabled by default for new servers. Includes the server's instructions in the model context, which can influence agent behavior.
- **Load server prompt templates as tools (if available)**: Enabled by default for new servers. Exposes the server's prompt templates as callable tools.

### Tool access

- **Available Tool Scope**: Controls which tools the agent can use: **All server tools**, **Only selected tools**, or **No tools**.

For **Only selected tools**, enter a comma-separated list of tool names. If you do not know the exact names yet, select **All server tools** first and inspect them in the connection report from [Test and save](#test-and-save).

### Tool loading

- **Loading Strategy**:
  - **Full — load all available tools**: Exposes all allowed tools at the start of a task. Best for servers with a small set of frequently used tools.
  - **On demand — load tools as needed**: Exposes only **Initially Visible Tools (optional)** at the start and lets the agent load others on demand. Best when a server offers many tools but only a few are used regularly.
- **Initially Visible Tools (optional)**: Comma-separated list of tools visible at task start when using on-demand loading (must be part of **Available Tool Scope**).

> **Note**: With certain Claude models (such as Opus 5.5, Fable 5.1, and Sonnet 5.5), on-demand loading changes the active tool set and may trigger thinking-block binding limits or extra retries. See [Claude thinking settings](../configuration/models.md#claude-thinking-settings).

### Naming and limits

- **Tool Name Prefix**: Prepends `<prefix>_` to the server's tool names (for example, prefix `github` turns `search` into `github_search`) to avoid collisions with other servers or built-in tools.
- **MCP Request Timeout (seconds)**: Maximum wait time for a single MCP request; leave blank to use the default.

## Test and save

1. **Enable or disable the server**: Keep **Enabled** checked at the bottom left to use the server, or uncheck it to keep the configuration inactive.
2. **Test the server connection**: Click **Test** at the bottom right. A successful report lists server identity, capabilities, instructions, available tools, and prompt templates (and the resolved working directory for STDIO servers).
3. **Save the configuration**: Click **Save**. For the active session's agent, changes apply to subsequent requests.

If testing or loading fails:

- **HTTP**: Check the URL, authentication headers, environment variables, proxy, and TLS settings.
- **STDIO**: Check the resolved working directory path and permissions, executable, exit code, and standard error output to confirm the command runs in that folder.
- Press **F6** to inspect iCode connection logs, and remove sensitive details before sharing diagnostics.

## Reconnect with /reload

Running `/reload` while idle attempts a fresh connection to every enabled MCP server used by the current agent and its sub-agents, handling each server independently:

- On success, iCode switches to the new connection, closes the old one, and picks up updated tools, prompt templates, and instructions on the next request. Note that reconnecting starts a new server session, which may reset remote state such as open browser pages or logins.
- On failure, iCode keeps the existing connection if the server's configuration did not change and the old connection still responds; otherwise the server becomes unavailable and its tools are removed until you fix the issue and run `/reload` again.
- Disabled or removed servers are closed and their tools removed. Saving in settings or agent dialogs does not force a reconnect for unchanged servers.

## Verify MCP tool calls

Close the agent configuration window and run a low-risk task that uses one of the server's tools (for example, a read-only search). You should see an MCP tool call card return data in the conversation. If an approval prompt appears, verify the tool name and arguments before approving (see [Configure approval modes](../configuration/approval.md)).

If the connection test passes but tools do not appear in chat, verify that the server is enabled, that the tools show up in the connection report, and that they are included in **Available Tool Scope**.
