# Configure the Shell sandbox

iCode can run an agent's Shell commands inside a sandbox to restrict filesystem and network access. This setting applies only to the Shell tool; other tools are unchanged.

## Turn the sandbox on

The sandbox is off by default (while off, Shell commands run directly on the host with live output and background support; see [Commands that keep running in the background](./tools.md#commands-that-keep-running-in-the-background)). To turn it on, edit your **user settings file** (`~/.chrys/settings.yaml` on macOS/Linux, `%APPDATA%\chrys\settings.yaml` on Windows):

```yaml
sandbox:
  enabled: true
  url: ""
  token: ""
  network: guarded
```

- `sandbox.enabled`: `true` turns the sandbox on; `false` leaves it off.
- `sandbox.url`: Leave empty to let iCode launch its built-in sandbox engine locally, or set a URL to connect to an external sandbox service.
- `sandbox.token`: Optional. Leave empty with the built-in sandbox; set when an external `sandbox.url` service requires a token.
- `sandbox.network`: `guarded` (default), `host`, or `offline` (see [Network access](#network-access)).

These keys work only in the user settings file—a project's `.chrys/settings.yaml` cannot enable or modify sandbox settings.

## Requirements and failure behavior

The sandbox runs on **Linux** only, requires `bubblewrap` and `python3` installed locally, and needs a kernel with Landlock support. Running iCode as `root` is not supported in sandbox mode.

When enabled, if the sandbox cannot run a command—including on Windows or macOS, when dependencies or Landlock are missing, or when the sandbox engine fails—the Shell tool returns an error and **never falls back to running on the host**.

[Approval modes](./approval.md) still apply before any command enters the sandbox; declined commands do not run.

## Output and execution differences

In sandbox mode, Shell commands behave differently in a few ways:

- **No live streaming**: Output and exit code appear together in the tool result after the command finishes.
- **Output cap**: The sandbox retains the first 16 MiB of stdout and 16 MiB of stderr, dropping excess output with a truncation note.
- **No background commands**: Commands do not move to the background on timeout, **Ctrl+T** does not background them, and they do not appear under **Background Tasks**.
- **Process cleanup**: Stopping a command, hitting its timeout, or finishing terminates that command and any child processes it spawned without affecting other commands in the sandbox.

## Files and sensitive directories

- **Writable workspace**: The session workspace and any additional working directories are mounted writable; changes write directly to the host and are not rolled back when the sandbox stops (added or removed directories take effect on the next Shell command).
- **Read-only sensitive configs**: If the workspace contains your home directory (such as starting iCode in `~` or `/home`), common sensitive files and directories under your home directory remain read-only when present as real files/directories—such as `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, `.gitconfig`, `.git-credentials`, `.npmrc`, `.pypirc`, `.bashrc`, `.zshrc`, `.config/gh`, `.config/gcloud`, and `.local/share/keyrings`.
- **Hidden iCode directories**: `~/.chrys` and your session storage directory appear empty and read-only inside the sandbox (unless you explicitly start iCode in a subfolder inside `~/.chrys`).
- **Disallowed roots**: The workspace or working directories cannot be `/`, `/tmp`, `/run`, or `/var/run` (use a subdirectory such as `/tmp/project` instead), or Shell commands will fail immediately.

## Network access

`sandbox.network` controls networking for iCode's built-in sandbox (external `sandbox.url` services control their own networking):

- `guarded` (default): Commands have no direct host network. Programs honoring `HTTP_PROXY` can reach public addresses (for example, package installs), while the proxy blocks localhost, private networks, and the cloud metadata address `169.254.169.254`. Programs that ignore the proxy have no network.
- `host`: Commands use the host network directly and can reach local services, the internet, and cloud metadata endpoints.
- `offline`: No network access at all.

**Isolation boundaries:**

- Under `guarded` and `offline`, the sandbox makes a best effort to mask host Unix sockets (such as the Docker socket) visible at startup, but this is not a hard guarantee; keep sensitive sockets out of visible paths or restricted by OS account permissions.
- Your home directory outside the workspace and `/root` are not mounted, but commands still run as your OS user with read-only access to other system paths (such as `/usr` and `/etc`); under `host`, commands can transmit whatever they can read.

## Resource limits

- **Memory and processes**: When the host permits cgroups, all commands in the sandbox share a 4 GiB memory limit and 1024-process limit, and exceeding either stops work in the sandbox; if cgroups are unavailable, commands still run without these limits.
- **Disk space**: Individual created files are capped at 4 GiB. If the workspace filesystem drops below 1 GiB free, the sandbox stops commands and refuses new ones until space is freed (an in-flight write may briefly cross the threshold).
- **System calls**: Privileged syscalls (modifying the kernel, mounting filesystems, tracing other processes) are blocked.

## When changes take effect

Save your user settings file and **restart iCode** for sandbox changes to take effect; an in-progress turn keeps its existing sandbox settings. Exiting iCode cleans up sandboxes created during the session.
