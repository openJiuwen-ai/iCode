# Install and use skills

A skill is a reusable set of instructions—optionally bundled with reference files and scripts—that extends what an agent can do for specific tasks. This guide explains how to install, verify, and use skills with built-in agents. Whether an external ACP agent supports skills, and how it configures them, is up to that agent.

## Skill installation locations

Choose an installation location based on scope and sharing needs:

| Location | Best for | How iCode loads it |
| --- | --- | --- |
| iCode user skills directory | All built-in agents in iCode | Always loaded automatically |
| Agent Skills shared directory | Sharing skills with other tools that support Agent Skills | Loaded by default; can be disabled per agent |
| `<working-directory>/.agents/skills` | The current working directory only | Loaded when “Load working directory skills” is on; can be disabled per agent |
| `.agents/skills` in a workspace folder | Conversations in that workspace | Controlled by “Load working directory skills” and the agent's working-folder skills setting |
| Custom directory | Loading skills from a specific path | Must be added manually in the agent's configuration |

Here, `<working-directory>` is the current working directory. Because repository skills come from the project itself, iCode only loads them after you enable “Load working directory skills” under **Settings → Safety → Working directory trust**. iCode shows a notice when unloaded skills exist in the working directory, and automatically reloads skills when the working directory or workspace changes.

User-level directory paths by platform:

| Directory | macOS and Linux | Windows |
| --- | --- | --- |
| iCode user skills directory | `~/.chrys/skills` | `%APPDATA%\chrys\skills` |
| Agent Skills shared directory | `~/.agents/skills` | `%USERPROFILE%\.agents\skills` |

For default locations, copy or move the skill directory there. For a custom directory, leave the files where they are and add the directory to the agent's configuration.

iCode searches each configured directory and up to two levels of subdirectories for `SKILL.md`. Once it finds `SKILL.md`, it treats that folder as a skill and does not search inside it for nested skills.

## Install and enable skills

The iCode user skills directory is always loaded, the Agent Skills shared directory is loaded by default, and working directory skills take effect once “Load working directory skills” is turned on. To adjust sources, add custom directories, or configure script permissions for an agent:

1. Enter `/agents skills` to open the current agent's **Skills** tab (select another agent from the list on the left if needed).
2. Confirm the sources you need are enabled:
   * **Load skills from user folder (if present)** maps to the Agent Skills shared directory.
   * **Load from working & reference folders (if present)** maps to `<working-directory>/.agents/skills` and `.agents/skills` in workspace reference folders (requires “Load working directory skills” to be on).
3. To add a custom directory, click **+ Add** and enter its path. Check **Relative path** for paths relative to the working directory, or leave it unchecked for absolute paths.
4. If the skill includes scripts, verify their extensions are listed under **Allowed Script Extensions** (defaults: `.py`, `.sh`, `.ps1`; also supports `.ts`, `.js`, `.rb`) and that the required interpreters are installed. On Windows, `.sh` scripts require a native Windows `bash` such as Git for Windows; WSL `bash` is not used.
5. To change the maximum script runtime, enter a positive integer in **Script Execution Timeout (seconds)**.
6. Click **Save**.

To define an inline skill directly in an agent's YAML without files, see [Agent profile reference](../../reference/agent-profile.md#skillsinline).

> **Note**: Skill scripts run locally. When enabled, the [process sandbox](../configuration/file-sandbox.md) limits their file access. Before installing a third-party skill, review its `SKILL.md`, scripts, and bundled files, and use only trusted sources. iCode runs skill scripts through `run_skill_script`; whether confirmation is required depends on the agent's approval rules and the [current approval mode](../configuration/approval.md).

## Confirm that skills have loaded

iCode reloads skills as soon as you save an agent's configuration and return to the session. If you add or edit skill files directly on disk, changes take effect on the next message or after running `/reload`.

Verify that a skill is loaded in either of two ways:

* Type `/` followed by the skill name prefix (for example, `/release-`) in the input field. If it appears under **Loaded Skills** in the autocomplete list, it is loaded.
* Enter `/runtime`, or click the skill count at the right end of the status bar above the input field, and inspect the **Skills** tab in **Runtime Details**.

If an absolute path in an agent or sub-agent profile points to a missing skill directory, iCode skips that directory. In text mode, `icode run` and `icode workflow run` show a warning with the missing path.

If a skill does not appear, check in order:

* The corresponding source is enabled (working directory skills also require “Load working directory skills”), or the custom directory is added to the current agent.
* The skill folder sits at the configured location or within two levels of subdirectories.
* `SKILL.md` meets the [basic requirements for creating skills](#basic-requirements-for-creating-skills).

## Use skills

You usually do not need to invoke skills manually. When a task matches a skill's description, the agent automatically loads its instructions and follows them. For example:

```text
Draft release notes based on the changes in the current repository since the previous release.
```

When you set `disable-model-invocation: true` at the top of `SKILL.md`, iCode hides the skill from the catalog the agent uses for automatic matching and tells the agent to use it only when you request the skill by name. Autocomplete still includes the skill, and both methods below still work. This setting does not change tool permissions, so the agent can still invoke the skill if it already knows the name from conversation history.

To invoke a loaded skill explicitly, start your message with `/skill-name` followed by whitespace and your request:

```text
/release-notes Draft release notes based on the changes in the current repository since the previous release.
```

If a skill shares its name with a built-in slash command, `/skill-name` invokes the built-in command instead. Mention the skill by name in your message:

```text
Use the release-notes skill to draft release notes based on the changes in the current repository since the previous release.
```

The first time a skill loads in a session, a `load_skill` tool call card appears in the conversation.

## Priority for skills with the same name

Besides directory-based skills, iCode supports inline skills defined in an agent profile. When multiple skills share the same name, iCode loads only the highest-priority one, in this order:

1. Custom directories added in the agent's **Skills** tab, from top to bottom (newly added directories appear at the top).
2. The iCode user skills directory.
3. The Agent Skills shared directory.
4. Skills in the current working directory.
5. Skills in the [workspace's reference folders](../daily-use/workspaces.md#workspaces), in workspace folder order (workflow nodes skip skills from reference folders).
6. Inline skills in the agent profile, in definition order.

If multiple skills with the same name exist inside the same location or custom directory, discovery order is unspecified. Keep only the version you want loaded.

## Appendix

### Basic requirements for creating skills

Each skill lives in its own directory with a `SKILL.md` file at the root. Minimal example:

```markdown
---
name: release-notes
description: Draft user-facing release notes from commit history
---

# Draft release notes

1. Read the commit history since the previous release.
2. Group changes into additions, fixes, and compatibility changes.
3. Include only changes observable to users.
```

#### Write `SKILL.md`

Use UTF-8 encoding for `SKILL.md`. The file begins with valid YAML frontmatter delimited by `---`, followed by instructions for the agent:

| Field | Requirements |
| --- | --- |
| frontmatter | Required; valid YAML mapping |
| `name` | Required; must match the skill directory name; 1–64 characters; lowercase letters, digits, and hyphens (`-`) only; cannot start or end with a hyphen or contain consecutive hyphens |
| `description` | Required; text up to 1,024 characters. Describe both what the skill does and when to use it so the agent knows when to load it |
| `disable-model-invocation` | Optional. Accepts a YAML boolean or the string `"true"`/`"false"`. Defaults to `false` when omitted or `null`. When the field appears once and parses to an invalid value, iCode warns and treats it as `true` (hidden from automatic matching, still invocable by name). |
| `compatibility` | Optional; text up to 500 characters describing runtime environment requirements |
| `license` | Optional; text naming the license or a license file in the skill directory |
| `allowed-tools` | Optional; text declaring pre-approved tools per the Agent Skills spec (currently retained only; does not auto-grant permissions) |
| `metadata` | Optional; YAML mapping with plain text or numeric values (otherwise ignored) |
| Body | No length or structure restrictions |

iCode skips skills that are missing frontmatter, `name`, or `description`, or that fail the validation rules above.

iCode follows the Agent Skills specification; see the [official Agent Skills specification](https://agentskills.io/specification) for complete details.

#### Add scripts and resources

A skill directory can include scripts, reference docs, and other text resources:

```text
release-notes/
├── SKILL.md
├── scripts/
│   └── collect.py
├── references/
│   └── style-guide.md
└── assets/
    └── template.html
```

* Recognized text resource extensions: `.md`, `.txt`, `.rst`, `.html`, `.htm`, `.xml`, `.svg`, `.json`, `.jsonl`, `.yaml`, `.yml`, `.toml`, `.csv`, `.tsv`, `.ini`, `.cfg`, `.css`. Use UTF-8 encoding.
* Script extensions must be included in the agent's **Allowed Script Extensions**.
* iCode scans only the skill root and up to two levels of subdirectories (for example, `references/api/guide.md` is discovered, while deeper files are ignored).
* Symbolic links and Windows directory junctions inside a skill directory are skipped; place the actual files directly in the directory.

Files that do not meet these rules are omitted from the resource and script lists without preventing a valid `SKILL.md` from loading.
