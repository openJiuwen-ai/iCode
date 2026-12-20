# Configure a sandbox

One user file, `~/.chrys/settings.yaml` (`%APPDATA%\chrys\settings.yaml` on Windows), selects one sandbox. Both implementations ship with iCode. They protect different operations; selecting one does not stack their protections.

By default the sandbox is off. Shell commands then run on the host with [live output and background support](./tools.md#commands-that-keep-running-in-the-background).

On macOS or Linux, press **F10** and open **Safety → Sandbox**, or enter `/settings safety`. Choose **Off**, **process · files and commands** (macOS and Linux) or **jiuwenbox · Shell only** (Linux). Confirm to save your user settings. Restart iCode after switching backends or toggling process protection. With jiuwenbox already selected, toggling it applies on closing Settings, after the current turn finishes. The selector is read-only when launch options, environment variables or the working directory control the selection. The footer shield shows current process protection only.

If you select **Off** before restarting, iCode cancels the pending backend switch and turns off the original backend on its usual schedule.

After you edit the file, run `/reload`. F10 shows the saved choice for the next launch. The footer continues to show the current process state.

```yaml
sandbox:
  enabled: true
  backend: process
```

| Backend | Protection | Platforms |
|---|---|---|
| `process` | File tools and child processes: reads, writes, protected paths and scoped grants | macOS Seatbelt; Linux Landlock |
| `jiuwenbox` | Shell commands: the bundled engine or configured service, with its network and filesystem policy | Linux |

`enabled: false` disables the selected backend on the next start. An unknown backend, invalid enable value or conflicting legacy switches is rejected; iCode does not silently select another implementation. An unavailable process backend refuses startup by default. jiuwenbox errors refuse the Shell command. Existing explicit process `warn` policy still permits visibly unprotected operation.

Edit this file yourself or have an agent edit it with your authorization and normal filesystem access, then restart iCode. A confined agent cannot grant itself permission to overwrite protected user settings. The project file cannot choose `sandbox.backend` or change the common enable switch.

## Process backend

The example above enables the [file-access sandbox](./file-sandbox.md). Its existing `sandbox.files.main.*`, `sandbox.files.commands.*`, `sandbox.files.floor.*`, audit and failure-policy settings remain in this same file. It preserves streaming, background commands and the existing grant lifecycle. It does not implement `sandbox.network`; those options belong to jiuwenbox.

### Process backend approval

A process-backend path grant permits access to that path; it does not approve the tool operation. In MANUAL and AUTO, built-in writes and edits outside the session’s working directories still require human approval for every call, even with a turn or session path grant. Declining that approval prevents the write.

Changing the approval mode while a call waits for sandbox access does not change that call’s path prompts or ordinary approval requirement, including a call accessing multiple paths. The new mode applies to subsequent calls.

## Existing configuration and switching

Without `sandbox.backend`, `sandbox.enabled: true` retains its jiuwenbox meaning, and `sandbox.files.enabled: true` selects process. Both legacy switches on together are rejected. When migrating to the common selector, remove the old `sandbox.files.enabled` key; a true legacy file switch conflicting with the common backend or `enabled: false` is rejected.

`CHRYS_SANDBOX_BACKEND` and `CHRYS_SANDBOX_ENABLED` override the common file settings. `--sandbox`, `--no-sandbox` and `CHRYS_FILE_SANDBOX` retain their process-only meaning; they do not enable or disable jiuwenbox. An explicit `--no-sandbox` or `CHRYS_FILE_SANDBOX=0` overrides a legacy `sandbox.files.enabled: true` for startup and runtime loading, including new terminal windows. Do not combine a process request with enabled jiuwenbox. Working-directory configuration may request process protection only when the user file or environment has not selected the common backend or enable switch (including an explicit off value). It cannot override that selection or weaken a user request.

When jiuwenbox is off, `--sandbox` or `CHRYS_FILE_SANDBOX=1` can select process for a launch without changing your file. For `icode -s ID`, the TUI uses the saved session’s primary directory to load the sandbox settings.

Changing the effective backend always needs a restart, including changes made through legacy switches. The old backend and its enable state remain in force together until restart. Process enable/disable also needs a restart: confinement cannot be removed from a live process. The same jiuwenbox backend keeps its existing agent-reload behavior. An inherited confined process cannot start jiuwenbox, including a remote service; start a fresh unconfined iCode process to switch.

Backend changes or conflicts keep the running backend and its enable state until restart. For the same jiuwenbox backend, an invalid `sandbox.enabled` value rejects subsequent Shell commands until a valid value is reloaded; it never silently disables protection. A new terminal window preserves an environment-selected jiuwenbox backend and its enable state even when the terminal host does not inherit the environment.

Automatic reloads in a forked window and manual `/reload` both report conflicting sandbox settings. Correct the saved settings before restarting. If the selector in F10 is editable, choose **Off** or a supported backend. Otherwise, edit `settings.yaml` and run `/reload`.

When the process sandbox is active, use **Switch** after `/fork` or copy the resume command into a separate terminal. iCode cannot open a separate terminal from that session.

A chat opened in a new terminal via `/fork` inherits the originating chat’s sandbox backend and enable state. Switching models or working directories keeps that selection. F10 marks the inherited choice as read-only. Run `/reload` to read the settings file again. To apply a change to the same jiuwenbox backend in the forked chat, edit `sandbox.enabled` in the user `settings.yaml` and run `/reload`. An explicit `--sandbox` or `--no-sandbox` choice for the process backend also stays in effect after `/reload` in the new window. Changes to the process backend in the settings file require a restart.

The **Copy Resume Command** action includes `--sandbox` for an enabled process sandbox and preserves an explicit `--no-sandbox`. The command reads the destination terminal’s environment and settings at launch. If jiuwenbox is enabled there, omit `--sandbox` to resume with jiuwenbox. The `--no-sandbox` flag only disables process. When available, **Open in New Window** and **Open in New Tab** carry over the complete backend selection.

`icode sandbox status --json` reports the selected backend, its scope and the next-start enable state. For process it runs a throwaway confinement check; this does not mean the inspecting process or another session is protected. For jiuwenbox it reports `works: null`: no server is started or contacted by status, and readiness is established by the actual Shell command. `grants` and `probe` inspect the process backend only.

`icode sandbox probe --json` returns a report with `checks` when the probe completes. If it cannot produce a report, it returns an object with `code` and `error`. The exit code is 0 on success, 2 on unsupported platforms, and 1 for other failures.

While a backend switch awaits restart, the running sandbox keeps its entire configuration together: backend, enable bit, URL, token, network policy and validation state. Unrelated reloadable settings still apply. A same-backend jiuwenbox reload can still change its connection and network settings.

New terminal windows also retain an explicitly disabled process selection, even when the terminal host drops the parent environment and the user file selects jiuwenbox. `sandbox status --json` adds a `backends` capability map for both backends regardless of the selected one; `selected_backend` and `selected_enabled` remain the configured choice. The process capability includes a throwaway confinement check; the jiuwenbox capability remains unchecked (`works: null`) and starts no service.

`status --session ID` continues to inspect saved process-backend grants and logs even when that backend is off. In this report, `backend` names the inspected backend; `selected_backend` and `selected_enabled` separately describe the configured next-start selection.

## jiuwenbox backend

```yaml
sandbox:
  enabled: true
  backend: jiuwenbox
  url: ""
  token: ""
  network: guarded
```

- `sandbox.enabled`: `true` turns the sandbox on; `false` leaves it off.
- `sandbox.url`: Leave empty to let iCode launch its built-in sandbox engine locally, or set a URL to connect to an external sandbox service.
- `sandbox.token`: Optional. Leave empty with the built-in sandbox; set when an external `sandbox.url` service requires a token.
- `sandbox.network`: `guarded` (default), `host`, or `offline` (see [Network access](#network-access)).

Set these options in your user settings. jiuwenbox confines Shell commands.

### Requirements and failure behavior

jiuwenbox is available on **Linux**. The built-in engine requires `bubblewrap`, `python3`, and a kernel with Landlock support. Run iCode as a non-root user.

When jiuwenbox is enabled and cannot run a command—including on Windows or macOS, when dependencies or Landlock are missing, or when the sandbox engine fails—the Shell tool returns an error and **never falls back to running on the host**.

[Approval modes](./approval.md) still apply before any command enters the sandbox; declined commands do not run.

When approval can auto-approve a command that runs directly, the sandbox runs the same validated argv, not the command text through a shell, and applies the same pager and Git settings as the host path. For an approval-safe command, iCode also asks the built-in sandbox server to remove shell startup hooks (`BASH_ENV`, `ENV`, `ZDOTDIR`), language or dynamic-loader injection variables, and Git command-line configuration (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_KEY_*`) before the command starts, so it begins from the same clean base as an approval-safe command on the host. If you use a `sandbox.url` service, it must support the same cleanup. An older service is refused for an approval-safe command with a message to update it, instead of running without the cleanup.

### Output and execution differences

jiuwenbox changes how Shell commands run.

- **No live streaming**: Output and exit code appear together in the tool result after the command finishes.
- **Output cap**: The sandbox retains the first 16 MiB of stdout and 16 MiB of stderr, dropping excess output with a truncation note.
- **No background commands**: Commands do not move to the background on timeout, **Ctrl+T** does not background them, and they do not appear under **Background Tasks**.
- **Process cleanup**: Stopping a command, hitting its timeout, or finishing terminates that command and any child processes it spawned without affecting other commands in the sandbox.

### Files and sensitive directories

- **Writable workspace**: The session workspace and any additional working directories are mounted writable; changes write directly to the host and are not rolled back when the sandbox stops (added or removed directories take effect on the next Shell command).
- **Read-only sensitive configs**: If the workspace contains your home directory (such as starting iCode in `~` or `/home`), common sensitive files and directories under your home directory remain read-only when present as real files/directories—such as `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, `.gitconfig`, `.git-credentials`, `.npmrc`, `.pypirc`, `.bashrc`, `.zshrc`, `.config/gh`, `.config/gcloud`, and `.local/share/keyrings`.
- **Hidden iCode directories**: `~/.chrys` and your session storage directory appear empty and read-only inside the sandbox (unless you explicitly start iCode in a subfolder inside `~/.chrys`).
- **Disallowed roots**: The workspace or working directories cannot be `/`, `/tmp`, `/run`, or `/var/run` (use a subdirectory such as `/tmp/project` instead), or Shell commands will fail immediately.

### Network access

`sandbox.network` controls networking for iCode's built-in sandbox (external `sandbox.url` services control their own networking):

- `guarded` (default): Commands have no direct host network. Programs honoring `HTTP_PROXY` can reach public addresses (for example, package installs), while the proxy blocks localhost, private networks, and the cloud metadata address `169.254.169.254`. Programs that ignore the proxy have no network.
- `host`: Commands use the host network directly and can reach local services, the internet, and cloud metadata endpoints.
- `offline`: No network access at all.

**Isolation boundaries:**

- Under `guarded` and `offline`, the sandbox makes a best effort to mask host Unix sockets (such as the Docker socket) visible at startup, but this is not a hard guarantee; keep sensitive sockets out of visible paths or restricted by OS account permissions.
- Your home directory outside the workspace and `/root` are not mounted, but commands still run as your OS user with read-only access to other system paths (such as `/usr` and `/etc`); under `host`, commands can transmit whatever they can read.

A host service that replaces its listening socket at the same path is treated as a new listener, even when the filesystem reuses the old socket file’s attributes. A sandbox that can reach the replacement is stopped and replaced before the next command. Ordinary accepted connections to an unchanged listener do not trigger replacement.

### Resource limits

- **Memory and processes**: When the host permits cgroups, all commands in the sandbox share a 4 GiB memory limit and 1024-process limit, and exceeding either stops work in the sandbox; if cgroups are unavailable, commands still run without these limits.
- **Disk space**: Individual created files are capped at 4 GiB. If the workspace filesystem drops below 1 GiB free, the sandbox stops commands and refuses new ones until space is freed (an in-flight write may briefly cross the threshold).
- **System calls**: Privileged syscalls (modifying the kernel, mounting filesystems, tracing other processes) are blocked.

## When changes take effect

For the same jiuwenbox backend, changing enabled, URL, token or network takes effect the next time the agent is reloaded, not in the middle of a turn. Changing backend, or enabling/disabling process protection, requires restarting iCode.

When `sandbox.network` changes, iCode starts a new sandbox with the new network for the next Shell command. A command already running in the old sandbox is not stopped: it finishes there, and iCode closes the old sandbox once no command is using it.

When you set `sandbox.url` or turn the sandbox off, iCode closes the sandbox it started itself at the next Shell command. A command still running there finishes first. If you later switch `sandbox.url` back to a service iCode already used, it continues in the sandbox it had on that service.

When iCode exits, it also deletes the sandboxes it created on each `sandbox.url` it used.

## Windows and macOS

Windows supports neither backend, so Settings hides the Sandbox section. Existing sandbox settings stay in the user file. On macOS, Settings offers **Off** and **process**. Enabling jiuwenbox in the file on Windows or macOS causes Shell commands to return an error, even with a remote service URL.
