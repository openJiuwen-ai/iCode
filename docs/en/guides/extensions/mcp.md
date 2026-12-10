# Connect MCP servers

Model Context Protocol (MCP) servers can provide iCode agents with external tools, prompt templates, and usage instructions. This guide explains how to connect HTTP or STDIO MCP servers in the terminal user interface (TUI), configure which tools are available, and control whether prompt templates are loaded and server instructions are included in the model context.

Before connecting an MCP server, confirm that its source is trustworthy. The server may receive tool call arguments and access local files, network services, or account data. Its prompt templates and usage instructions may also affect the agent's behavior.

To give agents tools written as a few Python functions, without running a server, see [Python extensions](./python-extensions.md).

## Add an MCP server configuration

Enter `/agents mcp` in the input field to open the current agent's "MCP" tab. Added server configurations apply only to the current agent; they are not automatically applied to other agents.

Each server has its own card. Saved servers are collapsed and show only their name; click the name to expand or collapse a card. If saving finds a problem, the card with the problem expands. To delete a server, click "✕" on its card and confirm.

Click "+ Add" to reuse an MCP configuration from another agent. When configurations are available, a picker shows their names, source agents, and the executable name or URL host. Select one to copy its complete settings into an expanded card at the top of the list. The copy is independent: later edits or deletion in either agent do not change the other. Disabled configurations stay disabled when copied. The picker uses the latest drafts in the open agent configuration window, including edits you have not saved yet.

Equivalent configurations from several agents appear once with all their sources. Configurations with the same name but different settings appear separately. Selectable configurations appear first, followed by grayed-out configurations; each group is sorted by name. Grayed-out items explain why they cannot be added: the current agent already has that name, or uses the same connection and tool name prefix with overlapping allowed tools. Disabled configurations are included in this check.

The picker does not connect to servers. If loading the agent reports a tool name conflict, follow the error guidance to adjust the affected servers' tool name prefixes or exclude overlapping tools. Testing one server successfully does not rule out conflicts with other servers.

To configure a new server, select "+ New MCP configuration…". If no valid configurations are available from other agents, "+ Add" creates a blank card directly. Invalid source configurations are omitted. Canceling the picker leaves your configuration unchanged. Both copied and new configurations take effect through the configuration page's existing Save flow.

In a new card, fill in the following fields:

1. Enter a "Server Name". This name identifies the server in the current agent's MCP configuration. Server names must be unique within an agent's MCP configuration, and are case-insensitive.
2. Optionally enter a "Description" to note the server's purpose. This description is not provided to the agent as server instructions.

HTTP header values and STDIO environment variable values can both use `{{ENV_VAR}}` to reference environment variables set before starting iCode. Variable names can contain only letters, digits, and underscores, and cannot start with a digit.

Both can also use what a command prints, with `{{!command}}`, such as `Bearer {{!tokenprovider gettoken}}`. See [Get an API key from a command](../configuration/models.md#get-an-api-key-from-a-command) for what the command has to do. An HTTP server gets a new value while iCode runs. An STDIO server keeps the value it started with, and gets a new one only when iCode starts it again. If the command fails the first time, the server fails to connect.

When editing YAML by hand, numeric header and environment variable values are read as text. Write `timeout` as a positive integer without quotes; invalid values must be corrected before saving.

Next, complete the HTTP or STDIO settings according to the server's connection method.

### Connect over HTTP

1. Set "Transport" to `HTTP`.
2. Enter the server URL. The URL must begin with `http://` or `https://`.
3. If the server requires authentication, add names and values under "Headers". Use `{{ENV_VAR}}` to reference environment variables set before starting iCode, for example:

   ```text
   Name: Authorization
   Value: Bearer {{MCP_API_TOKEN}}
   ```

4. If the current network requires this server to connect without using the system proxy, enable "Bypass proxy".
5. Keeping TLS certificate verification enabled is recommended. To connect to a self-signed server you have confirmed is trustworthy, you can enable "Skip TLS verification". When enabled, iCode does not verify the HTTPS server certificate and cannot confirm that it is connecting to the intended server.

HTTP redirects must keep the request method and stay on the same origin (scheme, host, and port); an HTTP-to-HTTPS upgrade on the same host using default ports is also allowed. For POST requests, this permits `307` and `308` redirects, such as adding a trailing slash. If a redirect changes the host or port, downgrades HTTPS to HTTP, or changes a POST into a GET, the connection fails. Configure the intended final server URL directly in that case.

### Connect over STDIO

1. Set "Transport" to `STDIO`.
2. In "Command", enter the program name or path used to start the server, along with any required arguments. The TUI splits this line and saves it into the `command` and `args` fields in the agent YAML. When editing YAML by hand, put the executable in `command` and each argument in `args` as a separate item. On Windows, if `command` is `python` or `python3`, iCode skips the placeholder that only offers Python from the Microsoft Store and runs the next program of that name on `PATH`. python.org's traditional installer adds no `python3`, and puts `python` on `PATH` only if you choose that when installing: otherwise write the full path of its `python.exe`.
3. Leave "Working Directory" blank to start the server in the [current session's working directory](../daily-use/workspaces.md), which is the primary folder in a named workspace. If the server needs to start in another folder to find its scripts or configuration, enter that folder here (`cwd` in the agent YAML).
4. Add any environment variables the process needs. Enter values directly or use `{{ENV_VAR}}` to reference environment variables set before starting iCode.

An STDIO connection starts the specified program on the local machine. If the startup command downloads or runs third-party packages or scripts, confirm that their sources are trustworthy and review the relevant content first.

The program also receives most of the environment variables iCode was started with, such as `PATH`, proxy settings and any tokens set in that terminal. If a server must not see a credential, start iCode without that variable.

#### Choose a working directory

iCode ignores leading and trailing whitespace in this field, including in YAML. A value containing only whitespace is treated as blank.

| What you enter | Where the server starts |
| --- | --- |
| Blank | The current session's working directory |
| `tools/mcp` | The `tools/mcp` folder inside the session's working directory |
| `~/mcp-server` | The `mcp-server` folder inside your home folder |
| An absolute path, such as `/opt/mcp-server` or `D:\mcp-server` | The specified folder |

For example, with the session's working directory at `/work/demo`, set the server's "Working Directory" to `tools/mcp` and "Command" to `python server.py` to run `/work/demo/tools/mcp/server.py` from `/work/demo/tools/mcp`. That folder and script must already exist, and `python` must be available on `PATH`.

Relative paths can use `..` to point outside the session's working directory, for example `../shared-mcp`.

After you change the session's working directory with `/chdir`, a blank Working Directory setting uses the new directory, and relative paths start from it. For example, if you enter `tools/mcp` and switch from working directory A to working directory B, the server uses working directory B's `tools/mcp` folder. Locations specified with `~/` or an absolute path stay the same.

If the command is a relative path such as `./bin/server`, iCode looks for the program in the server's working directory. If you enter only a program name such as `python`, iCode searches `PATH`.

On Windows, include the slash after a drive letter in both Working Directory and the command: write `D:\server` and `D:\server\server.exe`, not `D:server` or `D:server\server.exe`.

Working Directory can use `{{ENV_VAR}}` to reference environment variables set before starting iCode, for example `{{MCP_HOME}}/weather`. A missing or empty variable fails that server's connection. `{{!command}}` and shell syntaxes such as `$HOME` or `%APPDATA%` are not supported; use `~/` for your home folder.

## Import from other apps

1. Open `/agents mcp`, choose an agent, and click **Import from Other Apps**.
2. Expand a server card to review its settings and look for **⚠** notes in **Description**. A server marked **Can't import** explains why in **Notes**. Select the servers to import, click **Import**, and confirm. The new cards open at the top of the list as drafts with **Enabled** unchecked.
3. Review each draft and its source file in **Description**. Click **Test** to check the connection, check **Enabled** for any server the agent should use, then click **Save**. Drafts are not kept until you save: closing the window discards them.

Import copies basic user-level connection settings such as commands, URLs, working directories, environment variables, and headers. Project-level configurations, source permissions and approvals, OAuth settings, timeouts, and tool filters are skipped. **Tool Name Prefix** starts blank.

Before clicking **Test**, check the server's **Working Directory** if one was imported. Relative paths start at the current session directory. A blank field uses the session directory.

Follow the notes in **Description** to fix unsupported references. Use `{{VAR}}` in fields that accept environment variables, and make sure any referenced variable is set and non-empty in iCode's environment. Enter an actual HTTP or HTTPS address before saving or testing if the imported URL uses a variable.

A server that can't be selected shows why next to its name:

- **Already added**: the agent already has this server with the same settings.
- **Name in use**: the agent already has a server with this name but different settings.
- **Connection in use**: the agent already has another server using the same command and arguments or URL (with the same **Tool Name Prefix**).
- **Duplicate**: a server you already selected, possibly from another app, has the same name or the same connection. Only one of them can be imported.

Hover over **Connection in use** or **Duplicate** to see which server it conflicts with. To keep both servers of a connection conflict, import one, set its **Tool Name Prefix** and click **Save**, then open the import window again for the other.

| App | User configuration file | Notes |
| --- | --- | --- |
| Antigravity | `~/.gemini/config/mcp_config.json` | Workspace and plugin configurations are skipped. Change `${VAR}` references to `{{VAR}}` if you want iCode to expand environment variables. |
| ChatGPT (Codex) | `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) | Project `.codex/config.toml` files are skipped. |
| Claude Code | `~/.claude/.config.json` (if non-empty) or `~/.claude.json`; with `$CLAUDE_CONFIG_DIR`, `$CLAUDE_CONFIG_DIR/.config.json` (if non-empty) or `$CLAUDE_CONFIG_DIR/.claude.json` | Reads user-scope servers (`claude mcp add -s user`); local and project scopes are skipped. |
| OpenCode | `~/.config/opencode/` or `$XDG_CONFIG_HOME/opencode/` (`config.json`, `opencode.json`, `opencode.jsonc`), followed by `$OPENCODE_CONFIG` if set, then `$OPENCODE_CONFIG_DIR` (`opencode.json`, `opencode.jsonc`) if set | When multiple files define the same server name, the later file takes precedence. |
| Pi | `~/.pi/agent/mcp.json` (or `$PI_CODING_AGENT_DIR/mcp.json`) | Pi's `!command` values are kept with a warning. Replace them with `{{!command}}`, an environment variable, or a fixed value. |
| ZCode | `~/.zcode/cli/config.json` (`mcp.servers`) | Workspace `.zcode` configurations and `~/.agents/mcp.json` are skipped. Change `${VAR}` references to `{{VAR}}` if you want iCode to expand environment variables. |

## Configure instructions, tools, and request options

The following settings apply to both HTTP and STDIO servers.

### Server instructions and prompt templates

- **Include server instructions in model context (if available)**: Enabled by default for new configurations. When enabled, server instructions are included in the model context and may affect the agent's behavior.
- **Load server prompt templates as tools (if available)**: Enabled by default for new configurations. When enabled, prompt templates provided by the server are added to the model's tool list as callable tools.

### Tool access

- **Available Tool Scope**: Controls which server tools the agent may use. Choose "All server tools", "Only selected tools", or "No tools".

When selecting "Only selected tools", enter a list of tool names separated by `,`. If you do not yet know which tool names the server provides, select "All server tools" first, then follow the steps in [Test and save](#test-and-save) to view the tool names in the connection report.

### Tool loading

- **Loading Strategy**: Controls when tools become available to the agent. With "Full — load all available tools", every tool within "Available Tool Scope" is available at the start of a task. With "On demand — load tools as needed", only the tools in "Initially Visible Tools (optional)" are available at the start, and the agent can load other tools within "Available Tool Scope" as needed. If a server provides many tools but only a few are used regularly, on-demand loading can reduce the tool information sent to the model at the start of a task.
- **Initially Visible Tools (optional)**: With "On demand — load tools as needed", enter an optional list of tool names separated by `,`. These tools must be included in "Available Tool Scope".

For example:

- If a server provides only `search` and `read_file`, and both are used frequently, choose "Full — load all available tools".
- If a server provides dozens of tools but you usually need only `search` and `read_file`, choose "On demand — load tools as needed" and enter these two tools in "Initially Visible Tools (optional)".

With Claude Opus 5.5, Fable 5.1 and Sonnet 5.5, on-demand loading has a cost. These models tie the thinking they return to the conversation before it, including the tools available to the agent at that point. When the agent loads or unloads a tool, or the next task starts again with only the initially visible tools, that changes, and the model service may leave the earlier thinking out or refuse to read it back. If the service refuses, iCode sends the request once more without the earlier thinking, which costs one extra request. Whether the service leaves the thinking out or iCode resends without it, the model no longer sees that earlier reasoning. With `thinking_block_binding: error`, iCode reports the refusal instead of resending. For the settings involved, see [Claude thinking settings](../configuration/models.md#claude-thinking-settings).

### Naming and limits

- **Tool Name Prefix**: Adds a prefix to this server's tool names, joining the prefix and original name with `_`. For example, the prefix `github` displays the tool `search` as `github_search`. Use a prefix to avoid conflicts when different servers or built-in tools share the same tool name.
- **MCP Request Timeout (seconds)**: Limits how long a single MCP request can wait. Leave blank to use the default shown in the interface.

## Test and save

1. **Enable or disable the server**: To enable an MCP server, keep "Enabled" checked at the bottom left of its configuration card. To keep the configuration but temporarily disable the server, uncheck it. A disabled server does not provide tools, prompt templates, or usage instructions to the agent.
2. **Test the server connection**: Click "Test" at the bottom right of the server configuration card. iCode attempts to connect and displays the server's identity, advertised capabilities, and usage instructions in a connection report, along with the tools and prompt templates available under the current configuration.
3. **Save the configuration**: Click "Save". If you are editing the agent used by the current session, the saved MCP configuration applies to subsequent requests.

For STDIO servers, a successful report shows **Working directory** below the connection command—the expanded folder path passed to the server process (or the current session's working directory if **Working Directory** is blank), so you can verify it matches the intended folder.

If the test fails:

- For HTTP servers, check the URL, authentication headers, environment variables, and proxy and TLS settings.
- For an STDIO working directory error, check that the path after `Working directory:` is an existing folder you can enter. If the field is blank, check the current session's working directory. Correct the path or permissions and retry.
- For other STDIO connection errors, inspect the executable, process exit code, and standard error output when shown. Check the command, arguments, and environment variables, and confirm that the command runs in the indicated working directory.

When an MCP server fails while loading an agent, press **F6** to view iCode connection logs. The automatic connection warning displays the error summary and may also include the STDIO working-directory path, process exit code, the size of captured standard error in characters, and the count of non-JSON startup lines. You can also use the "Test" button on the server configuration card to view a limited preview of server output from that test. For complete logs, consult the server documentation, and remove sensitive information before sharing diagnostics.

## Reconnect with /reload

While an agent and its local sub-agents load, matching MCP configurations share one connection attempt, including a failed attempt. The loading dialog names the sub-agent and MCP server being prepared. A failed server is not retried for each sub-agent during that load; fix the server and use `/reload` to try again. Server names and connection settings must match to share an attempt; the same address alone is not sufficient.

`/reload` tries a new connection to each enabled MCP server of the current agent and its sub-agents, while the existing connections stay open. The next request uses the tools, prompt templates, and usage instructions each server now reports. Every server has its own result, so a failure on one doesn't affect the others:

| The new connection | What happens | In the summary |
| --- | --- | --- |
| Succeeds | iCode switches to it and closes the old connection | Nothing for this server |
| Fails, the server's configuration is unchanged, and the old connection still responds | iCode keeps using the old connection | `reconnect failed, using the existing connection`, with the reason |
| Fails, and the configuration changed, for example the address, a token, or "Available Tool Scope" | The server is unavailable, even if the old connection still works, so nothing keeps the old token's or scope's access | `is unavailable`, with the reason |
| Fails, and the old connection doesn't respond or there was none | The server is unavailable | `is unavailable`, with the reason |

The reason names only the kind of failure, such as a refused connection or rejected credentials. It never repeats what the server said, because that text can hold a credential; the server's own logs have the details.

An unavailable server's tools are removed from the agent; fix the problem and run `/reload` again. A server you removed or disabled loses its tools and its connection closes, with no reconnect attempt.

Two results are normal:

- A successful reconnect starts a new session on the server, so remote state such as an open browser page or a login can be reset.
- A STDIO server that holds a port or file exclusively may not be able to start beside its old instance, so every reconnect can fail. While the configuration is unchanged and the old connection responds, the summary keeps saying that iCode is using the existing connection.

Saving in the settings or agent dialogs doesn't force a reconnect: a server whose configuration didn't change keeps its connection.

## Verify MCP tool calls

Close the agent configuration window and submit a low-risk task that needs one of the server's tools. For example, if the server provides a read-only search tool, ask the agent to search for a specific piece of data.

The conversation should show the corresponding MCP tool call card and return data from the server. If an "Approval Required" dialog appears, check the tool name and arguments before deciding whether to approve. For approval modes, see [Configure approval modes](../configuration/approval.md).

If a tool returns an image, audio clip, or file that iCode can't decode, the agent receives a short note in place of that item, along with the rest of the result. A link the tool returns reaches the agent as text (its name, address, and description).

If the connection test succeeds but tools are unavailable in the conversation, check that the server is enabled, that the tools appear in the connection report, and that they are included in "Available Tool Scope".
