# Configure iCode settings

iCode settings control appearance, default agent, sessions, tools, notifications, and safety controls. This guide explains how to configure these options in the TUI and when changes take effect.

To edit `settings.yaml` directly or use environment variables, see the [iCode settings file reference](../../reference/settings.md).

## Settings dialog

### Open the Settings dialog

Open **Settings** while the agent is idle in any of these ways:

- Press **F10**.
- Click `f10 Settings` at the bottom of the interface.
- Type `/settings` and press **Space** or **Enter** to choose a tab, or jump directly with `/settings <tab>`:

| Tab | `<tab>` | Main settings |
| --- | --- | --- |
| General | `general` | Appearance, input, and updates |
| Models & Agents | `models` | Default agent, auto memory, model roles, and request retries |
| Safety | `safety` | Approval, working directory trust, prompt shortcuts, credentials, diagnostics, and telemetry |
| Sessions | `sessions` | Session titles, storage, rollback snapshots, and backup cleanup |
| Tools | `tools` | File search, images, web tools, ask-user, and file change notices |
| Notifications | `notifications` | Notification toggles, delivery methods, and events |

### Save changes and check when they take effect

Changes save automatically as you edit them; text fields submit when you press **Enter**, move focus, or close the dialog, and **Esc** does not undo submitted edits. The status message in the bottom-right corner shows when pending changes take effect:

| Status message | When changes take effect |
| --- | --- |
| "Changes are saved as you make them" | Active immediately; no reload or restart needed |
| "Changes apply on close (reload)" | After closing **Settings** with **Esc** |
| "Changes apply when the current turn ends" | After closing **Settings** and the current turn/workflow finishes |
| Message showing N changes apply after restart | After quitting and restarting iCode |

If a saved change fails to reload, reopen and close **Settings** to retry applying it.

## Settings

### General

#### Appearance

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Theme | Switches the TUI theme (see [Customize themes](themes.md) to edit colors). | Immediately |
| UI Language | Changes iCode interface text only, not conversation or model output language; also available via `/language`. | Immediately |

#### Display preferences

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Full-color images | Enabled by default (`ui.chat.image_graphics`). Renders full-color images in supported terminals (Ghostty, kitty, iTerm2 3.7.5+, WezTerm, VS Code with `terminal.integrated.enableImages` and GPU acceleration enabled, Windows Terminal 1.22+; over SSH with `COLORTERM=truecolor`). Falls back to colored blocks in other terminals, inside tmux/screen/Zellij, or when disabled. | After restart |

#### Input

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Save prompt history | Saves submitted prompts across sessions in `prompt_history.jsonl` (`~/.chrys/` on macOS/Linux, `%APPDATA%\chrys\` on Windows) for **Ctrl+R** search. Turning this off stops reading without deleting the file; delete the file manually to clear history. | After restart |

#### Updates

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Check for updates | Checks for a newer version at most once per day on startup and displays the version and upgrade command on the welcome screen (sends no personal data). | After restart |

### Models & Agents

This tab selects existing profiles; edit profiles in [Configure agents](./agents.md) and [Configure models](./models.md).

#### Agent

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Default agent | Sets the default agent for the next TUI launch without changing the current session. | Next launch |

#### Memory

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Auto memory | Off by default (`memory.enabled`, user settings only). Lets the agent remember your preferences and project notes across sessions (`icode run` uses read-only guidance). See [Auto memory](./memory.md#auto-memory). | On close |

#### Model roles

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Session title model | Defaults to the active model; used only when [Auto-generate session titles](#sessions) is enabled. | On close |
| Approval judge model | Defaults to the active model; used only in [automatic approval mode](./approval.md#understand-the-three-approval-modes). | On close |
| Buddy model | Defaults to the active model; used for the Buddy companion feature. | On close |

#### LLM

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Max transient retries | Sets the maximum automatic retries for transient failures such as network drops, timeouts, or rate limits (does not retry configuration or parameter errors). Leave blank for the default or set `0` to disable; click **Retry Now** on the error card to skip the wait. | On close |

### Safety

#### Approval

See [Configure approval modes](./approval.md) for full details.

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Default approval mode | Default mode for the next launch (`manual` or `auto` here; running `/approval bypass` also saves `bypass` for the next launch). | Next launch |
| Allow file edits in Git repositories | On by default; turn off to route file edits inside Git repositories through your current approval mode. | Immediately |
| Automatic review strategy | Chooses **Direct review** (default) or **Individual risk checks** in automatic mode (see [Choose how automatic review works](./approval.md#choose-how-automatic-review-works)). | On close |
| Human approval timeout (seconds) | Default `0` (no timeout); positive values set a TUI/ACP approval deadline in seconds, declining on timeout (see [Set the human approval timeout](./approval.md#set-the-human-approval-timeout)). | After restart |
| Show the approval dialog only when Auto-Review flags a call | On by default so safe calls run silently in automatic mode; turn off to display every call while it is evaluated (see [Handle approval requests in the TUI](./approval.md#handle-approval-requests-in-the-tui)). | Immediately |

#### Working directory trust

These user-level switches control what iCode loads from a working directory (all off by default; iCode notifies you when content is skipped).

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Load working directory settings | Loads allowed overrides from `.chrys/settings.yaml` in the working directory (see [Working-directory settings](../../reference/settings.md#working-directory-settings)). | On close |
| Load working directory hooks | Loads hooks from `.chrys/hooks` without affecting user-level hooks (see [Configure and write hooks](../extensions/hooks.md)). | On close |
| Load working directory skills | Loads skills from `.agents/skills` in the working directory and workspace reference folders (requires the agent's matching option to be on; see [Install and use skills](../extensions/skills.md)). | On close |

#### Prompt shortcuts

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Send directly | Off by default (user setting only). In the TUI, pressing **Enter** on an exact typed, ready shortcut sends without previewing: `` !`command` `` runs immediately without tool approval (including working-directory/workspace shortcuts, which have no separate trust toggle, and arguments or pasted text), and session agent/model switches apply right away. Choosing a suggestion, **Tab**, and missing arguments still expand (see [Write and use shortcuts](../extensions/shortcuts.md)). | Immediately |

#### Credentials

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Credential command refresh interval (seconds) | How often iCode re-runs `{{!command}}` placeholders (minimum 60s, default 3600s; HTTP 401 refreshes immediately). See [Get an API key from a command](./models.md#get-an-api-key-from-a-command). | After restart |

#### Diagnostics

Routine logs record error types and status codes for model and MCP failures; check the in-app error message for details.

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Capture raw model HTTP requests | Writes model requests and responses to `llm_raw_http.jsonl` in the [current session folder](../daily-use/sessions.md#find-the-session-id-and-storage-location) for troubleshooting. | After restart |

> **Security note:** Raw HTTP logs may contain full prompts, responses, and sensitive data (though recognized auth headers and sensitive URL parameters are masked). Enable only while troubleshooting, keep log files readable only by your user account, and disable + restart once finished.

#### Telemetry

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| OpenTelemetry export | Enables traces, logs, and metrics export; when off, the two settings below have no effect. | After restart |
| Telemetry endpoint | Collector address. Leave blank to save traces and logs locally only; setting any endpoint disables local storage with no local fallback. | After restart |
| Include sensitive data in telemetry | Also records prompts, responses, tool arguments, and tool results locally and remotely; verify destination and access controls before enabling. | After restart |

See the [OpenTelemetry reference](../../reference/opentelemetry.md) for full details.

### Sessions

#### Titles

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Auto-generate session titles | Sends an extra model request to name the session automatically; setting a title manually stops automatic updates (see [Change a session title](../daily-use/sessions.md#change-the-session-title)). | On close |

#### Location

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Session storage root | Directory where sessions are saved (under its `sessions` subdirectory; blank uses default). Takes effect after restart and **does not migrate existing sessions automatically** (see [Migrate session storage](../daily-use/sessions.md#migrate-session-storage)). | After restart |

#### Rollback

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Rollback snapshots to keep | Maximum `/rollback` snapshots kept per session (in the session's `snapshots` subdirectory); older snapshots are removed automatically. | On close |

#### File backups

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Cleanup after (days) | When set to a positive number of days (default `0` = off), deletes `mutations/` file-change backups for sessions idle longer than that period on startup. Conversation history and `/rollback` snapshots are preserved; only file restoration and diff content previews for those old sessions are removed permanently. | After restart |

Enabling cleanup, shortening retention, or changing the directory while enabled prompts for confirmation.

### Tools

#### File search

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Respect .gitignore | Applies `.gitignore` rules to `grep` and `glob` searches; hidden paths and `.ignore` files still apply when off. | On close |

#### Images

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Image size limit (KB) | Maximum per-image size sent to the model (32–3072 KB, default 256 KB). Larger images are compressed to JPEG without altering original files; lower this limit and retry if image requests fail as too large (such as HTTP 413). | On close |

#### Web search

Global settings for agents with web tools enabled (off by default; see [Configure web tools](./web-tools.md) and [Web tools](../../reference/settings.md#web-tools)). Agent profile settings take precedence; working-directory settings cannot override these.

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Web search mode | `auto` (default; uses Exa if no provider is configured—see [Where web requests go](./web-tools.md#where-web-requests-go)) or `off`. | On close |
| Results per web search | Default result count (1–20, default 8). | On close |
| Web fetch mode | `on` (default) or `off`. | On close |
| Web proxy URL | Dedicated `http://` or `https://` proxy for web tools (no credentials or path; ignores `HTTP_PROXY`/`HTTPS_PROXY`); blank connects directly. | On close |
| Web proxy DNS | `local` (default) or `remote` (proxy resolves hostnames; required for [fake-IP proxies](./web-tools.md#use-a-fake-ip-proxy)). | On close |
| Custom search endpoints | JSON array of endpoint grants (`{"url": "...", "credential_env_names": ["..."]}`). | On close |
| Web search private-network origins | JSON array of private origins allowed for web search (such as `["http://127.0.0.1:8080"]`). | On close |
| Web search plain-HTTP origins | JSON array of origins allowed over plain `http://` for web search. | On close |

Configure timeouts, token budgets, and `web_fetch` origin lists in `settings.yaml`.

#### Ask user

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Show questions in the chat | Shows agent questions inline in the chat instead of a popup. | On close |
| Ask-user timeout (seconds) | Wait timeout in seconds (blank = default, `0` = no timeout). ACP sessions have no server-side timeout unless started with `--ask-user-timeout`. | On close |

#### File changes

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| File change notices | Sends the agent a summary of working-directory file changes since the previous prompt (including both agent and external edits). | On close |

### Notifications

#### General

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Enable Notifications | Master switch for notifications; preserves delivery and event selections when disabled. | Immediately |

#### Delivery

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Desktop popup, Sound | Toggle each delivery method independently (at least one must be on to receive notifications). | Immediately |
| Suppress while iCode is focused | Pauses popups and sounds while iCode is in the foreground. | Immediately |
| Test | Sends a test notification using current delivery settings (enable Desktop popup or Sound first). | Immediately |

#### Events

| Setting | Effect and notes | Takes effect |
| --- | --- | --- |
| Approval required | Notify when approval is needed. | Immediately |
| Agent needs input | Notify when the agent calls Ask User. | Immediately |
| Agent finished | Notify when a task finishes. | Immediately |
| Agent error | Notify when an agent encounters an error. | Immediately |
