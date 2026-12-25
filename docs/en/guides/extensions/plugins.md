# Plugins and bundles

A plugin lets your team share skills, shortcuts, agents, models, MCP servers, Python extensions, workflows and script Hooks globally or enable them for a single project. For example, you can put your code review guidelines in a skill and add a shortcut that summarizes review findings.

Declare the components in `icode.plugin.yaml`. Run `icode plugin pack` to package the manifest and files into a reproducible **bundle** (`.icode-plugin.zip`). You can install a plugin from a local directory, a local ZIP file, an HTTPS ZIP URL or a Git repository.

Before installing, run `icode plugin validate` to check the manifest and `icode plugin inspect` to review components and dependencies. Neither command runs package code. Choose `user` for global installation or `workdir` for the workspace's primary directory. Use `--out` to preview changes, then confirm and apply them together with `apply`.

Chat and workflows resolve plugin agents, models and tool bindings in their own working directories. If the default plugin agent is disabled, `icode -s` can still restore a session whose saved agent is available. If the plugin registry is missing or unreadable, sessions with active bindings cannot reload, restore or start over in the same working directory with `/new` or `/clear`. Repair the registry before retrying. Sessions and workflows using only native components can continue.

## Minimal manifest

Create `icode.plugin.yaml` in the `review-text/` directory.

```yaml
plugin_api: 1
id: acme/review-text
version: 1.0.0
settings:
  max_findings: {type: integer, default: 10, minimum: 1}
components:
  skill/review:
    path: skills/review
  shortcut/summary:
    path: shortcuts/summary.md
    alias: summary
```

Save the review guidelines in `review-text/skills/review/SKILL.md`.

```markdown
---
name: review
description: Review code changes for behavior that affects users.
---
For each finding, explain what triggers it, how it affects users and how to fix it.
```

In `review-text/shortcuts/summary.md`, write a prompt such as “Summarize the review findings by impact and list the affected files.” A shortcut can have frontmatter delimited by standalone `---` lines. Only the body becomes the template. The manifest and bundled frontmatter use JSON scalar rules and reject duplicate keys, anchors and explicit tags. `on` is a string. Use `true` or `false` for booleans.

The example uses `max_findings` to demonstrate how iCode validates and saves settings. Neither text component reads it. To limit the number of findings in a summary, include the limit in the prompt.

## Selecting components

Run `icode plugin inspect ./review-text` to see which components iCode supports and which it selects by default. Add `--json` to read the following fields.

| Field | Meaning |
| --- | --- |
| `manifest.components[].supported` | Whether iCode supports the component. Use `icode plugin show` to check whether it is active |
| `manifest.components[].default_enabled` | Whether installation selects the component by default |
| `manifest.settings` | Types, defaults and constraints for ordinary settings. Use `configure` to validate and save them |
| `manifest.inputs` | Input names, types, optional flags and declared `kind` values |

Each component's `settings` and `inputs` include keys referenced by bindings. `binding_refs` lists local references. An Agent may use `requires` to make an optional binding mandatory. Dependencies without a binding are unsupported.

By default, installation skips unsupported components and explains why. This includes workflows that require an unsupported agent or model. If a local or imported sub-agent has a dotted ID, uses the built-in tool name `sleep`, or delegates to another sub-agent, iCode skips its parent agent and keeps independent components. If no available components are selected, iCode registers the plugin as inactive. For a component disabled by default, add `--select skill/review` during installation or run `icode plugin enable acme/review-text --scope workdir --select skill/review` afterwards. Repeat the option to select more components. Any unavailable selection cancels the entire operation. You cannot combine `--inactive` with `--select`. Updates and rollbacks keep only previously selected components that are still available.

### Text-only components

- Use managed text skills in the TUI and `icode run`. These skills cannot run scripts.
- Use managed text shortcuts in the TUI. Their templates cannot switch agents or models or run shell commands.
- If a fully qualified command is unavailable, Enter won’t run a similar suggestion. Press Tab to complete the name or select a suggestion with the arrow keys.
- Text components must work independently. Components that depend on settings, inputs or other components cannot be enabled as text-only components.

## Reuse components and resources

Enable the provider first. It can publish only a `public` list of components and resources with no default agent. When a provider publishes components without enabling any roots, updates and re-enabling preserve the empty selection. Use `--select` to enable a new root. Copy the exact origin, revision and tree from the provider's installation into the consuming manifest. The example assumes `acme/common` publishes `mcp/db` and `file/rules`. A private dependency stays in its provider's scope. A provider change or revocation blocks the old binding until you confirm the consumer again.

If the provider has settings in the current working directory, run `icode plugin enable <consumer-id> --scope workdir` there to confirm the bindings of an inherited consumer. It keeps following the user-level component selection.

```yaml
imports:
  common:
    plugin_id: acme/common
    origin: git:https://example.org/common.git
    revision: <revision>
    tree: <tree_sha256>
groups:
  databases:
    - {import: common, ref: mcp/db}
    - import: common
      ref: mcp/db
      as: mirror
      with:
        settings: {prefix: mirror}
        inputs: {token: {input: mirror_token}}
bindings:
  agent/reviewer:
    mcp: [{group: databases}]
    extensions: [{ref: extension/checks}]
  extension/checks:
    resources:
      rules: {import: common, ref: file/rules}
```

Groups expand in order. Repeating an identical binding shares it. Use `as` for another instance of an MCP server or extension. Only keys the provider lists in `instance_settings` and `instance_inputs` can change. The example maps the second server's credential to another declared input on the provider. Bind `prefix` to `tool_name_prefix` to keep the final tool names distinct. To require a named extension instance in a shortcut, use `uses: [{ref: extension/checks, as: audit, tools: [lint]}]`. Omitting `as` selects only the default instance. F2 manages the default instance and shows only shortcuts that use it in the extension preview. `as` leaves exported tool names unchanged. Tool names must be unique within each agent.

In the extension, `ctx.resource_path("rules")` returns a package path. Treat its contents as read-only. A local resource listed in `requires` is also available by its full ID. For an `exec` resource you may replace `path` with `variants`, a list of entries such as `{os: macos, arch: arm64, path: bin/check}`. Selectors are optional. Use `linux`, `macos` or `windows`, normalized architecture names such as `amd64` and `arm64`, and optionally `abi` (the libc name on Linux, the OS name elsewhere). Include the files for every declared variant. Exactly one variant must match the current host. Package-level `requires_features` also applies to resources imported by other plugins. Selecting a resource never launches a program.

## Give Code a project MCP server

Create `review-kit/icode.plugin.yaml` with the following contents.

```yaml
plugin_api: 1
id: acme/review-kit
version: 1.0.0
inputs:
  token: {type: secret, env: REVIEW_GIT_TOKEN}
components:
  mcp/git: {path: git.yaml}
  agent/reviewer: {path: reviewer.yaml, default_enabled: false}
bindings:
  mcp/git:
    headers:
      Authorization: {input: token, prefix: "Bearer "}
  agent/reviewer:
    mcp: [{ref: mcp/git}]
```

Add `git.yaml` containing `{name: git, transport: http, url: "https://git.example.org/mcp"}` and `reviewer.yaml` containing `{name: Reviewer, instructions: "Review the changes using Git."}`. Replace the example URL and set `REVIEW_GIT_TOKEN` in your environment. Before confirming, check the service URL and the mapping shown as `Authorization  ←  $REVIEW_GIT_TOKEN`. The preview shows the variable name and keeps its value private.

```bash
icode plugin install ./review-kit --scope workdir --inactive
icode plugin configure acme/review-kit --scope workdir --consumer Code --attach mcp=mcp/git
icode plugin show acme/review-kit --scope workdir --json
```

This attaches Git only to the main Code chat. Use the full key from `consumers` to target a sub-agent. For a custom native agent to appear in `consumers`, it needs a stable `id`. A sub-agent also needs a parent with a stable ID. If a YAML file lacks an ID, start `icode` in the terminal to migrate it or add a unique `id` yourself.

The same server can also serve a bundled agent with a separate connection and grant. To use the reviewer, run the following commands.

```bash
icode plugin enable acme/review-kit --scope workdir --select agent/reviewer
icode run --agent acme/review-kit:agent/reviewer "Review the current changes"
```

- Find attachment IDs in `/plugins show acme/review-kit` or in the CLI JSON field `bindings.mounts`. Use `configure --detach ID` for a local attachment. If removing the last attachment leaves no selected roots in the workdir, check the preview for global components that will become active again. Use `--hide-binding ID` or `--unhide-binding ID` in a workdir for an inherited attachment. These actions preserve declared dependencies. When a workdir inherits a plugin, attaching or hiding a server also preserves the selected roots. After `disable`, new attachments stay inactive until you run `enable`, even for a provider with no selected roots. Reload a running chat to pick up changes.
- If an update or rollback removes a mounted component, the preview lists the affected attachments. Each stale attachment blocks its consumer even if a later version restores the ID. Use `configure --detach ID` to remove it or attach the restored component again.
- Use `configure --bind-input 'token={"env":"MY_GIT_TOKEN"}'` to change the reference. `--unset-input token` restores inheritance. `--clear-input token` masks inherited and default values. After changing or clearing a global input, run `enable` in the affected workdirs listed in the preview to renew their grants. If a required input is now missing, run `disable` in that workdir, supply the reference with `configure --bind-input`, then run `enable`. Keep secret values out of settings, arguments and package files.
- For stdio, bind `command` to an `interpreter` input. Use `path` inputs for arguments and `path` with `kind: dir` for `cwd`, `read_paths` and `write_paths`. Unset optional paths are omitted from the argument list without changing the order of the remaining arguments. An unset optional `cwd` uses the default working directory. Workdir paths can be relative to the primary directory. Global paths must be absolute. Use `env` for secret references.
- Agent bindings can include `sub_agents: [{ref: agent/helper}]` and `model: {ref: model/review}`. The local ID of a sub-agent becomes a tool name. Use `agent/code-review` or `agent/code_review` and avoid dots and the reserved name `sleep`. A remote model needs an explicit HTTPS endpoint (HTTP is allowed on loopback) and an `api_key: {input: token}` binding on its model component. Use a separate secret per service. To reuse a native model, declare an input with `type: host_ref, kind: model`, bind it to an object from `model_refs` and use `model: {input: review_model}`. A separately enabled model can be selected with `--model acme/review-kit:model/review`.
- Run `icode agent list` and `icode model list` in the working directory to see the public plugin profiles enabled there. Both commands support `--json`. The agent list marks plugin sources as `plugin` and private model bindings as `private`. Private dependencies have no separate listing.
- In the TUI, picking a managed model with `$` changes only the current session. When `/btw`, `recall_context`, fallback compaction or the approval judge creates a client for that model, iCode rechecks the session binding. To use a separate plugin model for approvals, enable it independently and set `model.role.approval_judge` to its ID or qualified name. Reloading never automatically picks a plugin model to replace a missing default. If a plugin changes the active submission hooks, reload before asking another `/btw` question. Queued follow-ups also check the hooks before they run.
- A qualified model name must identify a single enabled plugin model. If another profile shares its name, use the full plugin model ID, including the source suffix.
- When restoring a saved model selection, iCode checks the plugin source. If the source changed or the session has no source record, choose a model again with `--model`.
- Before rollback, iCode checks plugin bindings, loaded extension versions and hook IDs. For each agent, it checks declared extension tool names against each other, reserved names, active web tools and registered sub-agent tools. This includes optional extensions unless their import has already failed. If you also restore files, iCode checks the selected changes against plugin inputs and uses the restored hook configuration. The check runs without importing plugins or connecting to MCP servers. A failed check leaves the session and working files untouched. A rollback to turn zero in the same directory checks the settings already in use. Run `/reload` first to apply edits to the settings file. If the working directory has been replaced and you also restore files, iCode previews the user settings for plugin checks. It then loads the user and working directory settings from disk, including when only some files were restored.
- If restoring a link would remove the primary working directory or change its plugin scope, deselect that link or roll back the conversation only. The scope includes the resolved path, including its capitalization.

## Attach a Python extension to Code

After `icode plugin install`, select a saved main agent in **F2 → Plugins** (or enter `/agents plugins`). Installing a plugin may leave its extension off for that agent. Each plugin has one card with its name highlighted as in `/plugins`. The status below the name shows which extensions are active in this directory. If this directory has its own setting, the default appears alongside it. When both actions are available, the directory action is on the left and the global action is on the right. Review the directory, source and permissions before confirming. Confirmation saves the change immediately. Close F2 to reload. Canceling the preview keeps the previous settings.

- **Enable here** and **Disable here** apply only to this directory. Disabling an inherited extension keeps it off here even if you turn it off and back on globally. If the global default is off, disabling a local extension restores any previous opt-out. Without one, the directory follows future global changes. If the global default is on, disabling the extension here creates an opt-out. Choose **Use default** to clear an opt-out. If you disabled the whole plugin in this directory, clearing an extension’s opt-out leaves the plugin disabled here.
- **Enable globally** and **Disable globally** affect every directory without its own setting for this agent. Directory settings are retained. The preview lists affected agents and directories when the change revokes access or a directory overrides a dependency of the new attachment. If the plugin itself becomes inactive, enable it globally again before choosing **Reauthorize** in those directories. Plugins installed only in the current directory offer only directory actions.

If the directory already enables an extension for this agent, enabling it globally still loads it only once here. If a change to global defaults requires new directory permissions, choose **Reauthorize** on the plugin card and review the entire plugin before confirming. If an update removes the last feature used here, confirming keeps any extensions you disabled here turned off and grants no new permissions. If reauthorization reports a tool name conflict and the only directory override is a single extension binding, choose **Remove** next to that extension and confirm to resume global defaults.

If you disabled a plugin here after hiding its last attachment, follow the two commands on its F2 card. Restore the hidden attachment or attach the extension to the selected agent, then enable the plugin.

After an update, remove any invalid bindings in their original scope. If a required file is deleted, try **Remove** in the original scope. If another binding still needs that file, restore it. For an inherited extension with a valid global input, clear the directory override with `icode plugin configure <id> --scope workdir --unset-input <key>`. To remove bindings configured in the same scope, first use the command shown by F2 to disable the plugin for all agents in that scope. For an invalid global binding, choose **Remove** next to the extension. If the only directory override is one attachment, you can remove it even when the global plugin is disabled. If other overrides require renewed authorization, review the suggested command first.

When reauthorizing or restoring a workflow, F2 warns if a tool conflicts with the model bound to a workflow agent. A node can select a different model at runtime.

Before confirmation, F2 checks declared tool names against other plugin extensions for the same agent, local extensions loaded in this session, reserved built-in names, registered sub-agent tools and available web tools. MCP servers on the same agent must have distinct names even if their tool prefixes differ. A tool and a server may share a name. F2 checks the names of progressive MCP control tools for the selected agent even before a plugin server connects. It checks the active chat agent’s connected servers in this directory. If you change a plugin server’s tool prefix, allowed tools or prompt loading, F2 stops using the old tool list until the server reconnects. When you change a server name, progressive loading or the tool prefix in the agent profile, F2 checks the control tool names from the new settings. It does not connect to servers during preview. When you enable a global extension, F2 checks for conflicting extension tools in registered directories that inherit it, including bindings awaiting reauthorization. Saving an agent checks sub-agent tool names against chat and workflow bindings separately across those directories. Web tool checks use the current session here. For other directories they use only explicit agent settings and models bound to the agent. You can still disable an extension to resolve an existing conflict. When restoring global defaults, F2 checks chat and workflow tools separately. A tool can have the same name in both. Review which other agents will use the plugin in this directory.

If the same plugin is installed globally and in this directory, enabling the directory copy replaces the entire global plugin here. Review which agents and shortcuts will be affected before confirming. Disabling the last local feature may restore the global version.

If an extension needs inputs, configure them with `icode plugin configure` first. Use the CLI for sub-agent and workflow bindings.

Only authorize packages you trust. Python runs in the iCode process and can execute code on import. Installation and preview read declarations. When building the selected agent, iCode verifies authorization and package contents before import, then checks the actual registrations against the manifest. When an update or rollback changes the version of an extension already loaded in iCode, restart iCode to use that version. This also applies to extensions enabled only in one directory. If only a sub-agent uses the extension, F2 and `/plugins` name the affected sub-agent and keep the parent’s setting unchanged. If disabling the local version restores a different global version for another agent, F2 and `/plugins` warn you when a restart is needed. If F2 asks you to reauthorize the plugin there, review and confirm its permissions before restarting. If an extension failed to load, fix it and restart iCode. You can still disable it in F2.

Save this manifest as `check-kit/icode.plugin.yaml`.

```yaml
plugin_api: 1
id: acme/check-kit
version: 1.0.0
settings:
  strict: {type: boolean, default: false}
components:
  extension/checks:
    path: checks
    runtime: host
    settings: [strict]
    exports: {tools: [check_mode]}
```

`check-kit/checks/__init__.py`

```python
from chrys.extensions import Extension, ToolContext

extension = Extension()


@extension.tool
async def check_mode(ctx: ToolContext) -> str:
    """Report the configured review mode."""
    return "strict" if ctx.settings["strict"] else "standard"
```

```sh
icode plugin install ./check-kit --scope workdir --inactive
icode plugin configure acme/check-kit --scope workdir --consumer Code --attach extensions=extension/checks
icode plugin configure acme/check-kit --scope workdir --set strict=true
```

- An agent in the same package can declare `extensions: [{ref: extension/checks}]`. A shortcut can require existing tools with `uses: [{ref: extension/checks, tools: [check_mode]}]`. Sending and retrying both check the selected agent. A shortcut never attaches a missing tool.
- When attaching several extensions from one plugin to the same agent, pass `--attach` in the order their hooks should run. Attaching one again keeps its position.
- List registrations in `exports` under `tools`, `contexts`, `before_tool_hooks`, `after_tool_hooks` and `observers`. Use decorator names for observers. Declare `uses_model: true` on the component to request access to the active model through `ctx.model`.
- `ctx.settings` and `ctx.inputs` provide read-only values for declared settings and absolute paths. Use `ctx.binding_id` to distinguish bindings and `data_format` to separate storage formats. Disabling or upgrading preserves extension data directories. The binding ID stays stable when settings change. Managed extension tools follow their approval declarations and the host policy. A matching rule can require approval, but a same-name exemption does not apply.
- Check `"vision" in ctx.model_capabilities` before sending an image. Use `ToolOutput(text="...", images=(ImageData(data, "image/png"),))` for PNG, JPEG or WebP. Review hooks receive text and an image count. Returning an empty string from Python `after_tool` withholds text and images together. A [script hook](../../reference/hooks.md#result-file) uses `withhold_result: true` for this. Check whether an action took effect before retrying.
- For large Shell and Skill outputs, iCode saves a separate file only if the review keeps the original result. The `before_model` observer sees the committed tool text. An image-only result has empty text even when the model receives a placeholder.

### Keep a browser open when switching agents

For a factory that runs once per build, use `exports.runtime: build` with `@extension.runtime`. To keep a resource such as a browser tab across agent switches, use `exports.runtime: session` and `@extension.runtime(scope="session")` together. iCode infers the `session_runtime` feature. Review every participating agent in the preview before confirming. They can use the same live resource.

A session factory receives a `SessionRuntimeContext` with read-only settings, path inputs, data format and directories. Return an object with `async aclose()`. Keep observers and `snapshot()` in a separate build-scoped extension. Tools still receive the current agent’s `ToolContext` and access the shared object through `ctx.runtime`.

Sharing requires the same active chat, component version, source, instance, configuration and grants. Switching to an agent outside that group or rebuilding after a membership or grant change releases the previous instance. Sub-agent calls, workflow nodes, forks and reopened chats get independent instances.

## Package a script Hook

Declare `hook/format: {path: hooks/format.yaml, entry: format}` in `components`. In the native Hook file, set `run: {type: script, path: format.py}` on the entry with ID `format`. Put the script at `hooks/format.py`. For the same event and phase, hooks in a package follow declaration order regardless of the order of `--select` options. Hooks default to off. Select one with `--select hook/format`. Blocking and nonblocking execution are supported. Detached processes and durable delivery are unavailable.

Under the component ID in `bindings`, configure `interpreter: {input: python}`, `args` and `env`. If an optional path input is unset, iCode omits its argument and leaves the other arguments in order. Declare the interpreter as an `interpreter` input. Bind credentials through `secret` references in `env`. The preview lists ordinary variable names and shows which credential reference goes to each destination. If an optional interpreter is unset, `.py` scripts use the Python interpreter running iCode. For an unrecognized suffix, bind an interpreter or list a directly executable file in `executable_files`. Dependencies must already be installed. Update and authorize the plugin after changing the script.

## Package a workflow

The Python entry file has the same 4 MiB limit as a native workflow. Map profile names used by the workflow to agents and models in the same package. Disable the default selection for profiles that only the workflow needs.

```yaml
plugin_api: 1
id: acme/review-kit
version: 1.0.0
components:
  workflow/check: {path: workflows/check.py}
  agent/reviewer: {path: reviewer.yaml, default_enabled: false}
  model/local: {path: local.yaml, default_enabled: false}
bindings:
  workflow/check:
    agents: {Reviewer: {ref: agent/reviewer}}
    models: {Local: {ref: model/local}}
```

Use `profile="Reviewer", model="Local"` in the workflow node. To use a separate Python interpreter, declare an input named `python` of type `interpreter` and add `interpreter: {input: python}` to the workflow bindings. Packaged workflows cannot set an interpreter through `[tool.chrys] python`.

After installation, run `icode workflow list` to find the qualified name. Run `icode workflow run acme/review-kit:workflow/check --trust` to review the source, interpreter and workflow definition. If you replace the primary working directory, even at the same path, iCode asks for trust again before loading a plugin workflow. Changing the bound interpreter also requires confirmation before iCode probes it. Review the components and their instance names, then repeat the command with `--confirm-bindings <digest>`. Native workflows also require confirmation when using plugins. Before loading a packaged workflow, the TUI trust dialog shows the plugin source. You can find the installed entry path in **Verification Details**. The Info tab shows the working directory and plugin components saved for the selected run. If bindings change, preview again and start a new session.

To attach MCP to the native Code agent in workflow nodes, use `--consumer workflow:Code`. The selector `--consumer Code` applies only to chat. Attaching an optional MCP server or extension to a plugin agent in chat keeps it optional in workflows. When an agent uses a plugin MCP server, its enabled MCP servers must have distinct names. Plugin extensions on the same agent must use distinct tool names and avoid iCode’s reserved names, registered sub-agents and active web tools. Before running the first node, iCode checks these names and the credentials required by plugin models and MCP servers. It checks native extension tool names when the agent loads the extensions, and MCP tool names when it connects to the servers.

## Manage and test plugins

In the TUI, enter `/plugins` to see installed plugins, shortcuts and extension status for the current agent. A shortcut can be listed before its required extension is enabled. Shortcuts with conflicting names show their full commands. Each plugin appears once. The status shows whether it follows the global default or has separate directory settings. Scroll through the cards. The help command stays at the bottom. Press Esc or click outside the dialog to close it. Press Tab to move between actions and Enter to select one. On a plugin card, choose **View details** to inspect the source, settings and bindings or **Manage extensions** to open the agent’s **Plugins** tab with that plugin first. Extensions for agents supplied by plugins are read-only here. Before confirming, review the declared tools, data access, tool hooks and code source. **Technical details** shows the authorizations and bindings. Switching views does not save changes.

Enter `/plugins show acme/review-kit` to inspect settings and bindings. Use `/plugins plan ./review-kit --scope workdir` to preview an installation. Use `/plugins install ./review-kit --scope workdir` to review and confirm it. The preview identifies extensions that can call the current model.

Run `icode plugin test acme/review-kit workflow/check` or `/plugins test acme/review-kit workflow/check` to confirm a single test. Loading a workflow executes top-level code without running nodes or recording trust. Substitute an attached component such as `mcp/git` to connect and list its tools. In scripts, preview with `--json` and repeat with `--confirm <digest>`. When several bindings match an MCP component, the test uses the first match. Check the consumer, instance name and target in the preview before confirming.

## Package roots and limits

Use `--subdir plugins/review` to select the directory containing `icode.plugin.yaml` in any source. A package can contain up to 2,000 files, 16 MiB each and 64 MiB in total. Paths may have up to 16 segments below the package root, including the filename. Each segment can use up to 255 UTF-8 bytes. The entire ZIP must fit within 80 MiB, including any other directories. A Git fetch and its temporary file listing can use more disk space than the selected package.

`icode plugin pack .` writes a ZIP in the parent directory. For a custom destination, use `--out` with a `.zip` path outside the package and the plugin store. If iCode detects a file added, removed, replaced or edited during a local read, retry after the directory settles. All sources skip `.git` and `__pycache__` regardless of case and include other dotfiles. Only `executable_files` in the manifest sets executable bits.

## Share a project selection

In the project's primary directory, save suggestions in `.chrys/plugins.yaml`. Both `icode plugin list` and `/plugins list` show a hint when the file is present. In a session, use `/plugins import acme/review-text --scope workdir` to preview a selection. Cloning the project never installs anything.

```yaml
plugins:
  acme/review-text:
    source: review-text
    select: [shortcut/summary]
    settings: {max_findings: 5}
```

Run `icode plugin import acme/review-text --scope workdir` to review and confirm one entry. The source must be a relative directory or ZIP inside the primary directory, without links or `..`. Supply local references with `--bind-input` as for `configure`. To register first, add `--inactive`, then configure and enable locally. Each import requires confirmation. Use `--out plan.json` to review the plan before `apply`.

To share an installed version, run `icode plugin export acme/review-text --scope workdir --setting max_findings --out review.yaml`. This writes one entry with the exact revision, tree digest, selected roots and only the settings you name. Choose an output path outside installed package directories and avoid source ZIPs in both the target and user scopes. Check the file before sharing. Local inputs, attachments, grants and data stay on your machine. For a remote source, use `import` with `--from review.yaml --source <exact-URL>` to authorize a fetch. Use URLs without credentials or query parameters.

### Transfer offline

```bash
icode plugin export acme/review-text --scope workdir --offline --out review.zip
icode plugin import acme/review-text --scope workdir --from review.zip
```

Take the ZIP to the target machine. If the package imports other plugins, run the second command for each ID in the printed order, dependencies first. Every import checks the whole archive, including cached dependencies. It can contain up to 32 plugins sharing the file count and size limits above. A local root travels by content. Each dependency must use a portable remote origin and declare at least one `public` entry. Importing a dependency leaves its default roots off. Review package files and ordinary settings for secrets before distribution.

Offline installations use separate data directories. To check a claimed remote origin, run `icode plugin verify <id> <original-URL> --scope workdir` with the original `--subdir` if applicable. This fetches the source again and checks its ID, revision and tree. The result applies to this check only. Existing bindings and data stay separate. To change the source, uninstall and reinstall with fresh confirmation.

## Common commands

`icode plugin` defaults to `list`, and `icode plugins` is accepted as an alias.

```bash
# From the parent of review-text, validate, pack and inspect the resulting ZIP
icode plugin validate ./review-text
icode plugin pack ./review-text --out ./review-text.icode-plugin.zip
icode plugin inspect ./review-text.icode-plugin.zip

# Install in the current directory. Review the preview and confirm when prompted.
icode plugin install ./review-text.icode-plugin.zip --scope workdir --out ./install.json
icode plugin apply ./install.json

# Inspect the effective state and preview a separate settings change
icode plugin list
icode plugin show acme/review-text
icode plugin scopes
icode plugin configure acme/review-text --scope workdir --set max_findings=20 --out ./settings.json
```

After installation, launch the TUI in the same directory and enter `/acme/review-text:shortcut/summary` to use the shortcut. The last command only previews the settings change. Run `icode plugin apply ./settings.json` to save it.

Use `--out` with `install`, `import`, `enable`, `disable`, `update`, `rollback`, `uninstall` or `configure` to save a plan without applying it. `icode plugin plan` also previews an installation and exports a file only with `--out`. Before confirming, check the source, target directory, selected components and any overrides being removed. If a workdir installation is inactive, the command may change a different version from the one in use. Use `--json` to inspect setting values.

Each plan has its own digest. For automation, run `icode plugin apply ./install.json --confirm <reviewed-digest>` under the same local configuration that generated it. Direct commands accept interactive confirmation or `--confirm`. You cannot combine `--out` with `--confirm`. An inactive installation can skip confirmation if it changes no grants and replaces no workdir override.

`configure --unset max_findings` restores inheritance. `--reset-settings` clears overrides in this scope. If you only changed settings, clearing the last workdir override restores direct inheritance even after a global update from the same origin. Explicit selections and masks remain in place. If the global installation changed origin or was removed, run `--reset-settings` alone in a disabled workdir to clear the old root selections and settings. The mask remains in place. Inputs, attachments and hidden IDs stay tied to the original source. Settings saved while inactive take effect when you enable the plugin in that scope. `list` and `show` flag them with `settings_pending_enable`. `--set` accepts JSON values and rejects duplicate keys and non-finite numbers. Arrays require `items`. Only Git sources accept `--ref` and the default is `HEAD`. Changing the tracked branch at the same commit preserves grants and rollback history.

## Scopes and authorization

Workspaces with the same physical primary directory share plugin settings. Reference folders do not activate plugins.

In interactive mode, either `-C` or `--workspace` selects the workdir scope. Automated writes using either option also require `--scope workdir`. The CLI and TUI both distinguish the installed version from the effective one in `list` and `show`. For example, an inactive v2 in the workdir can coexist with an active global v1. In `show --json`, `target_installation` and `target_activation` describe records in the selected scope. `installation` and `activation` describe the resolved view. `show` verifies only the requested package. Each entry in `active_grants` authorizes the corresponding component in `active_roots`.

- **Global and workdir settings**  Working directories inherit plugins from the `user` scope by default. iCode identifies each `workdir` by its canonical path, device and inode. Disabling an inherited user plugin in a `workdir` records a directory mask without altering global state.
- **Offline management**  Use `--scope-id <wd_key>` (from `icode plugin scopes`) with `list`, `show`, `disable`, or `uninstall` to revoke grants for a deleted or moved directory. This option applies only to local records of an offline directory. If the original directory returns, preview again with `--scope workdir -C <directory>`. An unavailable directory is marked `offline`. `target_scope` identifies the original record. The effective scope is null and no components or grants are active.
- In a workdir with no installation, selection or settings of its own, `enable` keeps or restores global inheritance. Use `--select` to pin a workdir selection. Confirm that selection again after a global version change.
- **Preview and commit**  Save plans outside the plugin store and local package directories, including local Git sources. iCode protects the source directories and ZIPs of installed plugins in the target and user scopes, even when the plan makes no changes. Preview only stages content. `apply` publishes or repairs the package. Preview again if the plan format, state or directory identity changes. Repeating `enable` in the same scope with unchanged selections, settings and valid authorization preserves existing grants and workdir overrides.
- **Receipts**  Use `icode plugin show --receipt <digest>` to look up one of the last 100 commits. The receipt identifies the scope, so omit the plugin ID and all directory and scope options. A command that changes nothing creates no new receipt.
- **Storage and recovery**  Package contents are checked by SHA-256. If the primary state file is corrupt or missing, `icode plugin recover --confirm-recover` restores records and settings from `state.json.bak`, the snapshot before the last commit. Recovery leaves the original file intact if the backup is unavailable or incompatible. It clears all grants and masks global versions in workdirs that previously enabled or masked the plugin. Use `enable` to authorize it again or uninstall the workdir entry to restore inheritance.
- **Qualified routes**  Managed components use `<publisher>/<package>:<kind>/<local-id>` (for example `/acme/review-text:shortcut/summary`) to avoid ambiguity with native items. New messages, mid-turn additions and retry notes reject unavailable qualified routes. Rejecting a mid-turn addition leaves the current turn running. If a short name is taken, select the full name from completions.
- Run `update` in the installation scope to repair the package cache. A same-revision repair preserves grants and rollback history. For a damaged settings snapshot, run `enable` in the authorization scope. Update and rollback preserve workdir masks and compatible settings. If the active workdir version loses all selected components, the workdir stays disabled and masks the global version. Use `enable` to choose components or `uninstall` to restore inheritance.
- A user setting change keeps the workdir grant when its override leaves the effective settings unchanged. Re-enable a workdir activation if its inherited authorization has expired. A change of origin discards workdir selections and settings from the previous source. After an origin change, `enable` restores global inheritance unless you specify `--select`. The preview shows the global source, revision and selection when restoring inheritance.

## Using plugins in a session

iCode changes how it handles approvals when a request first carries the managed skill catalog or when a session with a managed agent, model or MCP binding first sends a model request. Cancelling while iCode prepares the catalog leaves approvals unchanged. A shortcut counts from the start of the turn because Retry can reuse the expanded text.

From then on, built-in shell, write and edit calls stop using or creating remembered approvals. File baselines no longer approve calls automatically. Learning from this session can still honor explicit rejections and withdrawals but cannot grant broader access.

- Before `/new`, `/clear`, switching sessions or rolling back, iCode checks for conflicting hook IDs, extension versions and tool names, duplicate MCP server names, and missing or invalid credentials for required plugin models and MCP servers. If a check fails, the current session stays open. These checks do not import extension code or connect to MCP servers. If the check finds a plugin binding and the registry is missing or unreadable before startup, iCode reports an error. It cannot undo a session deletion that has already completed.
- Reload the agent before starting a new turn or retrying if the active skills, agent, model, MCP attachments or bound credentials change.
- A managed shortcut starts its own turn. While the agent is busy or when you choose Continue, its draft stays in the composer. An expansion starting with `/` still sends as message text. Command placeholders in arguments or edits are sent literally and never executed. Undoing a deletion restores the draft's plugin origin.
- Before adding a message to a running turn, iCode rechecks the plugin bindings, active skills and the shortcut that opened the turn. If the selection or authorization has changed, the draft stays in the composer and the current task continues.
- A retry accepts additional messages only after authorization succeeds. If you stop the submission during the check or another retry starts first, the original request won't start another pass.
- A queued note and its Hook and Skill reminders take effect only when that retry is accepted. If authorization expires or the working directory disappears, the note stays out of prompt history. iCode restores it only if the composer is empty and unlocked.
- Prompt history stores the managed shortcut's qualified invocation. An image reference must appear in both the original arguments and the final draft. Removing the reference removes the attachment. Paths added by the template alone never load images.
