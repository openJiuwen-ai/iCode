# Configure agents

Agent profiles define an agent's name, system instructions, model binding, available tools, and sub-agents. This guide explains how to create, clone, edit, switch, and delete agent profiles in the TUI, and how to configure models and sub-agents.

## Open the agent configuration window

Open the **Agent Configuration** window in any of these ways:

- Press **F2**.
- Click `f2 Agents` at the bottom of the interface.
- Enter `/agents` in the input field and press **Space** or **Enter** to pick a tab.

The list on the left shows existing agent profiles; tabs on the right display the selected agent's settings. You can also jump directly to a tab with `/agents <tab>`:

| Command | Tab opened |
| --- | --- |
| `/agents basic` | Basic |
| `/agents instructions` | Instructions |
| `/agents tools` | Tools |
| `/agents plugins` | Plugins |
| `/agents sub-agents` | Sub-Agents |
| `/agents skills` | Skills |
| `/agents mcp` | MCP |
| `/agents memory` | Memory |
| `/agents compaction` | Compaction |

While a task is running, the window opens in read-only mode. Wait for the task to finish before making changes.

## Manage agent profiles

All new, cloned, and edited profiles take effect only after you click **Save**; closing the window discards unsaved changes. Edits to the active agent apply to subsequent requests.

### Create an agent profile

These steps create a **Built-in** agent. To connect an external program as a sub-agent, see [Configure external ACP agents](../extensions/external-acp-agents.md).

1. Click **New**.
2. Fill in the **Basic** tab:
   - **Name**, **Display Name**, and **Description** (all required). **Name** must start with an ASCII letter or digit, contain only letters, digits, `-`, and `_`, and be unique (case-insensitive). **Display Name** appears in the UI.
   - **Sub-Agent only**: Check if the agent should only be called by other agents (see [Main agents and sub-agents](#main-agents-and-sub-agents)).
   - **Model**: Uses the active model profile by default; see [Set the model an agent uses](#set-the-model-an-agent-uses) to bind a fixed model.
3. Enter non-empty system instructions on the **Instructions** tab.
4. Configure additional tabs as needed:
   - **Tools**: Enable built-in tools and [Local Tool Extensions](../extensions/python-extensions.md) (see [Configure tools](./tools.md)).
   - **Sub-Agents**: Add sub-agents this agent can delegate to (see [Configure sub-agents for an agent](#configure-sub-agents-for-an-agent)).
   - **Skills**: Choose where to load skills from (see [Install and use skills](../extensions/skills.md)).
   - **MCP**: Manage MCP servers and tools (see [Connect MCP servers](../extensions/mcp.md)).
   - **Memory**: Add files or folders loaded automatically into context (see [Configure memory](./memory.md)).
   - **Compaction**: Adjust context compaction settings (see [Configure context compaction](./compaction.md); defaults work for most cases).
5. Click **Save**.

After saving a main agent, open **Plugins** to manage [plugin extensions](../extensions/plugins.md#attach-a-python-extension-to-code) installed with `icode plugin install`. Each confirmed change is saved immediately. Before renaming, deleting or changing the role of an agent, detach the plugin bindings listed in the warning. Re-enable the extensions after saving the new profile.

### Clone an agent profile

Clone an existing agent (including built-in agents) to create an editable custom copy:

1. Select the source agent in the left list and click **Clone**.
2. iCode creates and selects a temporary copy with a unique name.
3. Adjust the name and settings as needed, then click **Save**.

### Edit an agent profile

1. Select an agent in the left list.
2. Adjust its settings across tabs.
3. Click **Save**.

For built-in agents (such as Code Agent and Q&A Agent), **Name**, **Agent Type**, system prompts, and compaction prompts are read-only; all other settings can be customized.

### Delete a custom agent profile

Deleting a custom agent removes its local file and cannot be undone. Built-in agents cannot be deleted. Before deleting:

- Keep at least one usable main agent.
- Remove any references to this agent from other agents' sub-agent lists.

Select the custom agent, click **Delete**, and confirm. If you delete the active agent, iCode switches to another available main agent when you close the window.

### Built-in prompts and updates

The system and compaction prompts for Code, QA, Explore, and General are read-only and update with iCode. Models, tools, skills, MCP servers, memory files, and compaction budgets remain editable.

To customize built-in prompts, clone the agent into a custom profile (clicking the read-only prompt area offers **Clone and edit**). Custom agents do not receive built-in prompt updates.

## Configure models and sub-agents

### Set the model an agent uses

New agents follow the active model profile by default. To bind an agent to a specific model:

1. Select the agent on the left and open the **Basic** tab.
2. Clear **Use active model profile**.
3. Pick a model profile from the dropdown (see [Configure models](./models.md)).
4. Click **Save** and close the window.

When the active main agent is bound to a specific model, the model name in the status bar is grayed out and cannot be switched from the status bar or with `$`. Re-enable **Use active model profile** and save to restore free switching.

### Main agents and sub-agents

Main agents interact directly with you; sub-agents are invoked by other agents for delegated work. An agent can fill both roles unless **Sub-Agent only** is checked, which hides it from the main-agent picker.

Code Agent and Q&A Agent can serve as main agents; Explore, General, and [external ACP agents](../extensions/external-acp-agents.md) are sub-agents only.

### Configure sub-agents for an agent

1. Select the agent on the left and open the **Sub-Agents** tab.
2. Click **+ Add** and choose a sub-agent.
3. Configure **Tool Name**, **Tool Description** (defaults to the sub-agent's own name and description if blank), and **Max Concurrency**.
4. Adjust **Max Total Concurrency** at the top if needed.
5. Click **Save**.

An agent cannot add itself or add the same sub-agent twice.

During a task, the agent decides when to delegate based on each sub-agent's tool name and description; you can also invoke one explicitly, such as `Call <tool name> to complete <task>`.

A sub-agent returns its final reply to the calling agent (for external ACP agents, output depends on its [Result setting](../extensions/external-acp-agents.md#set-the-result-and-timeouts)). In the TUI, click **View details** on a sub-agent card to inspect its steps and tool calls. If a sub-agent fails in the TUI, the task pauses so you can choose **Retry** or **Abort** on the card; in `icode run` and workflows, the error is returned directly to the calling agent.

## Switch the current agent

Switch main agents in either way (the list includes only main-capable profiles):

- **Input field**: Type `#`, select an agent with clicks or the Up/Down arrow keys, and press **Enter**.
- **Status bar**: Click the agent name above the input field and pick another agent.

The new agent handles subsequent requests immediately.
