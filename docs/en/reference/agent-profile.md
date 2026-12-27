# Agent profile reference

An agent profile is a local YAML file defining an agent's name, instructions, model, tools, approval policy, skills, memory, compaction, and sub-agents. This page documents loading rules and all public fields, defaults, and constraints.

To configure agents in the TUI, see [Configure agents](../guides/configuration/agents.md). Use this reference when editing YAML directly.

## User agent profile directory

User agent profiles live in:

| Platform | Directory |
| --- | --- |
| macOS / Linux | `~/.chrys/agents/` |
| Windows | `%APPDATA%\chrys\agents\` |

iCode loads non-hidden `.yaml` and `.yml` files in this directory. Use UTF-8 encoding. Invalid profiles are skipped with a startup warning without blocking other profiles.

Files load at startup and on `/reload`. After manual edits, run `/reload` while idle or restart iCode.

## Profile naming and normalization

Every profile requires `name`. Because `name` becomes the filename, it must be a valid cross-platform filename (no path separators, colons, control characters, or `* ? " < > |`; not `.`, `..`, or a Windows reserved device name).

On load, iCode normalizes user profile files (back up originals first if you want to keep comments or layout):

- Files not named `<name>.yaml` are renamed to `<name>.yaml` (converting `.yml` to `.yaml`).
- Profiles missing `id` receive an auto-generated stable ID and are rewritten (without preserving comments or formatting).
- If another profile already uses `<name>.yaml`, the conflicting file is skipped and renamed with a `.conflict` suffix.

To keep both conflicting profiles, edit one to give it a new `name`, remove its `id`, restore the `.yaml` extension, and restart iCode so it gets a new ID.

## Override built-in agents

Built-in agent names are `Code`, `QA`, `Explore`, and `General`. Saving edits to a built-in agent in the TUI—or creating a same-named YAML file in the [user agent profile directory](#user-agent-profile-directory)—overrides that built-in agent.

In a built-in override, `instructions` and `compaction.last_words_template` always come from the installed built-in version; all other fields come from the user file (not merged with built-in defaults). Clone a built-in agent with a new name and ID to customize its prompts. Delete the user file and restart to restore the built-in profile.

## Basic profile example

`name` is required; setting `display_name`, `description`, and `instructions` is recommended. Example `Reviewer.yaml`:

```yaml
name: Reviewer
display_name: Code review
description: Check code quality and potential defects
instructions: |
  Read the relevant code and tests.
  Prioritize defects that affect users, and include file locations.
tools:
  builtins:
    - filesystem.read
    - search
```

Omitting `id` lets iCode generate and write back a stable ID on first load. Save the file in the [user agent profile directory](#user-agent-profile-directory) and verify it loads:

```bash
icode agent list
```

If "Code review" appears, the profile loaded; otherwise check startup logs for parsing or validation warnings.

## Top-level fields

> **YAML type rules**: Quote purely numeric or boolean values in string fields (e.g. `id: "123"`, `display_name: "2024"`). Use standard YAML `true`/`false` for booleans and YAML lists for list fields. Invalid types or out-of-range values cause the entire profile to be skipped.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | String | Required | Profile name and canonical filename stem; referenced by sub-agents. |
| `id` | String | Auto-assigned | Stable 12-hex-character identifier (reuses the built-in ID when matching a built-in name). Remove `id` when copying a profile to create a new one. |
| `display_name` | String | Empty | Display name. |
| `description` | String | Empty | Purpose summary; also used as default `tool_description` when referenced as a sub-agent. |
| `sub_agent_only` | Boolean | `false` | If `true`, cannot be selected as the main agent (callable as sub-agent only). Forced `true` for external ACP agents. |
| `instructions` | String or list of strings | Empty | Primary instructions for built-in-type agents (lists join one item per line). Ignored by external ACP agents. |
| `model` | Object | `{}` | Model binding. See [model](#model). |
| `tools` | Object | `{}` | Built-in tools, MCP, shell filtering, and web tools. See [tools](#tools). |
| `extensions` | List of strings | `[]` | Python extension IDs to load. See [extensions](#extensions). |
| `approval` | Object | See below | Initial approval levels for tool calls. See [approval](#approval). |
| `skills` | Object | See below | Skill sources and inline skills. See [skills](#skills). |
| `memory` | Object | `{}` | Reference files loaded automatically. See [memory](#memory). |
| `compaction` | Object | See below | Context compaction settings. See [compaction](#compaction). |
| `sub_agents` | Object | See below | Callable sub-agents. See [sub_agents](#sub_agents). |
| `acp` | Object | Disabled | Marks the profile as an external ACP agent (including `acp: {}` or empty value, though `command` is required to start). See [acp](#acp). |

## model

Bind the agent to a specific model profile:

```yaml
model:
  profile_id: 0123456789ab
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `profile_id` | String | Empty | Target model profile ID (run `icode model list` to inspect IDs). |

If omitted, empty, or not found (logged as a warning), the main agent uses the active session model and a sub-agent inherits its parent's active model. See [Configure models](../guides/configuration/models.md).

## tools

```yaml
tools:
  builtins:
    - filesystem.read
    - search
    - shell
  mcp: []
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `builtins` | List of strings | `[]` | Built-in tool kinds to enable (rows marked "Yes" in [Overview of kinds and names](./tool-kinds-and-names.md#overview-of-kinds-and-names)). Built-in agents exclude `web_search` and `web_fetch`; every agent has `sleep` automatically. |
| `mcp` | List of objects | `[]` | MCP server configurations. See [tools.mcp](#toolsmcp). |
| `shell_filter` | String or object | Unset (unrestricted) | Restricts executable shell commands. See [tools.shell_filter](#toolsshell_filter). |
| `web_search` | Object | Unset (user settings) | `web_search` mode and providers. See [tools.web_search](#toolsweb_search). |
| `web_fetch` | Object | Unset (user settings) | `web_fetch` mode and limits. See [tools.web_fetch](#toolsweb_fetch). |

### tools.mcp

Each entry defines one MCP server. `name` (case-insensitively unique within the profile) and `transport` are required; HTTP needs `url` and STDIO needs `command`.

STDIO example:

```yaml
tools:
  mcp:
    - name: local-server
      transport: stdio
      command: python
      args: ["-m", "example_mcp_server"]
      env:
        API_KEY: "{{MCP_API_KEY}}"
        LOG_LEVEL: info
```

HTTP example:

```yaml
tools:
  mcp:
    - name: remote-server
      transport: http
      url: https://example.com/mcp
      headers:
        Authorization: "Bearer {{MCP_API_TOKEN}}"
```

`env` and `headers` support literal values, `{{ENV_VAR}}`, and `{{!command}}` (see [Get an API key from a command](../guides/configuration/models.md#get-an-api-key-from-a-command)). Missing/empty variables or failed commands fail server connection; for `headers`, placeholders resolve only when `resolve_header_templates` is `true`.

| Field | Type | Default | Applies to | Description |
| --- | --- | --- | --- | --- |
| `name` | String | Required | All | Server name in this profile. |
| `transport` | `http` or `stdio` | Required | All | Transport type. |
| `enabled` | Boolean | `true` | All | Whether to connect and expose this server. |
| `description` | String | Empty | All | User note (not sent to the agent). |
| `tool_name_prefix` | String | Empty | All | Prepends `<prefix>_` to tool names. Letters, digits, underscores, and hyphens only; must start and end with a letter or digit. Full prefixed tool name max 64 chars (prefix max 49 chars with on-demand loading). |
| `allowed_tools` | List of strings or `null` | `null` | All | `null` allows all tools; `[]` allows none; a list allows only those tools. |
| `use_progressive_disclosure` | Boolean | `false` | All | Load allowed tools on demand (cannot be `true` when `allowed_tools` is `[]`). |
| `always_load` | List of strings | `[]` | All | Initially visible tools when loading on demand (must be subset of `allowed_tools`; must be empty if disabled). |
| `load_prompts` | Boolean | `true` | All | Expose server prompt templates as tools. |
| `expose_instructions` | Boolean | `true` | All | Include server instructions in model context. |
| `timeout` | Positive integer or `null` | `null` | All | Per-request timeout in seconds (`null` = 30s; must be `> 0`). |
| `max_tool_result_tokens` | Integer or `null` | `null` | All | Max text tokens per tool call (`null` = `8000`, `0` = unlimited, positive integer `>= 100`). |
| `command` | String | Empty | STDIO | Executable name or path (do not include arguments here). |
| `args` | List of strings | `[]` | STDIO | Process arguments. |
| `cwd` | String | Empty | STDIO | Working directory (defaults to session working directory; supports relative paths, `~/`, absolute paths, and `{{ENV_VAR}}`; no `{{!command}}` or NUL). See [Choose a working directory](../guides/extensions/mcp.md#choose-a-working-directory). |
| `env` | String map | `{}` | STDIO | Process environment variables (ignored for HTTP). |
| `encoding` | String or `null` | `null` | STDIO | STDIO stream encoding (usually omitted). |
| `url` | String | Empty | HTTP | Server URL starting with `http://` or `https://`. |
| `headers` | String map | `{}` | HTTP | HTTP request headers. |
| `resolve_header_templates` | Boolean | `true` | HTTP | Resolve `{{ENV_VAR}}` and `{{!command}}` in headers (`false` sends verbatim). |
| `verify_ssl` | Boolean | `true` | HTTP | Verify TLS certificates. |
| `bypass_proxy` | Boolean | `false` | HTTP | Bypass environment HTTP/HTTPS proxies. |
| `terminate_on_close` | Boolean or `null` | `null` | HTTP | Request remote session termination on close (`null` = `true`). |

Use original server tool names in `allowed_tools` and `always_load`. `tool_name_prefix` changes the names used by the agent and `approval.overrides`; see [MCP tool names](./tool-kinds-and-names.md#mcp-tool-names). See [Connect MCP servers](../guides/extensions/mcp.md) for testing and setup.

### tools.shell_filter

Applies only to `shell` tools (omitting or setting `unrestricted` disables filtering). Shell calls pass through [approval](#approval) first, then `shell_filter`; blocked commands return a tool error without starting a shell process.

Presets can be written directly or under `preset`:

```yaml
tools:
  shell_filter: read_only
```

```yaml
tools:
  shell_filter:
    preset: read_only
```

| Preset | Behavior |
| --- | --- |
| `read_only` | Allows only commands in the built-in list (e.g. `ls`, `cat`, `rg`, `git`, `python`, `curl`, PowerShell `Get-Content`) and blocks unquoted redirections and command substitutions. Does not inspect arguments, subcommands, or scripts—**not a read-only guarantee or security sandbox**. |
| `unrestricted` | No shell filtering (same as omitting). |

Only the preset names above are valid; any other value causes the profile to be skipped.

Custom object form:

```yaml
tools:
  shell_filter:
    mode: whitelist
    commands: [git, rg]
    allow_redirections: false
    allow_subshells: false
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `preset` | `read_only`, `unrestricted`, or empty | Empty | Selects a preset, overriding custom fields. |
| `mode` | `whitelist` or `blacklist` | `whitelist` | `whitelist` allows only `commands`; `blacklist` blocks `commands`. |
| `commands` | List of strings | `[]` | Executable names (case-sensitive; full path if invoking by absolute path). Empty disables filtering. |
| `allow_redirections` | Boolean | `true` | Allow unquoted `>`, `>>`, and `<`. |
| `allow_subshells` | Boolean | `true` | Allow unquoted `$()` and backtick substitutions. |

Compound commands joined by `|`, `&&`, `||`, or `;` are checked segment by segment; every command must pass. For example, the config above allows `rg foo .` and blocks `rg foo . | less`.

### tools.web_search

Configures `web_search` (effective only when `builtins` includes `web_search`); omitted fields inherit [web tool user settings](./settings.md#web-tools). See [Configure web tools](../guides/configuration/web-tools.md).

```yaml
tools:
  builtins: [filesystem.read, search, web_search]
  web_search:
    mode: auto
    fallback_chain: [primary, backup]
    num_results: 8
    timeout_seconds: 30
    providers:
      primary:
        type: tavily
        api_key_env: TAVILY_API_KEY
      backup:
        type: duckduckgo_html
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `auto`, `provider`, `off`, or Boolean | User setting (`auto`) | `auto`: uses Exa public endpoint if no providers are configured, otherwise requires `fallback_chain`; `provider`: uses a single `provider` (disallows `fallback_chain`); `off`: disables search. `true` = `auto`, `false` = `off`. |
| `provider` | String | Unset | Provider ID from `providers` for `provider` mode. |
| `fallback_chain` | List of strings | Unset | Ordered provider IDs from `providers` for `auto` mode (max 5, unique). |
| `providers` | Object | Unset | Provider map keyed by ID (starts with lowercase letter; lowercase letters, digits, `_`, `-`; max 64 chars). |
| `num_results` | Integer | User setting (`8`) | Default results per search, `1`–`20`. |
| `timeout_seconds` | Integer | User setting (`30`) | Search deadline in seconds, `1`–`120`. |

Mode/field mismatches (such as `provider` mode without `provider` or referencing an unknown ID) leave the agent without web tools and show a warning.

Fields per `providers` entry:

| Field | Applies to | Description |
| --- | --- | --- |
| `type` | All | Required. Keyless: `exa_mcp`, `bing_html`, `duckduckgo_html`, `keenable`; API-key: `tavily`, `brave`, `exa`; custom: `custom_http`. |
| `api_key_env` | `tavily`, `brave`, `exa` | Required environment variable holding the API key (no other fields allowed). |
| `preset` | `custom_http` | `searxng` or `serpapi` request/response defaults (`serpapi` also sets `endpoint` and `auth`); explicit fields override. |
| `endpoint` | `custom_http` | Search endpoint URL (must also be authorized with its env vars in `tools.web_search.custom_endpoints`). |
| `method` | `custom_http` | `GET` (default) or `POST`. |
| `auth` | `custom_http` | `location` (`header`, `query`, or default `none`), `name`, `key_env`, optional `prefix` (e.g. `"Bearer "`). Header `name` must be `Authorization`, `X-API-Key`, or `X-Subscription-Token`. |
| `headers` | `custom_http` | Only `Accept` and `Content-Type` (`application/json`); pass keys via `auth`. |
| `request` | `custom_http` | `query_params` and `POST` `json`. Supports `{$input: query}`, `{$input: limit}`, `{$input: allowed_domains}`, `{$input: blocked_domains}`, and `{$env: NAME}`. |
| `response` | `custom_http` | JSON Pointers: `results_pointer` and `url_pointer` (required without preset), plus optional `title_pointer` and `snippet_pointer`. |

`exa_mcp`, `bing_html`, `duckduckgo_html`, and `keenable` accept only `type`. See [DeepSeek Search API](../guides/configuration/web-tools.md#deepseek-search-api) for a full `custom_http` example.

### tools.web_fetch

Configures `web_fetch` (effective only when `builtins` includes `web_fetch`); omitted fields inherit [web tool user settings](./settings.md#web-tools).

```yaml
tools:
  builtins: [filesystem.read, search, web_search, web_fetch]
  web_fetch:
    mode: on
    max_tokens: 16000
    timeout_seconds: 60
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `on`, `off`, or Boolean | User setting (`on`) | `on` (`true`) enables; `off` (`false`) disables. |
| `max_tokens` | Integer | User setting (`16000`) | Max tokens per fetched page, `1`–`64000`. |
| `timeout_seconds` | Integer | User setting (`60`) | Fetch deadline in seconds, `1`–`120`. |

Proxies, origin lists, and custom endpoint grants can only be set in user settings; see [Web tools](./settings.md#web-tools).

## extensions

```yaml
extensions:
  - tracker
```

Ordered list of [Python extension](../guides/extensions/python-extensions.md) IDs to load. Uninstalled extensions remain in the list and are skipped with a warning at startup.

## approval

Sets the **initial approval level** for tool calls (whether a call enters approval). Once a call requires approval, the session's **approval mode** decides how it is handled.

| Field | Type | Description |
| --- | --- | --- |
| `default` | `auto`, `require`, or `skip` | Level used when no override matches. |
| `overrides` | Object | Per-kind or per-tool overrides. |

Default when `approval` is omitted:

```yaml
approval:
  default: auto
  overrides:
    shell: require
    filesystem.write: require
    todo: skip
```

### Approval levels

| Value | Behavior |
| --- | --- |
| `require` | Initially requires approval. |
| `auto`, `skip` | Initially does not require approval (identical behavior). |

Resolution flow for a tool call:

1. Determine initial level from `default` and `overrides`.
2. Apply safety rules: shell commands and file operations touching sensitive targets are upgraded to require approval; known-safe read-only shell commands and non-sensitive writes inside a session Git repository may run directly (disable **Allow file edits in Git repositories** in Settings to apply the approval mode to those writes).
3. If approval is still required, apply the active session approval mode (manual confirmation, judge model, or bypass). See [Configure approval modes](../guides/configuration/approval.md).

### Override rules

See [Tool kinds and names](./tool-kinds-and-names.md) for available kinds and names. `overrides` keys match in this order of precedence (independent of YAML order):

1. `<tool_kind>.<tool_name>` (e.g. `filesystem.write.write_file`)
2. `<tool_name>` (e.g. `write_file`)
3. `<tool_kind>` (e.g. `shell`)
4. `default`

A key equal to a tool kind always targets that kind; to target a tool whose name matches a kind (such as an MCP tool named `search`), use `<kind>.<name>` (e.g. `mcp.search`). Exception: `web_search` and `web_fetch` match both the built-in kind and any tool with that name (such as an MCP tool named `web_search`).

Example:

```yaml
approval:
  default: auto
  overrides:
    filesystem.write: require
    filesystem.write.write_file: auto
```

Here `write_file` gets `auto`, other write tools get `require`, and remaining tools get `default` (`auto`).

Omitting `overrides` applies the default overrides (`shell: require`, `filesystem.write: require`, `todo: skip`); setting `overrides: {}` clears them.

The following require approval by default even when `default: auto`, unless explicitly overridden:

- `run_skill_script` (override via `skill`, `run_skill_script`, or `skill.run_skill_script`)
- `web_search` and `web_fetch` tools
- [Python extension](../guides/extensions/python-extensions.md) tools not marked safe by their author (override via `extension.<id>` or tool name)

## skills

```yaml
skills:
  paths:
    - ./team-skills
  script_timeout: 300
  script_extensions: [.py, .sh, .ps1]
  auto_load_user_agents_skills: true
  auto_load_cwd_agents_skills: true
  inline:
    - name: release-notes
      description: Draft user-facing release notes from commits
      instructions: |
        Read the changes and group them into additions, fixes, and compatibility changes.
      resources:
        - name: style-guide
          description: Release note writing guidelines
          content: |
            Use short headings and describe only changes users can observe.
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `paths` | List of strings | `[]` | Additional skill roots (searched up to 2 subdirectories deep for `SKILL.md`; supports relative working-directory paths and `~`). |
| `inline` | List of objects | `[]` | Inline skills defined directly in YAML; see below. |
| `script_timeout` | Positive integer | `300` | Max skill script runtime in seconds. |
| `script_extensions` | List of strings | `[.py, .sh, .ps1]` | Allowed script extensions (interpreters must be installed). |
| `auto_load_user_agents_skills` | Boolean | `true` | Load the shared user-level Agent Skills directory. |
| `auto_load_cwd_agents_skills` | Boolean | `true` | Load `.agents/skills` from the working directory and workspace reference folders (also requires `workdir.skills_enabled` in settings; workflow nodes skip reference folders). |

The iCode user skills directory always loads; the other auto-loaded directories are controlled by `auto_load_*`. See [Skill installation locations](../guides/extensions/skills.md#skill-installation-locations).

Precedence for duplicate skill names (highest to lowest): `paths` (in order) > iCode user directory > shared user Agent Skills directory > working directory > workspace reference folders (in order) > `inline` (in order). Avoid duplicate names within a single search root.

> **Note**: Skill scripts run locally. When enabled, the [process sandbox](../guides/configuration/file-sandbox.md) limits their file access. Inspect `SKILL.md` and scripts before enabling any skill source.

### skills.inline

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | String | Required | 1–64 chars: lowercase letters, digits, and hyphens (no leading, trailing, or consecutive hyphens). |
| `description` | String | Required | Non-empty, max 1024 chars; tells the agent when to load the skill. |
| `instructions` | String or list of strings | Empty | Instructions given to the agent on load (lists join one item per line). |
| `resources` | List of objects | `[]` | Inline text resources; see below. |

| `resources` field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | String | Required | Resource identifier (not a path); keep unique ignoring case within a skill. |
| `description` | String | Empty | Purpose description. |
| `content` | String | Empty | Text content; empty entries are ignored. |

Inline skills cannot attach files or run scripts; use a directory skill for those. See [Install and use skills](../guides/extensions/skills.md).

## memory

```yaml
memory:
  files:
    - AGENTS.md
    - docs/working-directory-context.md
  folders:
    - docs/reference
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `files` | List of strings or `null` | `[]` | Individual `.md` or `.txt` files (`null` loads none). |
| `folders` | List of strings or `null` | `[]` | Directories scanned for `.md` and `.txt` files (`null` loads none). |

Paths may be absolute or relative to the working directory (relative paths cannot escape the working directory). Main agents and workflow agent nodes load memory; sub-agents do not. See [Configure memory](../guides/configuration/memory.md) for depth, file count, and token limits.

## compaction

Configures continuation summaries (Last Words) generated when compacting the current task; does not affect earlier tool-result or turn summaries.

```yaml
compaction:
  last_words_template: |
    Prioritize reproduction steps, key logs, and hypotheses that still need verification.
  last_words_max_output_tokens: 20000
  phase4_side_call_token_budget: -1
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `last_words_template` | String | Empty | Extra instructions appended to iCode's fixed Last Words prompt to highlight task-specific context. |
| `last_words_max_output_tokens` | Integer | `20000` | Max output tokens for Last Words (capped by the model profile's output limit). |
| `phase4_side_call_token_budget` | Integer or `null` | `-1` | Cumulative estimated input token budget for Last Words calls within a turn (`-1`/`null` = unlimited, `0` = disabled, positive integer = cap; min `-1`). |

Compaction thresholds are calculated automatically from the model's context window, max output tokens, and safety margin. See [Configure context compaction](../guides/configuration/compaction.md).

## sub_agents

```yaml
sub_agents:
  max_total_concurrency: 3
  agents:
    - profile: Explore
      tool_name: explore
      tool_description: Search and analyze relevant code
      max_concurrency: 3
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `max_total_concurrency` | Positive integer | `3` | Maximum concurrent calls across all sub-agents. |
| `agents` | List of objects | `[]` | Callable sub-agent definitions. |
| `agents[].profile` | String | Required | Use a loaded agent’s `name`. A missing `profile` causes a configuration error. A parent cannot reference itself. Give each use of the same profile a distinct alias. |
| `agents[].tool_name` | String | Sub-agent `name` | Invocation alias for `sub_agent`. Use a single line with no surrounding whitespace and a unique alias within this parent. |
| `agents[].tool_description` | String | Sub-agent `description` | Helps the parent decide when to invoke this sub-agent. |
| `agents[].max_concurrency` | Positive integer | `3` | Max concurrent calls to this sub-agent. |

Keep existing `tool_name` and `tool_description` values when migrating. Aliases such as `docs-v2`, `code.review` and `代码检查` are valid. For a configuration error, check the reported entry for a missing `profile`, a concurrency limit other than a positive integer, or a duplicate or reserved alias. Built-in names, `web_search` and `web_fetch` are reserved. Update custom prompts, hooks and approval rules when renaming an alias. See [Sub-agent tool names](./tool-kinds-and-names.md#sub-agent-tool-names).

Non-ACP sub-agents inherit their parent's `approval` policy (their own `approval` is ignored) and return their final reply (or all emitted text if the final reply is empty). ACP sub-agents return what [`result_mode`](#acp) specifies. See [Configure sub-agents](../guides/configuration/agents.md#configure-sub-agents-for-an-agent).

## acp

Setting `acp` at the top level makes the profile an external ACP agent (always `sub_agent_only`). Its instructions, model, and tools come from the external process; `instructions`, `model.profile_id`, `tools`, `extensions`, `skills`, `memory`, `compaction`, `approval`, and `sub_agents` are ignored.

```yaml
name: ExternalReviewer
display_name: External review agent
description: Call an external review program through ACP
acp:
  command: example-agent
  args: [acp]
  env:
    API_KEY: "{{EXAMPLE_API_KEY}}"
  result_mode: last_segment
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `command` | String | Empty | Executable name or path (required to start; no NUL; do not append arguments). |
| `args` | List of strings | `[]` | Process arguments (no NUL). |
| `env` | String map | `{}` | Process environment variables (case-insensitively unique; `CHRYS_ACP_SUBAGENT_DEPTH` is reserved). |
| `cwd` | String | Empty | Working directory (defaults to session working directory; relative paths resolve against it; supports `{{ENV_VAR}}`). |
| `allow_external_cwd` | Boolean | `false` | Allow running outside the session's working directory, additional session folders, and their subdirectories. When `false`, out-of-scope `cwd` prevents startup. Controls startup validation only, not OS file permissions. |
| `session_mode` | String | Empty | Requested external session mode ID. |
| `model_id` | String | Empty | Requested external model ID (best-effort). |
| `config_options` | Object | `{}` | External configuration options (non-empty string keys; string or boolean values). |
| `best_effort_options` | Boolean | `false` | Ignore unsupported session modes and config options instead of failing. |
| `result_mode` | `last_segment` or `transcript` | `last_segment` | Return only the final message segment or the full transcript. |
| `handshake_timeout_seconds` | Number | `30.0` | Startup, init, and session-open timeout in seconds (`> 0`; invalid YAML falls back with warning). |
| `idle_timeout_seconds` | Number | `600.0` | Inactivity timeout in seconds (`0` = no limit; `>= 0`; invalid YAML falls back with warning). |

When `allow_external_cwd` is `false`, allowed directories include the session working directory, workspace reference folders (or ACP client session folders), and their subdirectories.

`command`, `args`, `env` values, and `cwd` support `{{ENV_VAR}}` (missing or empty fails startup); `args` and `env` values also support `{{!command}}` (runs on each launch; not supported in `command` or `cwd`). See [Configure external ACP agents](../guides/extensions/external-acp-agents.md).
