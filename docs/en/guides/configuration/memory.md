# Configure memory

This guide explains how to configure memory for the main agent.

## Prepare memory content

Memories are sent in the conversation as system reminders, count toward context, and have their original text saved locally in session history. Once an edit or clear takes effect, later requests stop replaying outdated text and keep a replacement or withdrawal notice instead, though content already sent cannot be undone. The system prompt stays stable, while the turn in which memories change may reduce history cache reuse. Start a new session when you want isolation, and do not store secrets in memory.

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

Each file loads only once. iCode loads individually added files first, then files from folders. Combined memory has an estimated limit of 35,000 tokens, including Markdown headings. If adding a file would exceed the limit, it and any remaining files are skipped with a warning.

Switching working directories or updating the active agent automatically reloads memory.

After editing memory files, run `/reload` while idle. Changes take effect as a complete set, and removing all memory sources clears it. If compaction removes active memory from context, iCode resends it in the current or next request that includes a user message. If OpenAI Responses server-side storage is enabled, memory changes may end the existing continuation. iCode will notify you and continue from local history.

Older sessions may lack a record of how much context the OpenAI Responses conversation uses. When a complete local history is available, iCode replays it once to budget the next reply. Later requests can resume server-side storage.

## Verify that memory is loaded

Enter `/runtime` in the input field, or click the file count on the right side of the status bar, then open the "Files" tab in "Runtime Details" to see loaded files grouped by source.

If an expected file is missing, check:

- The path exists and has a `.md` or `.txt` extension.
- Any relative path stays within the current working directory.
- The entry type matches the target (file vs. folder).
- No warning indicates the 35,000-token limit was reached or files were skipped.
- You clicked "Save" after editing the configuration.
