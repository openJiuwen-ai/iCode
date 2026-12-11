# Run iCode in a browser

`icode serve` runs the iCode TUI in a browser, supporting chat, tool approvals, and configuration. Run `icode serve --help` for all options.

First, [install iCode](../../start/getting-started.md#1-install-icode) on the host machine (the server). The browser only renders the UI—all file edits and commands run on the server with the permissions of the OS user who started the service. All visitors share the server's configuration, files, and sessions without separate user accounts.

If no model is configured yet, [configure a model](../../start/getting-started.md#3-configure-a-model) after your first login. Keep the browser tab connected while a task runs; closing, refreshing, or losing the connection interrupts it.

Choose the setup that matches your environment:

| Scenario | Instructions |
| --- | --- |
| Run and access iCode locally | [Start iCode locally](#start-icode-locally) |
| Access a remote server over SSH | [Access remote iCode from your local device](#access-remote-icode-from-your-local-device) |
| Access through a fixed HTTPS domain | [Access iCode through a fixed HTTPS domain](#access-icode-through-a-fixed-https-domain) |

## Start iCode locally

### 1. Start the service

In your working directory, run:

```shell
icode serve --auth-required
```

Enter and confirm a nonempty browser login password when prompted (omitting auth flags allows unauthenticated access). The service is ready once `Serving iCode TUI on ...` appears.

### 2. Log in through the browser

Open `http://localhost:7777` and enter your password. iCode uses the server's existing model profiles; send "Hello" to verify.

The startup directory is the initial working directory—click the bottom-right path to [change working directories](../daily-use/workspaces.md#change-the-working-directory-during-a-session). Pass `icode serve -s <id>` to open a saved session (in its saved directory) for each new browser connection; if another tab or terminal holds that session, close it and click **Retry**, or click **Start new session**.

### 3. Finish using iCode

Keep the service terminal running while using iCode, and press **Ctrl+C** to stop it.

Each browser connection launches an independent iCode instance on the server, while history is stored on disk so you can [resume saved sessions](../daily-use/sessions.md#resume-an-existing-session) after reconnecting. Logins last 12 hours and reset when the service restarts. Five consecutive wrong passwords lock out that client address until the service restarts (which disconnects all active tabs).

## Access remote iCode from your local device

If you have SSH access to a remote server, forward the connection over an SSH tunnel without setting up a domain (requires two local terminals).

### 1. Log in to the remote server and start iCode

```shell
ssh <user>@<server>
```

Change to your remote working directory and start the service:

```shell
icode serve --auth-required
```

Set the login password, confirm the service URL appears, and leave the terminal running.

### 2. Create the SSH tunnel in a second terminal

```shell
ssh -N -o ExitOnForwardFailure=yes -L 7777:localhost:7777 <user>@<server>
```

After authentication, the terminal stays silent without a prompt—leave it running. If SSH requires a custom port or key, pass the same options to both commands.

### 3. Open iCode in your local browser

Open `http://localhost:7777` and enter the password from step 1 (keep `localhost`; do not substitute the remote IP). Press **Ctrl+C** in both terminals when finished.

## Access iCode through a fixed HTTPS domain

To serve iCode at a fixed address such as `https://icode.example.com`, place it behind a reverse proxy that handles TLS (iCode itself does not serve HTTPS).

### 1. Start iCode

When the proxy runs on the same host, enter your working directory, replace `icode.example.com`, and run:

```shell
icode serve --host 127.0.0.1 --port 7777 --public-url https://icode.example.com --auth-required
```

### 2. Configure the reverse proxy

Ensure the proxy:

- Forwards requests for the domain to `http://127.0.0.1:7777`.
- Preserves the original `Host` header so iCode can validate the hostname.
- Supports WebSocket connections.

By default, failed login attempts are counted per proxy IP, which can lock out multiple visitors together. If your proxy is trusted and overwrites `X-Forwarded-For` reliably, add `--auth-trust-forwarded-for` to count failures per visitor address instead.

### 3. Verify access

Open `https://icode.example.com` (without `:7777`), confirm there is no certificate warning, log in, and test a message.

### Other deployment arrangements

If the proxy runs on another host or container and cannot reach `127.0.0.1`, adjust `--host` and restrict the backend port to trusted proxies using firewall or container network rules. An HTTPS `--public-url` does not encrypt HTTP traffic between the proxy and iCode.

## Read the password from a file or environment variable

For non-interactive startup, supply the password via a file or environment variable (both enable auth automatically without `--auth-required`, and cannot be combined):

- **Password file**: Save a nonempty password in a UTF-8 plain text file (trailing newlines are ignored):

  ```shell
  icode serve --auth-password-file "<password-file>"
  ```

- **Environment variable**: Set a nonempty variable (such as `CHRYS_SERVE_PASSWORD`) and pass its name:

  ```shell
  icode serve --auth-password-env CHRYS_SERVE_PASSWORD
  ```

## Access iCode directly through a LAN IP address

Direct LAN access over HTTP sends passwords and conversations in plain text—use only on networks where you accept this risk. Replace `192.168.1.20` with the server's LAN IP and run:

```shell
icode serve --host 0.0.0.0 --public-url http://192.168.1.20:7777 --auth-required --allow-insecure-auth
```

`--host 0.0.0.0` listens on all interfaces, and `--allow-insecure-auth` explicitly permits plain text login (otherwise iCode refuses to start). Visit `http://192.168.1.20:7777` in your browser; if it fails to connect, verify network reachability and firewall rules for TCP port `7777`.

## Troubleshooting

### Local startup reports that the port is in use

Pick a free port with `--port` and use the same port in the browser:

```shell
icode serve --port 8888 --auth-required
```

Then open `http://localhost:8888`.

### The SSH tunnel reports that the local port is in use

Change the first port in `-L` (for example, `8888`) and restart remote iCode with the matching `--public-url`:

```shell
# Local tunnel
ssh -N -o ExitOnForwardFailure=yes -L 8888:localhost:7777 <user>@<server>

# Remote server
icode serve --public-url http://localhost:8888 --auth-required
```

Then open `http://localhost:8888` locally.

### The browser cannot connect

Verify iCode is still running and the URL matches your access method (`localhost` for local/SSH, your domain for HTTPS, or the server IP for LAN). If the URL is right, check the SSH tunnel or DNS and proxy configuration.

### The HTTPS page shows a certificate warning

Confirm you are visiting the configured domain and check that the proxy certificate is valid, matches the domain, and is trusted by the browser.

### The HTTPS page returns `502`

Confirm iCode is running, the proxy target host and port match iCode's listener, and the proxy can reach it (check proxy logs for details).

### The page returns `421`

Use the host and port shown at startup; behind a proxy, verify it preserves the original `Host` header.

### The WebSocket connection returns `403`

Verify the browser URL matches `--public-url` exactly, including scheme (`http` or `https`), host, and port.

### Login returns `403`

For `Invalid login token`, reload the login page and sign in again. For `Invalid login origin`, verify the browser URL matches the configured access URL.

### Too many password attempts

The client IP is locked out. Once other tabs finish their tasks, press **Ctrl+C** and restart the service. If multiple users behind a proxy were locked out together, consider enabling `--auth-trust-forwarded-for`.

### The previous conversation is missing after a refresh or disconnection

Reconnecting starts a fresh instance. [Resume your saved session](../daily-use/sessions.md#resume-an-existing-session) from the session list; interrupted tasks do not resume automatically.

### Copying fails

Click **Copy** in the copy dialog, or select the text and copy it with your browser's shortcut.

## File-access sandbox

Use `icode serve --sandbox` (or `icode --sandbox serve`) to request the optional file-access sandbox in every browser session. The HTTP server itself stays outside the sandbox. Use `--no-sandbox` to turn it off for those sessions; without either switch, each session reads the usual settings and environment.

If the requested sandbox is unavailable, a session refuses to start by default. Add `--sandbox-on-unavailable=warn` only if you want it to continue without confinement. Such a session prints a warning and keeps **Sandbox NOT active** in its footer, even if the sandbox package is missing.
