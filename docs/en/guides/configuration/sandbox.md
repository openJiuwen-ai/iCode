# Configure a sandbox

One user file, `~/.chrys/settings.yaml` (`%APPDATA%\chrys\settings.yaml` on Windows), selects one sandbox. Both implementations ship with iCode. They protect different operations; selecting one does not stack their protections.

```yaml
sandbox:
  enabled: true
  backend: process
```

| Backend | Protection | Platforms |
|---|---|---|
| `process` | File tools and child processes: reads, writes, protected paths and scoped grants | macOS Seatbelt; Linux Landlock |
| `jiuwenbox` | Shell commands: the main branch's bundled engine or configured service, with its network and filesystem policy | Linux |

`enabled: false` disables the selected backend on the next start. An unknown backend, invalid enable value or conflicting legacy switches is rejected; iCode does not silently select another implementation. An unavailable process backend refuses startup by default. jiuwenbox errors refuse the Shell command. Existing explicit process `warn` policy still permits visibly unprotected operation.

Edit this file yourself or have an agent edit it with your authorization and normal filesystem access, then restart iCode. A confined agent cannot grant itself permission to overwrite protected user settings. The project file cannot choose `sandbox.backend` or change the common enable switch. No second configuration file, profile registry or adapter registration is required.

## Process backend

The example above enables the [file-access sandbox](./file-sandbox.md). Its existing `sandbox.files.main.*`, `sandbox.files.commands.*`, `sandbox.files.floor.*`, audit and failure-policy settings remain in this same file. It preserves streaming, background commands and the existing grant lifecycle. It does not implement `sandbox.network`; those options belong to jiuwenbox.

## jiuwenbox backend

```yaml
sandbox:
  enabled: true
  backend: jiuwenbox
  url: ""
  token: ""
  network: guarded
```

- `sandbox.url`: empty starts the bundled engine; otherwise use the configured service.
- `sandbox.token`: optional service token. With an empty URL, iCode creates its own token.
- `sandbox.network`: `guarded` (default), `host` or `offline`; applies to the bundled engine. A remote service sets its own policy.

The rest of this guide describes jiuwenbox. Other tools retain their existing behavior in this mode.

## Existing configuration and switching

Without `sandbox.backend`, `sandbox.enabled: true` retains its jiuwenbox meaning, and `sandbox.files.enabled: true` selects process. Both legacy switches on together are rejected. When migrating to the common selector, remove the old `sandbox.files.enabled` key; a true legacy file switch conflicting with the common backend or `enabled: false` is rejected. The Settings panel's file-sandbox switch is a legacy process selector. It is hidden when a common backend or enable switch is configured, so the panel cannot save a conflicting legacy choice; use this file for common selection.

`CHRYS_SANDBOX_BACKEND` and `CHRYS_SANDBOX_ENABLED` override the common file settings. `--sandbox`, `--no-sandbox` and `CHRYS_FILE_SANDBOX` retain their process-only meaning; they do not enable or disable jiuwenbox. An explicit `--no-sandbox` or `CHRYS_FILE_SANDBOX=0` overrides a legacy `sandbox.files.enabled: true` for startup and runtime loading, including new terminal windows. Do not combine a process request with enabled jiuwenbox. Working-directory configuration may request process protection only when the user file or environment has not selected the common backend or enable switch (including an explicit off value). It cannot override that selection or weaken a user request.

Changing the effective backend always needs a restart, including changes made through legacy switches. The old backend and its enable state remain in force together until restart. Process enable/disable also needs a restart: confinement cannot be removed from a live process. The same jiuwenbox backend keeps its existing agent-reload behavior. An inherited confined process cannot start jiuwenbox, including a remote service; start a fresh unconfined iCode process to switch.

Backend changes or conflicts keep the running backend and its enable state until restart. For the same jiuwenbox backend, an invalid `sandbox.enabled` value rejects subsequent Shell commands until a valid value is reloaded; it never silently disables protection. The Settings panel also hides the legacy switch while a common selection is invalid or saved for the next restart. A new terminal window preserves an environment-selected jiuwenbox backend and its enable state even when the terminal host does not inherit the environment.

A chat opened in a new terminal via `/fork` inherits the originating chat’s sandbox backend and enable state. Switching models or working directories keeps that selection. To apply a change to the same jiuwenbox backend in the forked chat, save its enable switch in Settings or run `/reload` after editing the user file.

`icode sandbox status --json` reports the selected backend, its scope and the next-start enable state. For process it runs a throwaway confinement check; this does not mean the inspecting process or another session is protected. For jiuwenbox it reports `works: null`: no server is started or contacted by status, and readiness is established by the actual Shell command. `grants` and `probe` inspect the process backend only.

While a backend switch awaits restart, the running sandbox keeps its entire configuration together: backend, enable bit, URL, token, network policy and validation state. Unrelated reloadable settings still apply. A same-backend jiuwenbox reload can still change its connection and network settings.

New terminal windows also retain an explicitly disabled process selection, even when the terminal host drops the parent environment and the user file selects jiuwenbox. `sandbox status --json` adds a `backends` capability map for both backends regardless of the selected one; `selected_backend` and `selected_enabled` remain the configured choice. The process capability includes a throwaway confinement check; the jiuwenbox capability remains unchecked (`works: null`) and starts no service.

## While the sandbox is off

Commands run normally, with streaming and background tasks. See [background commands](./tools.md#commands-that-keep-running-in-the-background).

## jiuwenbox: Linux and the sandbox iCode starts

The sandbox runs on Linux only. The computer must be Linux, and it must have bubblewrap and python3 installed. The kernel must provide Landlock. The sandbox runs python3. iCode does not install bubblewrap or python3 for you. If the kernel does not provide Landlock, the sandbox fails to start, and iCode does not run that command outside the sandbox.

iCode does not start this sandbox as root. If iCode itself is started as root, the sandbox refuses to run the command.

With the sandbox on, iCode starts the sandbox engine that ships with iCode. You do not install or deploy a separate product, and you do not start that engine yourself. Leave `sandbox.url` empty for this. If that sandbox fails to start, the error includes the sandbox engine's own error.

## If the sandbox cannot run the command

After the sandbox is on, iCode runs the Shell command in the sandbox. If the sandbox cannot run the command, the tool returns an error, and iCode does not run that command on the computer instead. You see the error on the tool result. That command is not started outside the sandbox.

## Approval still applies

Approval still applies before the command runs. If the command needs approval, iCode asks you, or follows the approval mode you are already using, and only then runs the command in the sandbox. If you decline, the command does not run. See [Configure approval modes](./approval.md).

## Output and background commands

Sandbox mode does not stream terminal output live. The tool result shows the command's output and exit code when the command has finished.

The sandbox keeps the first 16 MiB of the command's standard output and the first 16 MiB of its standard error. The command keeps running after it passes that size, but the rest of that output is dropped, and the output ends with a note that it was truncated.

Sandbox mode does not move a command to the background. A command that reaches its time limit ends in the sandbox. It does not become a background task, **Ctrl+T** does not move it to the background, and it does not appear under **Background Tasks**.

Stopping the command, or the command reaching its time limit, stops that command only. That includes a process the command started in its own session. Other commands still running in the same sandbox keep going. When the command finishes, a process it started that is still running is stopped too. This holds even when the sandbox cannot create a cgroup (see [Memory and processes](#memory-and-processes)).

## Files the command writes

The workspace is mounted writable inside the sandbox, so the command can read and change files there. Those changes are written in the workspace on your computer. Stopping the sandbox does not undo files the command wrote there.

The writable area is the workspace of this session: the directory where iCode was started. Starting iCode in your home directory makes the rest of that directory writable. These paths stay read-only when they are real files or directories inside that writable area: `.ssh`, `.bashrc`, `.bash_profile`, `.profile`, `.zshrc`, `.zprofile`, `.zshenv`, `.zlogin`, `.gitconfig`, `.git-credentials`, `.gnupg`, `.pypirc`, `.npmrc`, `.wgetrc`, `.curlrc`, `.azure`, `.config/gh`, `.config/git`, `.config/gcloud`, `.config/glab`, `.config/configstore`, `.local/share/keyrings`, `.aws`, `.kube`, `.docker`, and `.netrc`. When the workspace contains your home directory, for example because you started iCode in `/home`, the same paths inside your home directory stay read-only as well; other accounts' home directories get no such protection. A symbolic link with one of those names is left as it is. The sandbox's limit is where the command can write.

Commands in the sandbox cannot see iCode's own settings folder (`~/.chrys`) or the folder where your sessions are saved. When the workspace contains them, for example because you started iCode in your home directory, they look empty and read-only inside the sandbox. A Shell command whose directory is inside one of them is refused with an error. Starting iCode in a folder inside `~/.chrys` still works, and that folder is visible as usual. An older sandbox service at `sandbox.url` that cannot hide these folders is refused with an error while the workspace contains one of them: update that service, or start iCode in a folder that does not contain them.

Other working directories you add to the session are writable in the same way. Adding or removing one takes effect at the next Shell command: a directory you removed is no longer writable there. When a command's directory is reached through a symbolic link, the command runs in the real directory the link points to.

A workspace or working directory that is exactly `/tmp`, `/run` or `/var/run` cannot be used. The sandbox gives each command its own empty, private version of those directories, so the Shell command fails with an error. Start iCode in a folder inside one of them instead, such as `/tmp/project`.

The filesystem root `/` cannot be the workspace or one of its working directories either. The Shell command fails with an error before any sandbox starts. Start iCode in a project folder instead. A command can still run with `/` as its directory when the workspace is somewhere else.

The sandbox limits the command's process. It is not a restore point for the workspace.

## Network access

`sandbox.network` chooses what network the command has.

- `guarded`, the default: the command is not on this computer's network. Programs that use `HTTP_PROXY` can reach public addresses, so package installs still work. The proxy refuses this computer, private networks, and the cloud metadata address `169.254.169.254`. A proxy connection with no data moving in either direction for five minutes is closed; a slow download that keeps moving is not cut off. The proxy serves up to 128 connections at once for each sandbox, and 512 for all sandboxes of one sandbox service; a connection over that limit is answered with an error (`503`) until another one closes. A program that ignores the proxy has no network.
- `host`: the command uses this computer's network. It can reach services on this computer and addresses on the internet, including a cloud instance's metadata address.
- `offline`: the command has no network. It cannot reach services on this computer over the network, the internet, or the proxy. Socket files are covered below.

With `guarded` and `offline`, the sandbox also tries to keep commands from connecting to programs on this computer through a socket file, such as Docker's control socket. This is a best effort, not a guarantee. When a sandbox starts, it covers each socket file it can see that a program on this computer listens on. When a program starts listening on such a file later, the next Shell command gets a new sandbox, and commands still running in the old one, background commands included, are stopped.

A command can still connect to a program on this computer, when it can see the socket file and this account may use it, if the socket is:

- created while a command is already running: until the next Shell command, running commands can connect to it;
- created by the program under a relative name, such as `control.sock` in its own folder;
- reached under a second name: a hard link to the socket file, or a folder mounted a second time somewhere else;
- listened on by a program in another container or network namespace.

To keep a program out of reach of Shell commands, put its socket where the sandbox cannot see it, or make the socket file usable only by accounts other than yours: Shell commands run as your account. The sandbox cannot see your home directory, `/tmp`, `/run`, `/var/run` or `/root`, except where they are inside the workspace or a working directory you added. It can see the rest of this computer's files, such as `/var` and `/srv`, read-only.

With `host`, this is not a read-isolated sandbox. The sandbox does not mount the rest of your home directory or `/root`, also when they are somewhere else, such as under `/var/home` on Fedora Silverblue. A command can still read other files this account can already read, such as files under `/usr` and `/etc`, and send what it read out over this computer's network.

`sandbox.network` applies only to the sandbox iCode starts itself. When `sandbox.url` is set, the service at that URL decides what network the command has.

A host service that replaces its listening socket at the same path is treated as a new listener, even when the filesystem reuses the old socket file’s attributes. A sandbox that can reach the replacement is stopped and replaced before the next command. Ordinary accepted connections to an unchanged listener do not trigger replacement.

## Memory and processes

When this computer lets the sandbox create a cgroup, that sandbox is limited to 4 GiB of memory and 1024 processes. Every command in the sandbox shares those limits. Reaching either limit stops work in that sandbox. If the computer cannot create that cgroup, commands still run, and those limits are not applied.

One file the command creates cannot grow past 4 GiB. If the filesystem that holds the workspace has less than 1 GiB free, the sandbox stops commands and does not start another until space is free. Without a cgroup it stops the whole sandbox, background commands included; the first command after you free space starts it again. A write that is already in flight can still cross that line.

Commands also cannot call system calls that only change the kernel, mount filesystems, or trace other processes.

A process-backend path grant permits access to that path; it does not approve the tool operation. In MANUAL and AUTO, built-in writes and edits outside the session’s working directories still require human approval for every call, even with a turn or session path grant. Declining that approval prevents the write.

Changing the approval mode while a call waits for sandbox access does not change that call’s path prompts or ordinary approval requirement, including a call accessing multiple paths. The new mode applies to subsequent calls.

## When a change takes effect

For the same jiuwenbox backend, changing enabled, URL, token or network takes effect the next time the agent is reloaded, not in the middle of a turn. Changing backend, or enabling/disabling process protection, requires restarting iCode.

Save the user settings file, then quit iCode and start it again so the agent reloads. Shell commands after that reload use the new settings. A turn that is already running keeps the previous settings: iCode does not move a command into or out of the sandbox partway through that turn.

When `sandbox.network` changes, iCode starts a new sandbox with the new network for the next Shell command. A command already running in the old sandbox is not stopped: it finishes there, and iCode closes the old sandbox once no command is using it.

When you set `sandbox.url` or turn the sandbox off, iCode closes the sandbox it started itself at the next Shell command. A command still running there finishes first. If you later switch `sandbox.url` back to a service iCode already used, it continues in the sandbox it had on that service.

When iCode exits, it also deletes the sandboxes it created on each `sandbox.url` it used.

## Windows and macOS

On Windows and macOS, selecting jiuwenbox and turning it on makes Shell commands fail. The process backend is available on macOS and Linux; neither backend provides protection on Windows. The tool returns an error that the sandbox is only supported on Linux, and iCode does not run the command.

Leaving the sandbox off changes nothing. Shell commands behave as they do today.

`status --session ID` continues to inspect saved process-backend grants and logs even when that backend is off. In this report, `backend` names the inspected backend; `selected_backend` and `selected_enabled` separately describe the configured next-start selection.
