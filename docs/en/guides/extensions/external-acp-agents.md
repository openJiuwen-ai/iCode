# Configure external ACP agents

This guide explains how to connect an external agent that supports ACP (Agent Client Protocol) in the TUI and add it as a sub-agent.

**External ACP agents can be used as sub-agents or workflow nodes, not as the main chat agent.** You do not need to start a server in advance: when testing or invoking the agent, iCode automatically spawns the configured process over stdio, exchanges approval requests, progress, and results over ACP, and terminates the process when the call finishes.

## Prepare the external agent

Before configuring an external agent, make sure it:

- Is installed locally and can start an ACP server over stdio using an executable and arguments.
- Is authenticated already, or has the required authentication environment variables ready.

Check the agent's documentation for its startup command, authentication requirements, and any optional session modes, models, or config options (optional settings can also be filled in after the first connection test).

## Create a profile and test the connection

### Create an external ACP agent profile

1. Open **Agent Configuration**, click **New**, and fill in the name, display name, and description.
2. Change **Agent Type** to **External ACP** (iCode automatically enables **Sub-Agent only**).
3. Open the **ACP Settings** tab and enter **Executable** and **Arguments** separately. For example, for `example-agent acp --model example-model`, enter `example-agent` as the executable and add `acp`, `--model`, and `example-model` as separate arguments—do not put the entire command in **Executable**.
4. Add any environment variables required for authentication (external agents do not inherit iCode's environment; see [Use environment variables](#use-environment-variables)).
5. Leave **Session Mode**, **Model ID**, and **Config Options** blank for now, then click **Test**.

> **Note**: Changing an existing custom agent's **Agent Type** from **Built-in** to **External ACP** clears all settings except basic info (name, display name, description). Create a new profile if you want to keep the original configuration.

### Test the connection

Clicking **Test** starts a temporary process to verify that an ACP session can be established (without running a task), then closes it. A successful report lists identity, capabilities, modes, models, configuration options, and authentication methods; blank or undeclared sections do not indicate a connection failure.

If the test fails, check:

- Whether the error message or standard error output mentions missing dependencies, invalid arguments, or authentication errors.
- Whether the executable and arguments are correct.
- Whether authentication credentials and environment variables are valid.
- Whether the configured working directory exists and is accessible.

### Example: Configure iCode as an external ACP agent

iCode can serve ACP over stdio itself:

- **Executable**: `icode`
- **Arguments**: `acp`

This runs `icode acp`, exposing the `Code` agent with `manual` approval mode by default. See [Use the iCode ACP server](../running/icode-acp.md) for more options.

## Use environment variables

External agents do not inherit iCode's environment. They start with only essential OS variables (such as `PATH` and `HOME`) plus variables explicitly configured on the profile—add API keys or proxy variables like `HTTPS_PROXY` here.

Executable, arguments, environment variable values, and working directory support `{{ENV_VAR}}` placeholders referencing variables in iCode's environment (letters, digits, and underscores only; cannot start with a digit), such as `{{EXTERNAL_AGENT_API_KEY}}`. Variables are resolved on save, test, and launch; a missing or empty variable causes saving, testing, or invocation to fail.

Arguments and environment variable values also support `{{!command}}` (for example, `{{!tokenprovider gettoken}}`); see [Get an API key from a command](../configuration/models.md#get-an-api-key-from-a-command). The command runs once on each launch and its value stays fixed while the agent runs (`{{!command}}` is not supported in executable or working directory).

> **Security notice**: Other local users may be able to view a running process's command-line arguments. Pass secrets via environment variables whenever the external agent supports them.

## Set the working directory

Leave **Working Directory** blank to use the current session's working directory, or provide an absolute path or a path relative to the session's working directory.

By default, the working directory must stay inside the session's primary or additional working directories. Enable **Allow any working directory** to relax this check. This option only relaxes path validation and does not change filesystem permissions—verify the agent is trustworthy and check for sensitive files before enabling it.

## Adjust the external agent's configuration

After a successful test, use the IDs shown in the report to refine optional settings (leave blank to use the agent's defaults, and re-test after edits):

- **Session Mode**: Mode ID from the test report.
- **Model ID**: Model for the external agent (does not affect the main agent's model).
- **Config Options**: Option IDs and values from the test report.

By default, testing fails if the external agent does not support the chosen session mode or config options; enable **Best effort mode and config options** if you want unsupported options to be ignored instead. If the external agent does not support the specified **Model ID**, iCode falls back to its default model (other model-switching errors still fail the connection).

## Set the result and timeouts

**Result** controls what is returned to the main agent:

- **Last message segment**: Returns only the final reply segment (suitable for most tasks).
- **Full transcript**: Returns all message segments emitted during the call.

**Handshake Timeout (seconds)** limits how long iCode waits for process startup and ACP initialization. **Idle Timeout (seconds; 0 disables)** limits inactivity during an invocation (`0` disables it). The **Test** button waits at most 15 seconds, so a slow-starting agent may time out during testing while still working when invoked.

## Add the external ACP agent to the main agent

Save the profile and follow [Configure sub-agents for an agent](../configuration/agents.md#configure-sub-agents-for-an-agent) to attach it to your main agent. External ACP agents appear with an `(ACP)` suffix in the **Profile** dropdown.
