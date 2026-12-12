# What is iCode?

**iCode is a platform for running and building agents.**

Use natural language to work with agents that read and edit files, run shell commands, search codebases, and delegate complex tasks to sub-agents.

iCode runs primarily as a TUI, bringing conversations, progress, and tool call cards into one interface. You can also run it headlessly in scripts, connect it to editors over the Agent Client Protocol (ACP), or open the TUI in a browser.

## Key features

- **Independent agents and models**: An agent defines how to work, while a model provides reasoning and generation. Switch either one at any time within a session via the interface or a quick command.
- **Configurable agents**: Customize an agent's instructions, model, tools, skills, MCP servers, and sub-agents in the TUI or by editing its YAML profile directly.

## Model support

iCode ships with built-in agents, but does not include model profiles or API credentials. Before your first run, create a model profile and connect it to your model service.

iCode supports Anthropic, OpenAI, DeepSeek, and GLM, as well as any cloud or local model exposed through an OpenAI-compatible endpoint.

## Ways to use iCode

Choose the entry point that fits your workflow:

- **TUI**: The main interactive interface for daily work—inspect tool calls, handle approvals, and switch agents or models on the fly.
- **Headless CLI**: Run non-interactive tasks with `icode run` for one-off jobs, scripts, and automation.
- **Browser interface**: [Run the TUI in a browser](../guides/running/icode-serve.md) with `icode serve` when working remotely or outside a terminal.
- **ACP server**: Use `icode acp` to connect iCode as an agent backend in [editors and tools that support ACP](../guides/running/icode-acp.md).

Start with the TUI if you are new to iCode—it is the quickest way to see how agents, models, and tools work together. Next, follow [Getting started with iCode](getting-started.md) to install iCode, configure a model, and complete your first task.
