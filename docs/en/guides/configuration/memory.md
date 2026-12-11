# Configure memory

This guide explains how to configure memory for the main agent.

## Prepare memory content

**Memory is added to the system prompt when the main agent loads.** iCode reads the main agent's configured memory files and sends them with model requests, which uses context window space. Do not put secrets such as API keys or access tokens in memory files.

**Sub-agents do not load memory.** Sub-agents neither inherit the main agent's memory nor load their own; agent nodes in [workflows](../running/workflows.md) do load their own configured memory.

**Store stable, reusable information.** Only `.md` and `.txt` files are loaded. Keep project conventions and shared context concise and up to date; put one-off task instructions directly in your message.

**Default agents include `AGENTS.md`.** Built-in main agents (such as Code Agent) load `AGENTS.md` from the working directory by default. Maintain that file for general project guidance, or remove the entry from the "Memory" tab if you don't need it.

## Add a memory file

1. Enter `/agents memory` in the input field to open the current agent's "Memory" tab (or select another main agent on the left).
2. Under "Files", click "+ Add File".
3. Enter a path or click "Browse" to pick a `.md` or `.txt` file. With "Relative path" checked, enter a relative path (such as `AGENTS.md` or `docs/context.md`); otherwise enter an absolute path.

   > **Note:** Relative paths resolve against the current working directory at load time, allowing one agent to load each project's own `AGENTS.md`. Relative paths must stay inside the working directory; use an absolute path for files outside it.

4. Click "Save" and close the window.

## Add a memory folder

To load a set of reference files, click "+ Add Folder" under "Folders", enter a relative or absolute path, click "Save", and close the window.

Each configured folder scans up to two subfolder levels and loads up to 100 `.md` or `.txt` files. Add critical files individually under "Files" if they might fall outside those limits.

## Load and reload memory

A file added both individually and through a folder is loaded only once. Combined memory across all sources is capped at 35,000 tokens—individual files load first, then folders. If adding a file would exceed the limit, it and any remaining files are skipped with a warning.

Switching working directories or updating the active agent automatically reloads memory. After editing a memory file on disk, run `/reload` while idle so the next request picks up the updated content.

## Verify that memory is loaded

Enter `/runtime` in the input field, or click the file count on the right side of the status bar, then open the "Files" tab in "Runtime Details" to see loaded files grouped by source.

If an expected file is missing, check:

- The path exists and has a `.md` or `.txt` extension.
- Any relative path stays within the current working directory.
- The entry type matches the target (file vs. folder).
- No warning indicates the 35,000-token limit was reached or files were skipped.
- You clicked "Save" after editing the configuration.
