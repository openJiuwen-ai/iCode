# Plugins and bundles

A plugin lets your team share skills, shortcuts, agents, models and MCP servers globally or enable them for a single project. For example, you can put your code review guidelines in a skill and add a shortcut that summarizes review findings.

Declare the components in `icode.plugin.yaml`. Run `icode plugin pack` to package the manifest and files into a reproducible **bundle** (`.icode-plugin.zip`). You can install a plugin from a local directory, a local ZIP file, an HTTPS ZIP URL or a Git repository.

Before installing, run `icode plugin validate` to check the manifest and `icode plugin inspect` to review components and dependencies. Neither command runs package code. Choose `user` for global installation or `workdir` for the workspace's primary directory. Use `--out` to preview changes, then confirm and apply them together with `apply`.

Plugin agents, models and tool bindings are available in Chat. If the default plugin agent is disabled, `icode -s` can still restore a session whose saved agent is available. Use native agents, sub-agents and models in workflows. If the plugin registry is missing or unreadable, sessions with active bindings cannot reload, restore or start over in the same working directory with `/new` or `/clear`. Repair the registry before retrying. Sessions using only native components can continue.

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

By default, installation skips unsupported components and explains why. If no available components are selected, iCode registers the plugin as inactive. For a component disabled by default, add `--select skill/review` during installation or run `icode plugin enable acme/review-text --scope workdir --select skill/review` afterwards. Repeat the option to select more components. Any unavailable selection cancels the entire operation. You cannot combine `--inactive` with `--select`. Updates and rollbacks keep only previously selected components that are still available.

### Text-only components

- Use managed text skills in the TUI and `icode run`. These skills cannot run scripts.
- Use managed text shortcuts in the TUI. Their templates cannot switch agents or models or run shell commands.
- If a fully qualified command is unavailable, Enter won’t run a similar suggestion. Press Tab to complete the name or select a suggestion with the arrow keys.
- Text components must work independently. Components that depend on settings, inputs or other components cannot be enabled as text-only components.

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

Add `git.yaml` containing `{name: git, transport: http, url: "https://git.example.org/mcp"}` and `reviewer.yaml` containing `{name: Reviewer, instructions: "Review the changes using Git."}`. Replace the example URL and set `REVIEW_GIT_TOKEN` in your environment. Review the recipient, header and variable name before confirming.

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

- `bindings.mounts` lists attachment IDs. Use `configure --detach ID` for a local attachment. If removing the last attachment leaves no selected roots in the workdir, check the preview for global components that will become active again. Use `--hide-binding ID` or `--unhide-binding ID` in a workdir for an inherited attachment. These actions preserve declared dependencies. When a workdir inherits a plugin, attaching or hiding a server also preserves the selected roots. After `disable`, use `enable` to restore saved choices. Reload a running chat to pick up changes.
- If an update or rollback removes a mounted component, the preview lists the affected attachments. Each stale attachment blocks its consumer even if a later version restores the ID. Use `configure --detach ID` to remove it or attach the restored component again.
- Use `configure --bind-input 'token={"env":"MY_GIT_TOKEN"}'` to change the reference. `--unset-input token` restores inheritance. `--clear-input token` masks inherited and default values. After changing or clearing a global input, run `enable` in the affected workdirs listed in the preview to renew their grants. If a required input is now missing, run `disable` in that workdir, supply the reference with `configure --bind-input`, then run `enable`. Keep secret values out of settings, arguments and package files.
- For stdio, bind `command` to an `interpreter` input. Use `path` inputs for arguments and `path` with `kind: dir` for `cwd`, `read_paths` and `write_paths`. Unset optional paths are omitted from the argument list without changing the order of the remaining arguments. An unset optional `cwd` uses the default working directory. Workdir paths can be relative to the primary directory. Global paths must be absolute. Use `env` for secret references.
- Agent bindings can include `sub_agents: [{ref: agent/helper}]` and `model: {ref: model/review}`. The local ID of a sub-agent becomes a tool name. Use `agent/code-review` or `agent/code_review` and avoid dots. A remote model needs an explicit HTTPS endpoint (HTTP is allowed on loopback) and an `api_key: {input: token}` binding on its model component. Use a separate secret per service. To reuse a native model, declare an input with `type: host_ref, kind: model`, bind it to an object from `model_refs` and use `model: {input: review_model}`. A separately enabled model can be selected with `--model acme/review-kit:model/review`.
- Run `icode agent list` and `icode model list` in the working directory to see the public plugin profiles enabled there. Both commands support `--json`. The agent list marks plugin sources as `plugin` and private model bindings as `private`. Private dependencies have no separate listing.
- In the TUI, picking a managed model with `$` changes only the current session. When `/btw`, `recall_context`, fallback compaction or the approval judge creates a client for that model, iCode rechecks the session binding. To use a separate plugin model for approvals, enable it independently and set `model.role.approval_judge` to its ID or qualified name. Reloading never automatically picks a plugin model to replace a missing default.
- A qualified model name must identify a single enabled plugin model. If another profile shares its name, use the full plugin model ID, including the source suffix.
- When restoring a saved model selection, iCode checks the plugin source. If the source changed or the session has no source record, choose a model again with `--model`. Before restoring a snapshot, iCode checks the target agent and its sub-agents for unavailable plugin bindings. A failed check leaves the session and working files untouched. A rollback to turn zero in the same directory checks the settings already in use. Run `/reload` first to apply edits to the settings file. If the working directory has been replaced and you also restore files, iCode previews the user settings for plugin checks. It then loads the user and working directory settings from disk, including when only some files were restored.
- If restoring a link would remove the primary working directory or change its plugin scope, deselect that link or roll back the conversation only. The scope includes the resolved path, including its capitalization.

## Package roots and limits

Use `--subdir plugins/review` to select the directory containing `icode.plugin.yaml` in any source. A package can contain up to 2,000 files, 16 MiB each and 64 MiB in total. Paths may have up to 16 segments below the package root, including the filename. Each segment can use up to 255 UTF-8 bytes. The entire ZIP must fit within 80 MiB, including any other directories. A Git fetch and its temporary file listing can use more disk space than the selected package.

`icode plugin pack .` writes a ZIP in the parent directory. For a custom destination, use `--out` with a `.zip` path outside the package and the plugin store. If iCode detects a file added, removed, replaced or edited during a local read, retry after the directory settles. All sources skip `.git` and `__pycache__` regardless of case and include other dotfiles. Only `executable_files` in the manifest sets executable bits.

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

Use `--out` with `install`, `enable`, `disable`, `update`, `rollback`, `uninstall` or `configure` to save a plan without applying it. `icode plugin plan` also previews an installation and exports a file only with `--out`. Before confirming, check the source, target directory, selected components and any overrides being removed. If a workdir installation is inactive, the command may change a different version from the one in use. Use `--json` to inspect setting values.

Each plan has its own digest. For automation, run `icode plugin apply ./install.json --confirm <reviewed-digest>` under the same local configuration that generated it. Direct commands accept interactive confirmation or `--confirm`. You cannot combine `--out` with `--confirm`. An inactive installation can skip confirmation if it changes no grants and replaces no workdir override.

`configure --unset max_findings` restores inheritance. `--reset-settings` clears overrides in this scope. If you only changed settings, clearing the last workdir override restores direct inheritance even after a global update from the same origin. Explicit selections and masks remain in place. If the global installation changed origin or was removed, run `--reset-settings` alone in a disabled workdir to clear the old root selections and settings. The mask remains in place. Inputs, attachments and hidden IDs stay tied to the original source. Settings saved while inactive take effect when you enable the plugin in that scope. `list` and `show` flag them with `settings_pending_enable`. `--set` accepts JSON values and rejects duplicate keys and non-finite numbers. Arrays require `items`. Only Git sources accept `--ref` and the default is `HEAD`. Changing the tracked branch at the same commit preserves grants and rollback history.

## Scopes and authorization

Workspaces with the same physical primary directory share plugin settings. Reference folders do not activate plugins.

In interactive mode, either `-C` or `--workspace` selects the workdir scope. Automated writes using either option also require `--scope workdir`. Both `list` and `show` distinguish the installed version from the effective one. For example, an inactive v2 in the workdir can coexist with an active global v1. In `show --json`, `target_installation` and `target_activation` describe records in the selected scope. `installation` and `activation` describe the resolved view. `show` verifies only the requested package. Each entry in `active_grants` authorizes the corresponding component in `active_roots`.

- **Global and workdir settings**  Working directories inherit plugins from the `user` scope by default. iCode identifies each `workdir` by its canonical path, device and inode. Disabling an inherited user plugin in a `workdir` records a directory mask without altering global state.
- **Offline management**  Use `--scope-id <wd_key>` (from `icode plugin scopes`) with `list`, `show`, `disable`, or `uninstall` to revoke grants for a deleted or moved directory. This option applies only to local records of an offline directory. If the original directory returns, preview again with `--scope workdir -C <directory>`. An unavailable directory is marked `offline`. `target_scope` identifies the original record. The effective scope is null and no components or grants are active.
- In a workdir with no installation, selection or settings of its own, `enable` keeps or restores global inheritance. Use `--select` to pin a workdir selection. Confirm that selection again after a global version change.
- **Preview and commit**  Save plans outside the plugin store and the local package directories involved, including local Git sources. A plan cannot overwrite its source ZIP. Preview only stages content. `apply` publishes or repairs the package. Preview again if the plan format, state or directory identity changes. Repeating `enable` in the same scope with unchanged selections, settings and valid authorization preserves existing grants and workdir overrides.
- **Receipts**  Use `icode plugin show --receipt <digest>` to look up one of the last 100 commits. The receipt identifies the scope, so omit the plugin ID and all directory and scope options. A command that changes nothing creates no new receipt.
- **Storage and recovery**  Package contents are checked by SHA-256. If the primary state file is corrupt or missing, `icode plugin recover --confirm-recover` restores records and settings from `state.json.bak`, the snapshot before the last commit. Recovery leaves the original file intact if the backup is unavailable or incompatible. It clears all grants and masks global versions in workdirs that previously enabled or masked the plugin. Use `enable` to authorize it again or uninstall the workdir entry to restore inheritance.
- **Qualified routes**  Managed components use `<publisher>/<package>:<kind>/<local-id>` (for example `/acme/review-text:shortcut/summary`) to avoid ambiguity with native items. New messages, mid-turn additions and retry notes reject unavailable qualified routes. Rejecting a mid-turn addition leaves the current turn running. If a short name is taken, select the full name from completions.
- Run `update` in the installation scope to repair the package cache. A same-revision repair preserves grants and rollback history. For a damaged settings snapshot, run `enable` in the authorization scope. Update and rollback preserve workdir masks and compatible settings. If the active workdir version loses all selected components, the workdir stays disabled and masks the global version. Use `enable` to choose components or `uninstall` to restore inheritance.
- A user setting change keeps the workdir grant when its override leaves the effective settings unchanged. Re-enable a workdir activation if its inherited authorization has expired. A change of origin discards workdir selections and settings from the previous source. After an origin change, `enable` restores global inheritance unless you specify `--select`. The preview shows the global source, revision and selection when restoring inheritance.

## Using plugins in a session

iCode changes how it handles approvals when a request first carries the managed skill catalog or when a session with a managed agent, model or MCP binding first sends a model request. Cancelling while iCode prepares the catalog leaves approvals unchanged. A shortcut counts from the start of the turn because Retry can reuse the expanded text.

From then on, built-in shell, write and edit calls stop using or creating remembered approvals. File baselines no longer approve calls automatically. Learning from this session can still honor explicit rejections and withdrawals but cannot grant broader access.

- Before `/new`, `/clear`, switching sessions or rolling back, iCode checks for duplicate MCP server names and missing or invalid credentials for required plugin models and MCP servers. If a check fails, the current session stays open. These checks do not connect to MCP servers. If the check finds a plugin binding and the registry is missing or unreadable before startup, iCode reports an error. It cannot undo a session deletion that has already completed.
- Reload the agent before starting a new turn or retrying if the active skills, agent, model, MCP attachments or bound credentials change.
- A managed shortcut starts its own turn. While the agent is busy or when you choose Continue, its draft stays in the composer. An expansion starting with `/` still sends as message text. Command placeholders in arguments or edits are sent literally and never executed. Undoing a deletion restores the draft's plugin origin.
- Before adding a message to a running turn, iCode rechecks the plugin bindings, active skills and the shortcut that opened the turn. If the selection or authorization has changed, the draft stays in the composer and the current task continues.
- A retry accepts additional messages only after authorization succeeds. If you stop the submission during the check or another retry starts first, the original request won't start another pass.
- A queued note and its Hook and Skill reminders take effect only when that retry is accepted. If authorization expires or the working directory disappears, the note stays out of prompt history. iCode restores it only if the composer is empty and unlocked.
- Prompt history stores the managed shortcut's qualified invocation. An image reference must appear in both the original arguments and the final draft. Removing the reference removes the attachment. Paths added by the template alone never load images.
