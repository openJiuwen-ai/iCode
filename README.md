```
   ▄   ▄▄▄▄
   ▀██████▀          █▄
 ▀▀  ██              ██
 ██  ██     ▄███▄ ▄████ ▄█▀█▄
 ██  ██     ██ ██ ██ ██ ██▄█▀
▄██  ▀█████▄▀███▀▄█▀███▄▀█▄▄▄
```

English | [简体中文](README.zh.md)

## Personalized approvals on this branch

The main agent can reuse a user's approval preferences for file operations in the same workspace. Start a learning run with `icode approval baseline learn` to extract rules from a saved session. See the [branch README (中文)](README.personalized-approval.md) or the [English usage guide](docs/en/guides/configuration/approval.md#personalized-approval-baselines).

> **Work in progress.** Interfaces, file formats, and defaults still change between
> releases.

> **Use a modern terminal.** iCode works best in one such as
> [Windows Terminal](https://github.com/microsoft/terminal) on Windows or
> [Ghostty](https://ghostty.org) on macOS and Linux.

## What is iCode?

Let the screenshots speak for themselves.


### Home

The agent, model, approval mode and session at a glance, with agents (`#`), models (`$`),
commands (`/`), files (`@`) and the shell (`!`) a keystroke away from the input bar.

![iCode start screen with the Code Agent selected and an empty conversation sidebar](screenshots/homepage.png)

### Chat

Answers render as rich Markdown in the terminal, diagrams included.

![A chat answer rendering an entity diagram and a formatted bullet list](screenshots/chat.png)

### Workflows

Watch a workflow run node by node, with each agent node's model, tool calls and token spend.

![Workflow mode running the demo workflow, showing its node graph mid-run](screenshots/workflow.png)

### Agents

An agent is configuration, not code: instructions, tools, sub-agents, skills, MCP servers and
memory, all edited in one place (**F2**).

![The Agent Configuration screen editing the built-in Code Agent](screenshots/agents.png)

### Models

Model profiles from different providers side by side, switchable mid-conversation (**F4**).

![The Model Configuration screen editing a DeepSeek profile that uses the Responses API](screenshots/models.png)

### Diff

Every file the agent changed, turn by turn or all at once, in unified or split view.

![The diff viewer showing a change tree and a unified diff of a Python file](screenshots/diff.png)

### Rollback

Pick a turn, review the file changes that would be reverted, then discard the conversation
after it.

![The rollback dialog listing the file changes to revert after a chosen turn](screenshots/rollback.png)

### Trajectory

Where the time and tokens went (**F12**): model versus tools versus waiting, a per-turn
breakdown, and token and cache usage.

![The trajectory overview with time, token and parallelism breakdowns](screenshots/trajectory-overview.png)

Every model call, hook and tool call in a turn, laid out on a timeline.

![The trajectory timeline showing a turn's model cycles, hooks and tool calls](screenshots/trajectory-timeline.png)

### Shell

The shell (`!`) is a real terminal, so full-screen programs run in place with every keystroke
forwarded to them: here `htop`, inside iCode, inside iCode, inside iCode.

![Three nested iCode shells, the innermost running htop](screenshots/shell.png)

## How to run

Use one of the three ways below. iCode ships no model profiles, so press **F4** on
first launch to add one.

### From source

[uv](https://github.com/astral-sh/uv) is the only prerequisite; it provisions Python 3.14
for you. From a checkout:

```bash
uv sync                    # installs iCode and its dev tools into .venv
./scripts/fetch_rg.sh      # downloads the vendored ripgrep; Windows: .\scripts\fetch_rg.ps1
uv run icode               # starts iCode; the package keeps our code name, `chrys`
```

### Install with uv

[uv](https://docs.astral.sh/uv/getting-started/installation/) installs iCode from PyPI and
provisions Python 3.14 for you:

```bash
uv tool install iCode-TUI   # upgrade later with `uv tool upgrade iCode-TUI`
icode
```

Windows (x64) and Linux (x86-64 or ARM64, glibc 2.27 or later) need nothing else. On a Mac
with Apple silicon, run `xcode-select --install` first.

### Offline package

On an Intel Mac, Windows on Arm or an older Linux, use the offline package, which bundles
Python and every dependency. The install script downloads the one for your platform, checks
it and installs it; run it again to upgrade:

```bash
curl -fsSL https://raw.githubusercontent.com/openJiuwen-ai/iCode/main/scripts/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/openJiuwen-ai/iCode/main/scripts/install.ps1 | iex   # Windows
```

On a machine without internet access, download the package from
[Releases](https://github.com/openJiuwen-ai/iCode/releases) elsewhere, unpack it, then install
and run iCode:

```bash
chmod +x ./icode            # Windows: skip this step
./icode install             # Windows: .\icode.exe install
icode                       # in a new terminal
```

[Getting started](docs/en/start/getting-started.md#offline-packages) lists the package for
each platform and its requirements.

## User guide

Press **F8** inside iCode to open the built-in user guide, a complete walkthrough of using it.
The same pages live in [`docs/`](docs/), in [English](docs/en/start/what-is-icode.md) and
[简体中文](docs/zh-Hans/start/what-is-icode.md).

## Privacy

iCode does not collect your data. It has no telemetry, analytics or crash reporting, and it
sends nothing about you or your work, usage data included, to us or to any other third party.
What iCode itself sends goes only to destinations you configure: the model providers you add,
the MCP servers your agents use, and any hooks or OpenTelemetry export you set up. The one
exception is the update check: once a day, when it starts, iCode asks PyPI or GitHub for its
newest version number so it can tell you about an update. That request carries none of your
personal information or data, and you can turn it off with **Check for updates** in Settings.
The web tools are off by default. If you turn them on for an agent, its search queries go to
the search provider you configure, or to Exa's public search service (`mcp.exa.ai`) if you
configure none, and the pages it reads are requested directly from their websites. Shell
commands, skill scripts and workflows that you or your agents run are programs in their own
right, with your network access, so what they send is up to them. Your data is yours alone, and
we respect your privacy.

## Regulatory compliance

iCode is solely a tool for orchestrating agents and workflows. It does not include or provide
any AI model; every model it uses is one you connect to it. When you integrate AI models into
iCode for a particular business or engineering use, you bear full responsibility for meeting
the compliance obligations that use carries under the EU AI Act (Regulation (EU) 2024/1689)
and any other applicable legal or regulatory framework.

## License

iCode is open source under the [Apache License 2.0](LICENSE). It also contains and bundles
third-party software, each part under its own license; [NOTICE](NOTICE) lists them with their
copyright notices and license terms.
