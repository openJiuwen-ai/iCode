# File-Access Sandbox

The file-access sandbox keeps iCode, and everything it runs for you, from reading files outside the folders you work in. If a web page, file or tool output tricks the model into reading something unrelated, such as your documents, another project or your SSH keys, the operating system refuses the read.

The sandbox is off by default. It works on macOS and Linux (kernel 5.19 or later, which Ubuntu 22.04's newer kernels and Ubuntu 24.04 have).

## Turn it on

The sandbox is decided when iCode starts and stays that way until iCode exits. Press **F10**, open **Safety → Sandbox**, choose **process · files and commands**, confirm, and restart iCode.

- For one start: `icode --sandbox` (also `icode run --sandbox …` and `icode acp --sandbox`). `--no-sandbox` turns it off for one start.
- For one start, from the environment: `CHRYS_FILE_SANDBOX=1`.
- Every time: set `sandbox.backend: process` and `sandbox.enabled: true` in `~/.chrys/settings.yaml`. Existing files can still use `sandbox.files.enabled`.

A working directory's own settings (used only if you turned on working directory settings) can switch the sandbox on, but not off. If they try to switch it off, iCode says so at startup and the sandbox stays on.

If the sandbox is requested but this computer can't provide it, iCode does not start and tells you why. If you set `sandbox.files.on_unavailable: warn` or `CHRYS_FILE_SANDBOX_ON_UNAVAILABLE=warn`, iCode prints a warning at startup and continues without the sandbox.

The process backend ships in the main iCode installation and loads only when requested. For the common `sandbox.enabled` / `sandbox.backend: process` configuration and legacy switch compatibility, see [Configure a sandbox](./sandbox.md). A working-directory-only request still warns rather than stopping startup if protection is unavailable; it cannot weaken a request in the user settings.

A user-owned `settings.yaml` symlink is supported, including its path allowances, extra protected paths and audit redaction settings. Checking status leaves the link intact. Reload follows the link. If the target is missing, check the warning from `icode sandbox status`. Saving from Settings replaces the link with a local settings file and leaves the external file unchanged. This does not make working-directory settings symlinks trusted.

Whole private roots (such as the home folder, `/Volumes` or `/mnt`) and their ancestors cannot be granted or used as workspace/command allowances. Alternate spellings and filesystem aliases follow the same rule. Old grants covering these roots are ignored. A specific file directly below such a root can still be approved for one call, but its entire parent folder cannot be remembered; ordinary subdirectory grants are unchanged.

When editing a symbolic link to a file, iCode reads the original content from the target and replaces the link itself on save. You may see separate requests to read the target and write in the link’s directory.

## What can be read

| Location | iCode's tools and commands |
|---|---|
| The working folders of the session | Readable |
| System folders, installed programs, `/tmp` | Readable |
| Your home folder and external volumes, everywhere else | Not readable, unless you grant it |
| Credentials and browser data (`~/.ssh`, `~/.aws`, `~/.gnupg`, keychains, cookies and similar) | Never readable; cannot be granted |

For skills installed in `~/.chrys/skills`, iCode can read the documents listed by each skill through `read_skill_resource`. To use shared skills in `~/.agents/skills`, add that folder to `sandbox.files.main.allow_paths` and restart iCode. If you also want commands to run scripts from those skills, include the folder in `sandbox.files.commands.allow_paths`.

Commands (the shell, `grep`, `glob`, scripts) also see common toolchain folders in your home, such as `~/.cache`, `~/.cargo/registry` or `~/.npm`, and project files such as `pyproject.toml` or `package.json` in the folders above your workspace, so builds and test runners keep working. On Linux, a toolchain folder that doesn't exist yet when iCode starts stays unreadable to commands until the next start (`~/.cache` and `~/.local/share/uv` are created for you). Files that hold credentials, such as `~/.npmrc`, `~/.pypirc` and `~/.cargo/credentials.toml`, stay unreadable; a tool that reads its settings from another file in those folders may need that file added under `sandbox.files.commands.allow_paths`.

Commands also can't move or hard-link a file out of an unreadable folder (for example `mv ~/Documents/report.pdf .`), since that would make it readable in the workspace. Deleting or renaming files inside those folders is refused for the same reason; inside the workspace, and in granted and toolchain folders, nothing changes.

Bash tool commands do not automatically read `~/.bashrc` while the sandbox is active, including when iCode was started over SSH. Fish tool commands skip personal configuration and do not read or save shell history. SSH environment variables remain available to the command. Interactive terminals and explicitly requested shell startup modes keep their own startup behavior; their file access still follows the sandbox policy.

A program linked from `~/.local/bin` may actually be installed elsewhere in your home. The link does not grant access to that installation. Use a system installation, or explicitly add the trusted installation folder under `sandbox.files.commands.allow_paths`; credential folders remain excluded.

## What can be changed

The sandbox also limits what commands and file tools can change, so that nothing can be left behind to run later, outside the sandbox.

| Location | Commands and file tools |
|---|---|
| The session's working folders | Can change |
| The system temporary folders | Can change |
| Build caches such as `~/.cache`, `~/.npm`, `~/.cargo/registry` | Can change |
| Other locations | Can't change, unless you grant it |
| Shell startup files (`~/.zshrc`, `~/.bashrc` and similar), autostart (`~/Library/LaunchAgents`, `~/.config/systemd`), `~/.gitconfig`, `~/.config/git`, program folders (`~/.local/bin`, `~/.cargo/bin`, `~/bin`), other agents' settings, and iCode's own settings and install | Never; can't be granted |

If an automatic scratch or cache directory contains the running iCode installation or its interpreter, that whole directory is omitted from the automatic write permissions. Other scratch directories remain available. This does not change an explicitly opened working directory, such as an iCode development checkout.

So some commands stop working under the sandbox, and tell you so with "Operation not permitted": `git config --global` and `cargo install`, for example. Run those yourself, outside iCode. If a build tool needs another folder, add it under **`sandbox.files.commands.write_paths`** in `~/.chrys/settings.yaml`; what's listed above as never changeable stays that way. An MCP server you configured can be given its own folders with `write_paths`, as with `read_paths` below.

When you approve a write outside the workspace, iCode takes the before and after snapshots while that approval is active. iCode also takes snapshots of changes it detects from Shell commands in folders you allow for the turn or session, or list in `sandbox.files.commands.write_paths`. This includes changes Git detects when a script runs in an approved repository. On macOS, iCode recognizes alternate capitalization and Unicode spellings when they refer to the same directory. Taking a snapshot does not extend the approval.

Rolling back a turn follows the same rules: a file is put back only where the agent may change files now. If a folder on its path has since been turned into a link to somewhere outside, that file isn't restored, and the rollback says why.

Session storage follows `CHRYS_SESSION_ROOT_DIR` or `storage.session_root_dir`. Changes take effect at the next start. iCode opens only the `sessions/` directory for internal storage. Path grants and `sandbox.files.commands.write_paths` cannot grant write access to this storage.

Built-in file tools can manage files in the current session's `tmp/` subdirectory under the [approval rules](approval.md). Shell commands can read and run scripts in that directory, but the scripts themselves cannot write there. Print results to standard output. If a script needs a writable file such as a temporary database, use a system temporary directory that the script cleans up automatically.

If the session directory links to a location outside `sessions/`, Shell access to its `tmp/` directory follows the usual rules for that location. The link itself grants no read access.

Hooks, skill scripts and MCP servers run under the same limits: a hook that writes to a file in your home outside these folders gets "Operation not permitted". Have it write in the working folder or a temporary folder, or add its folder under `sandbox.files.commands.write_paths`.

When Shell write tracing is available, iCode uses a temporary file for each command and removes it after processing the trace. If it cannot reserve the file, the command runs without tracing.

Git works in a repository's root, a linked worktree and a submodule. This includes worktrees of bare repositories and submodules inside linked worktrees. Submodules also work with Git’s per-worktree configuration, which can remain in use after you disable sparse checkout. If your working folder is a subfolder of a repository, git also has to read the rest of the repository. That isn't open by default; add the repository's root under `sandbox.files.commands.allow_paths` if you want git to work there.

Under `sandbox.files`, use a YAML list for `main.allow_paths`, `commands.allow_paths`, `commands.write_paths` and `floor.extra`. Each item is one path, even when it contains a comma. Delimited text still works. After changing these settings, `/reload` reports that a restart is required.

Closing the last owner of a session releases its file helpers and pending logs for an unsaved session. Shared sessions keep their permissions until their last owner closes. Git metadata paths stay fixed while a workspace is in use; closing unrelated workspaces does not change those permissions.

## When the model needs another folder

iCode can reuse your remembered tool approvals and active approval baselines while the sandbox is on. A remembered tool approval leaves the sandbox’s file permissions unchanged. You may still see a separate request for access to a folder.

In a session where iCode asks you before running tools (manual approval), a read outside the working folders opens an approval dialog naming the file:

- **Approve**: the model may read that one path, for this request only.
- **Don't ask again to read in this folder → This turn**: the folder stays readable until the agent finishes answering your message.
- **→ This session**: the folder stays readable for the rest of the session, also after you restore it.
- **→ This working directory**: the folder is readable in every session in this working directory.

If granting access to the whole folder would include protected files, the dialog only offers to approve this read once.

After granting folder access, you can review the diff before approving an edit or overwrite of an existing text file outside your workspace.

When you tick the box to remember access, the dialog shows the exact folder above the duration options. For a new file in a directory that does not yet exist, check the nearest existing parent shown there. Access applies to the entire displayed folder.

When a file tool wants to change something outside what's listed above, the dialog asks for that instead. Reading a folder never allows changing it. Approve covers that folder for this one request, and you can also keep it for the turn or the session; a write grant never lasts longer than the session. Commands can't open the dialog: they just get "Operation not permitted", and can write there once a grant is in place. A grant to read or write is refused outright for the locations above that are never changeable, and for a folder that holds one of them, such as your home or `~/.config`.
- **Decline**: the model is told you declined.

In an editor connected over ACP, the same request offers **Allow once**, **Allow this folder for the session** and **Reject once**.

Files and folders you name yourself with `@` in your message are readable for that turn without asking, and images you attach that way are attached even when they are outside the working folders. Naming a whole home folder (`@~`) doesn't open everything in it, and credentials stay unreadable. The sandbox cannot grant access to a single file with multiple hard links by name. Mentioning it leaves access to other files unchanged.

With automatic approval, and in `icode run`, nobody is there to ask, so such reads are refused; the model is told to work inside the workspace or to ask you to add the folder as a working directory. Sub-agents use the grants of the session that started them but can't ask for new ones.

## Workflow workspaces and Python environments

An agent node reads its configured project memory from the workflow's selected workspace, even if the chat is open in a different folder. When a trusted workflow selects a Python virtual environment with `[tool.chrys] python`, the interpreter check and the worker can read that environment's Python executable, `pyvenv.cfg` and package directories (`lib` and a separate `lib64`, if present). You can keep the environment outside the workspace. The sandbox's protected path rules still apply.

## MCP servers that need other folders

An MCP server you configured can read its own program's folder and the workspace. To let one server read more, add `read_paths` to it in the agent profile; other servers don't get them, and credential folders stay unreadable:

```yaml
tools:
  mcp:
    - name: notes
      transport: stdio
      command: notes-server
      read_paths:
        - ~/Documents/notes
```

Relative paths in `read_paths` and `write_paths` start at the server’s working directory (`cwd`), which defaults to the workspace folder.

On Linux, create the configured folders before starting iCode so the sandbox can apply the requested permissions.

## API keys from a command

A `{{!command}}` that gets an API key (see [Get an API key from a command](./models.md#get-an-api-key-from-a-command)) runs like any other command: it can read only what commands may read. A command that just prints a key, or asks a tool that keeps its own login, works. One that reads a password store in your home folder fails, and the error says the sandbox is on; add that folder under `sandbox.files.commands.allow_paths` to let it in. The keychain and other credential folders can't be opened this way: with the sandbox on, get the key some other way, such as an environment variable set before you start iCode.

When a turn is stopped, steered or replaced, pending sandbox access requests belong to the cancelled execution. A late answer cannot grant access or run its tool, even if a new execution has started. This also applies to automatic read grants for paths mentioned by the user. Grants already accepted while the execution was valid retain their chosen lifetime: call grants are removed when the call exits, turn grants at turn end, and session or working-directory grants according to their existing scope. Sandbox access never replaces the tool’s ordinary approval.

## See what the sandbox is doing

- The footer shows **🛡** while process protection is active. A persistent warning appears if protection is degraded or was requested but is unavailable. Hover over the indicator for details.
- `icode sandbox status` shows whether this computer supports the sandbox (and checks that it works), and whether the next start will use it. Add `--session ID` to see a session's grants and sandbox events. Use its 12-character short ID or a full UUID with or without hyphens. If the short ID is ambiguous, use the full UUID. The next-start selection and working-directory grants use the workspace that session would restore. With `--session ID --json`, `selected_backend` and `enabled_at_next_start` describe that choice. The inspected `backend`, grants, and events describe process, even when jiuwenbox is selected. A fork starts its own event log. Use `--limit 0` to omit events, or pass a positive number to cap the event count. Configuration warnings appear on stderr in text mode and in the optional `warnings` array with `--json`.
- `icode run` and `icode workflow run` print one line saying whether the sandbox is active when it was asked for; an editor connected over ACP gets the same in the server's capabilities.
- `icode sandbox grants` lists remembered grants; `icode sandbox grants --revoke ID` removes one. With `--json`, listing returns an array. Revoking returns `{"revoked": true, "id": "…"}` on success or an object with `code` and `error` and a nonzero exit status on failure. If a grant file cannot be read or parsed, changes to that file are rejected and the file is preserved. Listing, inspecting a session and revoking skip the entire unreadable file and warn on stderr. Other files remain usable. When another window is saving a grant, iCode retries for up to two seconds. If saving fails, iCode stops the tool call and reports the error.
- `icode sandbox probe` starts a sandboxed process and checks every boundary for real.
- `icode run`, `icode workflow run` and each session's trajectory record a read iCode refused for a tool (`sandbox.access.denied`). An editor connected over ACP also receives `chrys/sandbox_denied`. When a command's own read is refused, the operating system answers the command directly, so only the command's error output shows it.
- **Keep paths out of the sandbox's logs.** Set `sandbox.files.audit.redact_paths: true` in your user `settings.yaml` and restart iCode. The logs then record a keyed digest for each path. The same path keeps the same digest, so you can still follow it through a log.

If a configuration error prevents a status report or the probe cannot run, the command exits with a nonzero status. It writes the error to stderr in text mode. With `--json` it writes an object with `code` and `error` to stdout.

The process probe uses a temporary home and empty configuration, independently of the selected backend and sandbox environment overrides. Its checks do not enable a sandbox in the calling session or change your sandbox selection.

## Limits

- iCode's own file tools are limited through the functions Python code uses to open, create, link and change files, and a tool can't start a program except through iCode's confined path. Python code that opens files some other way (for example `io.FileIO` directly) is not checked in iCode's own process; iCode's code doesn't do that, and its tests check it stays so. The commands the agent runs are always limited by the kernel.
- The sandbox controls **reading files**. It does not stop a command from sending data over the network; use approval for that.
- The limits on changing files apply to commands and file tools. Everything in your working folders can still change, and anything there that runs later (source code, `Makefile`, `.git/hooks`) runs as you. Build caches can change too, and a tool may later run what's in them.
- Services already running outside the sandbox can change files for a command as well as read them, including macOS's settings service through `defaults write`.
- A service **already running outside the sandbox** can still be asked over its local socket to read for a command, for example Docker, a tmux server, or (on Linux) a desktop or systemd user session. Don't start iCode with such services exposed to untrusted work.
- On macOS, iCode hides the actions for opening a new window or revealing a session folder in Finder while the process sandbox is active. Start another `icode` from your terminal or open the folder in Finder yourself.
- What the model has already read is part of the conversation and is sent to your model provider.
- If code running inside iCode itself were taken over (for example through a malicious document that exploits a parser), it could ask for folders you could grant. It can't read credentials and browser data while it runs, but iCode's own process isn't limited in what it changes: it could change iCode's own files or a shell startup file, and what it changed would run with your full rights the next time they start.
- A command run by the agent that itself starts iCode (`icode run` inside the shell) runs inside the agent's sandbox and can't read iCode's settings.

When opening a named workspace with `--workspace`, the sandbox uses its primary folder and additional working folders. The “This working directory” read grant remains tied to the primary folder, including in named workspaces; it is not a grant to every folder that may later join the workspace. Write grants last at most for the session.

A workflow can use a different workspace from the chat. Rollback snapshots before the first write, ACP nodes, and lifecycle hooks all use the workspace selected for that workflow. ACP nodes can write to the primary and additional working folders, including Git submodules. A working folder can contain the virtual environment running iCode. Starting an agent in an external directory does not grant write access to that directory.

When you switch workspaces, iCode reads the new workspace’s instructions and any enabled skills and hooks before the first tool call. These temporary reads do not add a workspace to other sessions. After a successful switch, `@` file suggestions and the built-in terminal can use the new workspace immediately.

Temporary access follows the logical operation: a chat answer releases its turn grants when it completes or stops; steering and a resumed attempt within the same workflow invocation retain them until that operation ends. Closing one shared adapter does not revoke a live sibling’s grants. Releasing the final owner discards temporary call/turn grants, while session and workdir grants keep their existing lifetime.

Commands retain their pipe semantics under the sandbox: closing stdout, stderr or an explicitly passed descriptor delivers EOF even while the command remains running. The sandbox wait process does not keep those descriptors open.

A nested iCode process inherits the kernel restriction and can run Shell tools within that restriction; it cannot obtain a broader sandbox or read the parent’s settings. Relative program names (including relative or empty PATH entries) are resolved from the command’s requested working directory. Explicitly passed file descriptors retain their numbers, including numbers above 100.

A read-only one-call grant is not consumed by a denied write. ACP offers folder reuse only when the approval request supplies a folder reuse choice. With audit path redaction enabled, concurrent instances share one complete, atomically published key; an existing key with an invalid length is rejected instead of being used for path digests.
