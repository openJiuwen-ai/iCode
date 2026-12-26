# iCode settings file reference

`settings.yaml` stores iCode interface preferences, default agent, session, and tool settings. This reference documents all public keys, environment variables, defaults, precedence rules, and working-directory overrides.

For changing settings through the TUI and when changes take effect, see [Configure iCode settings](../guides/configuration/settings.md).

## File locations and format

| Configuration source | macOS / Linux | Windows | Purpose |
| --- | --- | --- | --- |
| User settings | `~/.chrys/settings.yaml` | `%APPDATA%\chrys\settings.yaml` | Personal settings; written by the TUI Settings dialog |
| Working directory settings | `.chrys/settings.yaml` in the working directory | Same as macOS / Linux | Per-directory overrides; disabled by default |

iCode looks for `.chrys/settings.yaml` only in the current session's working directory (never parent or child directories). Settings files use YAML; use UTF-8 encoding. Dots in key names denote nesting—for example, `llm.retry.max_transient` is written as:

```yaml
llm:
  retry:
    max_transient: 3
```

After editing settings manually, save and run `/reload` while the TUI is idle to apply most changes (this also reloads agent/model profiles, [hooks](../guides/extensions/hooks.md#apply-edits-with-reload), and [MCP servers](../guides/extensions/mcp.md#reconnect-with-reload)). Startup-only settings such as chat display options, default agent, and default approval mode take effect on restart. If the file has a syntax error, `/reload` aborts and leaves the file untouched.

## Settings keys

In the tables below, "None" means no environment variable exists and "Unset" means no default value is stored. See [Value syntax and invalid values](#value-syntax-and-invalid-values) for general parsing rules.

### Interface and input

| YAML key | Environment variable | Default | Type, values, and effect |
| --- | --- | --- | --- |
| `ui.theme` | `CHRYS_THEME` | `chrys` | String; theme name from the TUI theme picker (**F9**). Retired `chrys-dark` maps to `chrys`; other unknown names fall back to the default theme |
| `ui.locale` | `CHRYS_LOCALE` | `system` | String; `system`, `en`, or `zh-Hans`. Unsupported locales fall back to English; does not affect model response language |
| `ui.editor.keymap` | `CHRYS_EDITOR_KEYMAP` | `standard` | String; `standard`, `emacs`, or `vim` key bindings for the message editor |
| `ui.chat.image_graphics` | None | `true` | Boolean; detect terminal graphics support to display images in full color on supported terminals (Ghostty, kitty, iTerm2 3.7.5+, WezTerm, VS Code with terminal images enabled, Windows Terminal 1.22+); when `false`, render images as colored blocks. Read at startup |
| `ui.chat.file_snapshot_inline_chars` | `CHRYS_TUI_FILE_SNAPSHOT_INLINE_CHARS` | `131072` | Integer; maximum combined byte size of before/after file content loaded inline with an edit card (larger diffs load when expanded). `0` or negative disables inline loading |
| `history.prompt.enabled` | `CHRYS_HISTORY_DISABLE` | `true` | Boolean; persist input history across sessions (disabling keeps existing records). The environment variable is inverted: only exact `1` disables history |
| `app.update_check` | `CHRYS_UPDATE_CHECK` | `true` | Boolean; check for a newer iCode version at most once per day on TUI startup and display an upgrade hint on the welcome screen (no personal data sent). Disabled in `icode run`, `icode acp`, and `icode serve` |
| `workspace.mru_max_entries` | `CHRYS_WORKSPACE_MRU_MAX_ENTRIES` | `20` | Integer; maximum recently used working directories to remember, capped at `100` (`0` or negative disables tracking) |

### Agents, models, and requests

The active model and model roles accept a profile ID or a unique profile name. For an enabled plugin model, you can set `model.profile.active` to a qualified name such as `acme/review-kit:model/review`. Saved sessions pin the original model ID, including its source digest.

| YAML key | Environment variable | Default | Type, values, and effect |
| --- | --- | --- | --- |
| `agent.default_profile` | `CHRYS_DEFAULT_AGENT` | `Code` | String; default agent on next TUI launch (does not switch the active session); explicit `--agent` takes precedence |
| `memory.enabled` | None | `false` | Boolean; enable auto memory for the main agent across Global and workspace projects (shared per Git repository, isolated per folder outside Git; user settings only, cannot be overridden by working-directory settings). See [Auto memory](../guides/configuration/memory.md#auto-memory) |
| `model.profile.active` | `CHRYS_MODEL_PROFILE` | Unset | String; fallback model profile when an agent specifies no valid `model.profile_id`. `--model` overrides this key as fallback; explicit model switching in ACP overrides the agent's model |
| `model.role.approval_judge` | `CHRYS_MODEL_PROFILE_APPROVAL_JUDGE` | Unset | String; model profile for automatic approval review (defaults to current model) |
| `model.role.session_title` | `CHRYS_MODEL_PROFILE_SESSION_TITLE` | Unset | String. Automatic titles default to the current model. If you use a plugin model, choose a non-plugin profile here to generate titles. |
| `model.role.buddy` | `CHRYS_MODEL_PROFILE_BUDDY` | Unset | String. Buddy uses the current model by default. If it is a plugin model, Buddy uses stock replies unless you select a non-plugin profile here. |
| `llm.retry.max_transient` | `CHRYS_MAX_TRANSIENT_RETRIES` | `null` | Integer or `null`; `null` uses the launch command's default: `10` for TUI (including `icode serve`) and `icode acp`, `18` for `icode run` and `icode workflow run`. Backoff grows up to 10 minutes. `0` disables retries; negative values are invalid; cap `50` |
| `llm.credential_command.ttl_seconds` | `CHRYS_CREDENTIAL_COMMAND_TTL_SECONDS` | `3600` | Integer; cache lifetime in seconds for `{{!command}}` credentials (minimum `60`). Re-runs immediately if rejected by the service. Takes effect after restart. See [Get an API key from a command](../guides/configuration/models.md#get-an-api-key-from-a-command) |

Transient retries cover recoverable errors such as temporary network issues, timeouts, and rate limits. Higher counts increase wait time before final failure; this is not a cap on total requests in a task.

### Approval and working directory trust

See [Configure approval modes](../guides/configuration/approval.md) for mode details.

| YAML key | Environment variable | Default | Type, values, and effect |
| --- | --- | --- | --- |
| `approval.default_mode` | `CHRYS_DEFAULT_APPROVAL_MODE` | `manual` | String; `manual`, `auto`, or `bypass`. Does not switch the active session |
| `approval.allow_git_writes` | `CHRYS_APPROVAL_ALLOW_GIT_WRITES` | `true` | Boolean; when `false`, file writes and edits inside Git repositories follow the current approval mode. Cannot be overridden by working directories |
| `approval.auto_review` | `CHRYS_APPROVAL_AUTO_REVIEW` | `direct` | String; `direct` (Direct review) or `formal` (Individual risk checks); applies only in `auto` mode. Cannot be overridden by working directories; invalid values use `direct`. See [Choose how automatic review works](../guides/configuration/approval.md#choose-how-automatic-review-works) |
| `approval.baseline_learning_interval_replies` | `CHRYS_APPROVAL_BASELINE_LEARNING_INTERVAL_REPLIES` | `0` | User settings only. Set how many replies the main agent must save between learning runs. For example, `3` starts learning after every three saved replies. Learning processes withdrawals and suggests rules for you to enable. `0` turns automatic learning off. If you edit the settings file, run `/reload` when idle. See [Turn on automatic learning](../guides/configuration/approval.md#turn-on-automatic-learning). |
| `approval.timeout_seconds` | `CHRYS_APPROVAL_TIMEOUT_SECONDS` | `0` | Integer; seconds to wait for human approval in TUI and ACP (`0` or negative clamped to `0` disables timeout). Timeout rejects the tool call. Takes effect after restart |
| `ui.approval.defer_while_judging` | None | `true` | Boolean; in `auto` mode, open the TUI approval dialog only if the judge flags a call or fails (`false` opens immediately while judging). Ignored by `icode acp` and `icode run` |
| `ui.prompt_shortcuts.direct_send` | None | `false` | Boolean; in the TUI, pressing **Enter** on an exact typed, ready prompt shortcut sends without previewing, immediately running `` !`command` `` without tool approval (including working-directory/workspace shortcuts, which have no separate trust toggle, and arguments/pasted text) and applying session agent/model switches. Choosing a suggestion, **Tab**, and missing arguments still expand. User settings only; ignored by `icode acp` and `icode run` |
| `workdir.config_enabled` | None | `false` | Boolean; load `.chrys/settings.yaml` from each session's primary working directory (must be set in user settings) |
| `workdir.hooks_enabled` | None | `false` | Boolean; load hooks from `.chrys/hooks` in the working directory (must be set in user settings; does not affect user-level hooks) |
| `workdir.skills_enabled` | None | `false` | Boolean; load skills from `.agents/skills` in the primary working directory and workspace reference folders (must also be enabled on the agent; workflow nodes skip reference-folder skills) |

Running `/approval bypass` switches to bypass mode and saves it as default. When `CHRYS_DEFAULT_APPROVAL_MODE` is set, it overrides the default at startup and appears read-only in Settings; the TUI warns whenever it starts in bypass mode.

The three working-directory toggles are independent and off by default; iCode notifies you if a working directory contains disabled items. See [Configure and write hooks](../guides/extensions/hooks.md) and [Install and use skills](../guides/extensions/skills.md).

### Sessions and file recovery

| YAML key | Environment variable | Default | Type, values, and effect |
| --- | --- | --- | --- |
| `session.title.auto` | `CHRYS_SESSION_TITLE_AUTO` | `true` | Boolean; automatically generate session titles with extra model requests (stops once a title is set manually) |
| `storage.session_root_dir` | `CHRYS_SESSION_ROOT_DIR` | Unset | Path string; root directory for session storage (defaults to user config directory; sessions live under its `sessions` subdirectory). Supports `~`; absolute path recommended |
| `rollback.snapshots_keep` | `CHRYS_ROLLBACK_SNAPSHOTS_KEEP` | `20` | Integer; rollback snapshots retained per session (minimum `1`); older snapshots are pruned |
| `mutations.snapshot.max_file_mb` | `CHRYS_MUTATION_SNAPSHOT_MAX_FILE_MB` | `50` | Integer; per-file backup size limit in MiB (`0` or negative removes limit). Larger files are still recorded as modified, without content backup for diff or restore |
| `mutations.snapshot.skip_binary` | `CHRYS_MUTATION_SNAPSHOT_SKIP_BINARY` | `true` | Boolean; skip backing up binary file content (size limit still applies when `false`) |
| `mutations.snapshot.max_idle_days` | `CHRYS_MUTATION_SNAPSHOT_MAX_IDLE_DAYS` | `0` | Integer; `0` disables cleanup. Positive values delete file-change backups for sessions idle longer than the specified days (conversation history and `/rollback` snapshots remain, but file restoration and diff previews become unavailable). Skipped for relative session root paths; deleted backups cannot be recovered. Takes effect after restart |

Changing `storage.session_root_dir` does not move existing sessions; if the path is unavailable, iCode warns and falls back to the default location. See [Move session storage](../guides/daily-use/sessions.md#migrate-session-storage).

### Tools and working directory changes

| YAML key | Environment variable | Default | Type, values, and effect |
| --- | --- | --- | --- |
| `tools.search.respect_gitignore` | None | `true` | Boolean; apply `.gitignore` rules to `grep` and `glob`. Hidden paths and other ignore files (such as `.ignore`) still apply when `false` |
| `tools.image.send_limit_kb` | `CHRYS_IMAGE_SEND_LIMIT_KB` | `256` | Integer, `32`–`3072` (clamped); maximum file size in KB per image sent to the model. Larger images—including earlier ones in the session on subsequent turns—are compressed to JPEG within this limit |
| `tools.ask_user.inline` | `CHRYS_ASK_USER_INLINE` | `false` | Boolean; render agent questions inline in the TUI conversation instead of a modal dialog |
| `tools.ask_user.timeout_seconds` | `CHRYS_ASK_USER_TIMEOUT_SECONDS` | `900` | Integer or `null`; seconds to wait for an answer before returning a timeout to the agent (`0`, negative, or `null` in user YAML waits indefinitely) |
| `tools.result.ceiling_tokens` | `CHRYS_TOOL_RESULT_CEILING_TOKENS` | `64000` | Integer; maximum tokens for a single tool result passed to the model (`0` disables limit; positive minimum `2000`; negative invalid) |
| `workspace.change_notice.enabled` | `CHRYS_WORKSPACE_CHANGE_NOTICE` | `true` | Boolean; give the agent a summary of working-directory file changes (agent and external) since the previous prompt |
| `workspace.change_notice.max_entries` | `CHRYS_WORKSPACE_CHANGE_NOTICE_MAX_ENTRIES` | `50` | Integer, `1`–`100`; maximum entries in the change summary |
| `mutations.parallel_implicit_tools` | `CHRYS_PARALLEL_IMPLICIT_TOOLS` | `true` | Boolean. Allows parallel shell and skill script calls within a session, including in workflow agent nodes. Set to `false` to serialize these calls for easier attribution. Commands moved to the background can still run alongside later calls. |
| `mutations.coordination.enabled` | `CHRYS_MUTATION_COORDINATION` | `true` | Boolean; help distinguish file changes made by separate iCode sessions sharing a working directory |

Individual tools may enforce their own output caps (such as MCP results, skill resources, and the 32 MiB per-stream cap for shell commands and skill scripts); setting `tools.result.ceiling_tokens` to `0` does not override those limits.

### Web tools

These keys configure `web_search` and `web_fetch` (disabled by default and must also be enabled on an agent). They have no environment variables and can only be set in user `settings.yaml` (not in working-directory settings). See [Configure web tools](../guides/configuration/web-tools.md).

Origin lists accept a YAML list or a JSON array string (the format the TUI writes) of exact origins (`scheme://host[:port]`, e.g. `https://docs.example.com`) with no paths, queries, credentials, or wildcards. Invalid values are reported and ignored.

| YAML key | Default | Type, values, and effect |
| --- | --- | --- |
| `tools.web_search.mode` | `auto` | String or Boolean; `auto` or `off`. In `auto` mode, agents without a configured search provider use Exa's public endpoint `https://mcp.exa.ai/mcp`. Agent profile takes precedence |
| `tools.web_search.num_results` | `8` | Integer, `1`–`20`; default number of search results. Agent profile takes precedence |
| `tools.web_search.timeout_seconds` | `30` | Integer, `1`–`120`; search deadline in seconds. Agent profile takes precedence |
| `tools.web_search.custom_endpoints` | `[]` | List of `{"url": "...", "credential_env_names": ["..."]}` objects authorizing `custom_http` search endpoints and the environment variables they may read (unique URLs) |
| `tools.web_search.private_origins` | `[]` | Origin list; search endpoints allowed to resolve to private/non-public addresses |
| `tools.web_search.http_origins` | `[]` | Origin list; search endpoints allowed over plain `http://` |
| `tools.web_fetch.mode` | `on` | String or Boolean; `on` or `off`. Agent profile takes precedence |
| `tools.web_fetch.max_tokens` | `16000` | Integer, `1`–`64000`; maximum tokens returned per fetched page. Agent profile takes precedence |
| `tools.web_fetch.timeout_seconds` | `60` | Integer, `1`–`120`; fetch deadline in seconds. Agent profile takes precedence |
| `tools.web_fetch.private_origins` | `[]` | Origin list; non-public origins `web_fetch` may access |
| `tools.web_fetch.http_origins` | `[]` | Origin list; plain `http://` origins `web_fetch` may access |
| `tools.web_fetch.allowed_origins` | `[]` | Origin list; when non-empty, `web_fetch` reads only from these origins |
| `tools.web_fetch.denied_origins` | `[]` | Origin list; origins `web_fetch` never reads (takes precedence over all other lists) |
| `tools.web_egress.proxy_url` | Unset | String; `http://` or `https://` proxy origin used exclusively by web tools (no credentials or path, e.g. `http://proxy.example.com:8080`). Web tools ignore `HTTP_PROXY` / `HTTPS_PROXY` |
| `tools.web_egress.proxy_dns` | `local` | String; `local` (resolve locally and connect only to verified public IPs) or `remote` (delegate resolution to the proxy). Effective only when `proxy_url` is set. See [Use a fake-IP proxy](../guides/configuration/web-tools.md#use-a-fake-ip-proxy) |

For example, using the DeepSeek Search API requires authorizing `https://api.deepseek.com/v1/tools/search` and listing `DEEPSEEK_API_KEY` in `credential_env_names`.

### Context and trajectory analysis

No environment variables exist for these keys.

| YAML key | Default | Type, values, and effect |
| --- | --- | --- |
| `context.warn_threshold_pct` | `0.5` | Number, `0`–`1`; fraction of the context window at which the agent receives a high-usage notice (re-triggers only after dropping below and crossing again). Default 50%; does not alter automatic compaction |
| `trajectory.verify_commands` | Built-in list of common test/check commands | String; comma-separated command terms (e.g. `"pytest,ruff,npm test"`) used to classify verification actions in trajectory analysis. Replaces the entire list; does not execute commands |

### Notifications

All keys below are booleans defaulting to `true`, have no environment variables, and control TUI notifications:

| YAML key | Effect |
| --- | --- |
| `notifications.enabled` | Master switch for notifications |
| `notifications.delivery.desktop` | Show desktop notifications |
| `notifications.delivery.sound` | Play notification sound |
| `notifications.suppress_when_focused` | Suppress notifications while iCode is focused |
| `notifications.events.approval_required` | Notify when approval is required |
| `notifications.events.ask_user` | Notify when the agent asks a question |
| `notifications.events.turn_complete` | Notify when a turn completes |
| `notifications.events.turn_error` | Notify when a turn fails |

A notification fires only when the master switch, the event switch, and at least one delivery method are enabled and iCode is not suppressed by focus. Turning off the master switch preserves individual settings.

### Diagnostics and telemetry

**Raw HTTP logs may contain full conversations and plaintext credentials.** Enable only while troubleshooting. See [Diagnostics settings](../guides/configuration/settings.md#diagnostics).

| YAML key | Environment variable | Default | Type, values, and effect |
| --- | --- | --- | --- |
| `log.raw_http_capture` | `CHRYS_DEBUG_LLM_RAW_HTTP_LOG` | `false` | Boolean; write raw model HTTP requests and responses to `llm_raw_http.jsonl` in the session directory |
| `otel.enabled` | `CHRYS_OTEL` | `false` | Boolean; enable OpenTelemetry export |
| `otel.endpoint` | `CHRYS_OTEL_ENDPOINT` | Unset | String; telemetry collector endpoint. Without any endpoint, traces and logs save locally; standard `OTEL_*` variables take precedence. Configuring an endpoint disables local storage with no fallback on failure |
| `otel.sensitive_data` | `CHRYS_OTEL_SENSITIVE_DATA` | `false` | Boolean; include prompts, model responses, tool arguments, and results (may contain private data) |

See the [OpenTelemetry reference](./opentelemetry.md) for full details.

## Source precedence

Each key resolves independently to the first valid value in this order (working-directory values must also satisfy [Working-directory settings](#working-directory-settings)):

| Priority | Source |
| --- | --- |
| 1 | Explicit in-session choice, CLI flags, or entry-point fixed behavior |
| 2 | Environment variables present at process startup |
| 3 | Enabled and permitted working-directory settings |
| 4 | User settings |
| 5 | Built-in defaults |

iCode does not load `.env` files from the working or configuration directory. Export API keys, proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`), `OTEL_*` variables, and placeholder variables in the launch environment and restart iCode.

## Value syntax and invalid values

- **Booleans**: write `true` or `false` in YAML. Environment variables accept `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off` (case-insensitive; exceptions are noted per key).
- **Integers**: out-of-range values on bounded keys are clamped; keys disallowing negatives reject them. Special meanings of `0` or negative values are noted per key.
- **Omitted/empty values**: omitted keys and empty strings generally do not override. Delete a key from a file to clear that layer (lower-priority sources may still apply).
- **`null`**: accepted on "Integer or `null`" keys; `null` in a working-directory file does not override.
- **Unknown and invalid values**: unknown keys are reported and ignored. Most invalid values are ignored so resolution continues to lower-priority sources. However, security-, approval-, and sensitive-logging-related keys (`approval.default_mode`, `approval.auto_review`, `tools.result.ceiling_tokens`, `log.raw_http_capture`, and `otel.sensitive_data`) fall back directly to their built-in safe defaults on an invalid value without checking lower-priority sources.

## Working-directory settings

Working-directory settings are disabled by default. Enable them in user `settings.yaml` (or in TUI under "Settings → Safety → Load working directory settings"):

```yaml
workdir:
  config_enabled: true
```

Working-directory files may only set the keys below. Keys with an override direction are checked against user YAML (or the built-in default—or entry-point default for `llm.retry.max_transient`—if unset). Environment variables are excluded from this check and always take precedence.

| Key allowed in working directory settings | Allowed override direction |
| --- | --- |
| `llm.retry.max_transient` | Reduce or keep the retry count only |
| `tools.result.ceiling_tokens` | Lower or keep the limit only (`0` for unlimited is allowed only if user settings already set `0`) |
| `session.title.auto` | Disable only; cannot re-enable if disabled by user |
| `mutations.parallel_implicit_tools` | Disable only; cannot re-enable if disabled by user |
| `mutations.coordination.enabled` | Enable only; cannot disable if enabled by user |
| `workspace.change_notice.enabled` | Enable only; cannot disable if enabled by user |
| `workspace.change_notice.max_entries` | Override within `1`–`100` |
| `context.warn_threshold_pct` | Override within `0`–`1` |
| `trajectory.verify_commands` | Replace the verification command list |

Web tool keys (`tools.web_search.*`, `tools.web_fetch.*`, `tools.web_egress.*`) are excluded, so a working directory cannot enable web search or expand network access.

Example (`.chrys/settings.yaml`):

```yaml
llm:
  retry:
    max_transient: 3
```

If user settings omit retries, `3` applies; if user YAML sets `1`, `3` is rejected and `1` remains. Disallowed keys, out-of-policy values, and unknown keys are reported and ignored while other valid keys still apply.

## Differences between launch commands

| Launch command | Behavior related to settings files |
| --- | --- |
| `icode` (TUI) | Uses interface, input, and notification settings; default agent from `agent.default_profile` |
| `icode run` | Always bypasses approval and never waits for user input; ignores default approval mode and question timeout |
| `icode acp` | Initial agent and approval mode come from `--agent` and `--approval` (default `Code`, `manual`); questions wait indefinitely unless `--ask-user-timeout` is set |
| `icode serve` | Serves the TUI in a browser; reads config files and environment variables from the host running the service |

## When a setting does not take effect

1. Verify the file path, save, and run `/reload` (or restart for startup-only settings).
2. Check for higher-priority sources (environment variables or CLI flags).
3. For working-directory settings, verify loading is enabled in user settings and the key/direction is allowed.
4. Check startup or `/reload` warnings against [Value syntax and invalid values](#value-syntax-and-invalid-values).
