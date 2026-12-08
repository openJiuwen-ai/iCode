# Configure the Shell sandbox

iCode can run an agent's Shell commands inside a sandbox. The sandbox limits what that command's process can do. This guide explains how to turn the sandbox on in your user settings, what you will see, and what stays the same.

This setting applies to Shell commands. Other tools are unchanged.

This switch controls Shell execution through jiuwenbox. The optional file-access guard uses separate `sandbox.files.*` settings and `CHRYS_FILE_SANDBOX`; enabling either switch does not enable the other. `sandbox.enabled` changes apply when the agent is rebuilt, while file-access guard changes require restarting iCode. The proposed versioned profiles are not yet wired into production backend selection.

The two implementations are alternatives in this release. While the file-access guard is active (including in an inherited confined process), requesting jiuwenbox Shell execution fails before starting its bundled server or contacting a configured service. There is no host-shell fallback. To use jiuwenbox, restart iCode with `--no-sandbox`; to use the file-access guard, leave `sandbox.enabled: false` and enable `sandbox.files.enabled` or `--sandbox`. Changing a setting cannot remove confinement from a running process. A remote service is also outside the file-access guard’s local filesystem policy, so it is not treated as a way to combine the two protections.

## Turn the sandbox on

The sandbox is off until you turn it on in your user settings file, `~/.chrys/settings.yaml`. On Windows, that file is `%APPDATA%\chrys\settings.yaml`.

Set `sandbox.enabled` to `true`:

```yaml
sandbox:
  enabled: true
  url: ""
  token: ""
  network: guarded
```

- `sandbox.enabled`: `true` turns the sandbox on. `false` leaves it off.
- `sandbox.url`: Leave this empty to let iCode start its own sandbox on this computer. Set a URL only if you already have a sandbox service to connect to. When a URL is set, iCode connects to that service and does not start a sandbox itself.
- `sandbox.token`: Optional. Leave it empty when `sandbox.url` is empty. iCode then starts its own sandbox and sends a token it creates for that sandbox. Set `sandbox.token` only when `sandbox.url` points at a sandbox service that requires a token. iCode sends that token to the service.
- `sandbox.network`: `guarded`, `host`, or `offline`. `guarded` is the default. See [Network access](#network-access).

Write these keys in the user settings file. A project's `.chrys/settings.yaml` cannot turn the sandbox on, or change the URL, token, or network.

## While the sandbox is off

The default is off. While it is off, Shell commands behave as they do today. iCode runs them on this computer, shows output as the command runs, and can move a command to the background. See [Commands that keep running in the background](./tools.md#commands-that-keep-running-in-the-background).

## Linux, and the sandbox iCode starts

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

## When a change takes effect

Changing these settings takes effect the next time the agent is reloaded, not in the middle of a turn.

Save the user settings file, then quit iCode and start it again so the agent reloads. Shell commands after that reload use the new settings. A turn that is already running keeps the previous settings: iCode does not move a command into or out of the sandbox partway through that turn.

When `sandbox.network` changes, iCode starts a new sandbox with the new network for the next Shell command. A command already running in the old sandbox is not stopped: it finishes there, and iCode closes the old sandbox once no command is using it.

When you set `sandbox.url` or turn the sandbox off, iCode closes the sandbox it started itself at the next Shell command. A command still running there finishes first. If you later switch `sandbox.url` back to a service iCode already used, it continues in the sandbox it had on that service.

When iCode exits, it also deletes the sandboxes it created on each `sandbox.url` it used.

## Windows and macOS

On Windows and macOS, turning the sandbox on makes Shell commands fail. The tool returns an error that the sandbox is only supported on Linux, and iCode does not run the command.

Leaving the sandbox off changes nothing. Shell commands behave as they do today.
