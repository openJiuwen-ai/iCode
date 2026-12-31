# Getting started with iCode

This tutorial walks through installing iCode, configuring a model, and using agents to complete a development task in a project.

## 1. Install iCode

Install iCode with [uv](https://docs.astral.sh/uv/getting-started/installation/). The PyPI package supports Python 3.14 and 3.15. uv downloads Python if needed.

```shell
uv tool install iCode-TUI
```

To select Python 3.15, use `uv tool install --python 3.15 iCode-TUI`. Offline packages bundle Python 3.14.

- **Upgrade**: Run `uv tool upgrade iCode-TUI` (the welcome screen also alerts you when a newer version is available).
- **Remove**: Run `uv tool uninstall iCode-TUI`.
- **Prerequisites**: Windows (x64) and Linux (x86-64 / ARM64, glibc 2.27+) need no extra setup. On Apple silicon Macs, run `xcode-select --install` first so uv can build a native dependency.

If you previously installed an iCode offline package (or uv reports that `icode` already exists), uninstall the offline version first with `icode uninstall` (see [Uninstall iCode](#uninstall-icode)), then run the uv install again.

### Offline packages

On Intel Macs, Windows on Arm, older Linux distributions, or offline machines, use the prebuilt offline packages from [iCode Releases](https://github.com/openJiuwen-ai/iCode/releases). They bundle Python and all dependencies.

If unpacking stops during the first run, run the same offline package again. iCode checks the bundled runtime and rebuilds an incomplete installation in the default location. If the runtime is in use, close other iCode processes and retry. When retrying, iCode tries to remove abandoned temporary files from the same package and installation location. It keeps the damaged installation separate and preserves your settings, sessions and other versions. On macOS and Linux, repairs preserve access permissions on the runtime directory and its completion marker.

**Using the install script** (selects your platform, verifies the download, and installs; rerun the same command to upgrade):

On macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/openJiuwen-ai/iCode/main/scripts/install.sh | sh
```

On Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/openJiuwen-ai/iCode/main/scripts/install.ps1 | iex
```

The script downloads from GitHub and falls back to GitCode on failure. To fetch and download directly from GitCode:

```bash
curl -fsSL https://raw.gitcode.com/openJiuwen/iCode/raw/main/scripts/install.sh | sh -s -- --source gitcode
```

```powershell
$env:ICODE_SOURCE = "gitcode"; irm https://raw.gitcode.com/openJiuwen/iCode/raw/main/scripts/install.ps1 | iex
```

To pin a specific version, replace `| sh` with `| sh -s -- --version 0.29.1` on macOS/Linux, or run `$env:ICODE_VERSION = "0.29.1"` first on Windows (applies to the current PowerShell session).

**Manual installation**: Download the package for your platform and replace `<version>` and `<architecture>` with the values from the filename.

#### macOS

Download `icode-macos-aarch64-v<version>-offline.tar.gz` (Apple silicon) or `icode-macos-x86_64-v<version>-offline.tar.gz` (Intel), then run:

```bash
tar xzf icode-macos-<architecture>-v<version>-offline.tar.gz
chmod +x ./icode
./icode install
```

#### Linux

Download `icode-linux-x86_64-v<version>-offline.tar.gz` (glibc 2.17+) or `icode-linux-aarch64-v<version>-offline.tar.gz` (glibc 2.18+; musl-only distros such as Alpine are not supported), then run:

```bash
tar xzf icode-linux-<architecture>-v<version>-offline.tar.gz
chmod +x ./icode
./icode install
```

#### Windows

Download and extract `icode-windows-x86_64-v<version>-offline.zip` (or `aarch64` for Windows on Arm), open PowerShell in the extracted folder, and run:

```powershell
.\icode.exe install
```

The installer adds iCode to your user `PATH`. Open a new terminal once finished.

### Verify the installation

```shell
icode --version
```

This should print the installed version. If `icode` is not found:

- **uv install**: Run `uv tool update-shell` and open a new terminal.
- **Offline package**: On macOS/Linux, add `~/.local/bin` to `PATH` (if another `icode` command already exists, use `chrys` instead). On Windows, open a new terminal or add `%LOCALAPPDATA%\chrys\bin` to your user `PATH`.

### Uninstall iCode

```shell
icode uninstall
```

- **Offline package**: Lists and removes the `icode`/`chrys` commands and unpacked files (and removes iCode from user `PATH` on Windows). Downloaded archives remain untouched.
- **uv install**: Prints the `uv tool uninstall iCode-TUI` command to run.

iCode stores its settings, API keys, model profiles, agents, skills, and sessions in `~/.chrys` (`%APPDATA%\chrys` on Windows) by default. Uninstalling keeps this directory. To remove data and sessions as well, run:

```shell
icode uninstall --purge
```

If you configured a custom session directory: when set to an **absolute path**, `--purge` also deletes its `sessions` subdirectory outside the config directory; when set to a **relative path**, those sessions stay in place. Add `--yes` to skip confirmation. If you installed with uv, run `icode uninstall --purge` before `uv tool uninstall iCode-TUI`.

## 2. Start iCode in a working directory

Use a Git-tracked project or a directory you can safely restore. Save any unsaved files and commit existing changes before asking an agent to edit code so you can review or revert changes easily.

Navigate to your working directory and launch iCode:

```shell
cd <working-directory>
icode
```

Replace `<working-directory>` with your project path. To switch directories or organize workspaces after launch, see [Working directory](../guides/daily-use/workspaces.md).

## 3. Configure a model

1. Press **F4** or click `f4 Models` in the bottom status bar to open **Model Configuration**.
2. Click **New** and enter a **Profile Name** (for example, `My Model`).
3. Select a **Provider**. For OpenAI or DeepSeek (OpenAI), choose the **API Style** (`Chat Completions` or `Responses`) recommended by your provider's documentation.
4. Fill in the **Model** ID, **Base URL**, and **API Key** as required by the service.
5. Set **Max Context Window** and **Max Output Tokens** according to the model documentation.
6. Save and close the dialog. If no model profile existed before, this one becomes active automatically.

> **Tip**
>
> Directly entered API keys are stored in the local profile file. To avoid saving keys on disk, [provide the API key through an environment variable](../guides/configuration/models.md#provide-an-api-key-through-an-environment-variable).

### Verify the model connection

Submit the following message:

```text
Hello
```

iCode should reply with a greeting. If an error occurs, double-check the model ID, base URL, and API key. While an agent runs, the status bar above the input shows elapsed time, tool calls, and output speed.

## 4. Use agents

### Select an agent

iCode ships with two main agents:

- **Q&A Agent**: Read-only focus—ideal for exploring a codebase, explaining code, and planning changes.
- **Code Agent**: Can edit files and run commands—ideal for implementing, refactoring, debugging, and testing.

When the agent is idle, type `#` in an empty input field to filter and pick an agent (arrow keys + **Enter**, or click), or click the agent name in the status bar.

### Use Q&A Agent

Switch to **Q&A Agent**, type `/new`, and press **Enter** to start a fresh session. Adapt the example below (for a sample to-do app) to your project:

```text
Analyze the task list implementation and propose a plan for adding a "Clear completed tasks" feature. Explain which files need to change and the implementation steps.
```

Q&A Agent searches and reads relevant files. Tool calls fold into collapsible cards—click a header to inspect details. If the agent waits with `sleep`, expand its card and click **Skip** to continue early. When finished, it presents an implementation plan.

### Use Code Agent

Switch to **Code Agent** in the same session. Switching agents keeps the conversation context, so Code Agent can build directly on the plan:

```text
Implement the "Clear completed tasks" feature using the plan we just discussed. Modify the code and run the necessary tests.
```

When an approval dialog appears, review the command, target files, and scope before approving. See [Configure approval modes](../guides/configuration/approval.md) for mode details.

After the task finishes, review the reply, run `/diff` to inspect session file changes, and verify the full working tree and tests with Git before committing.

### Ask about iCode itself

Ask the agent directly about iCode in the input field (for example, "How do I configure an MCP server in iCode?"). It checks the bundled user guide for your installed version and cites the pages it used. To browse the guide yourself, run `/help` or press **F8**.

### Run commands in the built-in terminal

When the agent is idle, type `!` in an empty input field to open a shell in the current working directory. Outside full-screen apps like vim, press **Esc** twice to return to chat while leaving the shell running; run `exit` to close the shell. During an active turn, a leading `!` stays in your message as plain text.

### Write multi-line messages

- **Send**: Press **Enter**.
- **New line**: Press **Shift+Enter**, **Ctrl+Enter**, or **Ctrl+J** (in macOS Terminal or some tmux setups where the first two send the message, use **Ctrl+J**).
- **Prompt editor**: Press **Ctrl+O** to edit in a larger view, then **Ctrl+O** or **Ctrl+Enter** to commit.

### Attach files, images, quotes, and long text

- **Files**: Type `@` to open the file picker and press **Enter** to insert the selected path. For names with spaces or special punctuation (such as `report (1).png`), choose from the list or quote it as `@"report (1).png"`.
- **Images and long text**: Pasting or dropping an image inserts an **[Image #1]** tag; long pasted text folds into a **[Pasted text #1 …]** tag. Click an image or quote tag to preview it, click a pasted-text tag to edit it, or press **Ctrl+O** to edit the full message.
- **Quotes and `/diff` comments**: Select conversation text to click **Quote** (inserts **[Quote #1]**) or **Copy**. In `/diff`, hover a line and click 💬 to write a line comment, then press **Enter** to add it to your input.
- **Copy or cut tags**: Copying or cutting selected tags expands them into plain text (pasted text as the original text, quotes as Markdown block quotes, and images as `@path` mentions). In an SSH terminal, the expanded text is saved to the in-app clipboard, though writing to your local system clipboard is not guaranteed.
- **Recover a sent message**: Press **Ctrl+Z** in the empty input box right after sending to restore the message with its tags.

### Read and copy replies

- **Rich rendering**: Replies support Markdown, math formulas (`$...$`, `$$...$$`, and `math` code blocks), and Mermaid diagrams (click **Open full diagram** to view and scroll).
- **Folding and expanding**: Thinking, tool calls, and intermediate text collapse into a compact activity row. Click to expand or collapse at any time, or run `/fold` to toggle all sections at once.
- **Copying**: Mouse selection copies rendered text without wrap-induced line breaks. Click **Copy** beside a message header to copy the original Markdown and LaTeX (excluding thinking).

If clicks stop working after you close the context menu or switch terminal tabs in VS Code, press **Ctrl+L** in the iCode chat input to request mouse events again. This can clear text selected in the terminal, so copy it first. Your draft stays intact.

If you run iCode inside tmux in VS Code, try entering and leaving tmux copy mode. With the default bindings, press **Ctrl+B**, then **[**, then **q**.

## 5. End the session

Type `/exit` or press **Ctrl+Q** to quit iCode.

If an SSH disconnect closes the terminal on Linux or macOS, iCode exits and stops the session’s background commands. To keep iCode running across disconnects, start it inside `tmux` on the remote host. Otherwise, reconnect and [resume the saved session](../guides/daily-use/sessions.md#resume-an-existing-session).

## Next steps

You have installed iCode, configured a model, and completed your first task. Continue exploring:

- [Configure agents](../guides/configuration/agents.md) to customize instructions, models, tools, and subagents
- [Configure models](../guides/configuration/models.md) to connect and switch between model services
- [Working directory](../guides/daily-use/workspaces.md) to switch directories and organize workspaces
- [Configure approval modes](../guides/configuration/approval.md) to control tool approval behavior
- Extend iCode with [Skills](../guides/extensions/skills.md), [MCP](../guides/extensions/mcp.md), and [Python extensions](../guides/extensions/python-extensions.md)
