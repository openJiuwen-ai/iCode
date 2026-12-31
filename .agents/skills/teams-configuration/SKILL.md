---
name: teams-configuration
description: Inspect or change Teams enterprise connections, project workflow templates, default templates, and task configuration within the authorized business context.
---

Put `business <subcommand> ...` FIRST and options (`--json`, `--project`, `--file`, etc.) AFTER the command path.

**CLI invocation (unified across all Agent sessions)**:
- Any Agent session (regardless of launch entry) exposes the full installed business CLI.
- Entry: `ICODE_TEAMS_CLI`/user choice, then `ICODE_TEAMS_STANDALONE_CLI`, then official PATH `icode-teams` (installer default; `icode-teams-main`/`icode-teams-test` coexist). Keep its configured connection/focus. Without a default, use a sole named entry or ask among several. Fail explicitly; never try another environment, guess URLs, scan HOME/private `state.json`.
- Launch context supplies default focus (`project`, `team`). Omit `--context` (passing `--context` through Windows `.cmd` mangles quotes). Commands accept optional `--project <id>` to explicitly target or override the focused project; if neither default focus nor `--project` is available, match the workspace once with `<cli> business projects binding match --path . --json`.
- On Windows PowerShell, pass JSON via `--input-file <$env:TEMP utf8 no-BOM file>` (removed in `finally`).

**Project workflow template commands**:
- `business workflow list [--project <id>] [--include-deleted] [--query <text>] --json`
- `business workflow read --template <id> [--project <id>] [--revision <n>] --json`
- `business workflow validate --file <path> --json` / `business workflow layout --file <path> --json`
- `business workflow publish --file <path> [--project <id>] [--expected-revision <n>] [--operation-id <id>] [--set-default] [--category <cat>] --json`
- `business workflow delete --template <id> [--project <id>] [--clear-default] --json`
- `business workflow set-default --template <id> [--project <id>] --json`

Choose only the relevant topic from `references/`, then reuse it:

| Intent | Reference |
| --- | --- |
| List templates, locate by name, view or compare definitions | [Browse templates](references/workflow-browsing.md) |
| Author or edit a project template JSON; initial flow display | [Edit workflow](references/workflow-authoring.md) |
| Publish, set default, delete, or trial a template | [Publication boundaries](references/workflow-publication.md) |
| Project defaults or explicit adoption of the new project model | [Task configuration](references/task-configuration.md) |
| Enterprise systems or authorization configuration | [Enterprise connections](references/enterprise-connections.md) |
| A relevant bounded lookup still leaves ambiguous names | [Object lookup](references/object-lookup.md) |

Known queries run directly; do not enumerate help or read editing schemas first. Use `<cmd> --help --json` (or `--kind ACTION`) only for unknown arguments. Server RBAC is the single authority (project business Owner / team Owner writes templates and configuration; regular members read). A `403` (`permission-denied`) is a real server boundary—report it concisely without switching CLI or searching host source.

Browsing creates no task; first project-directory access seeds its reference templates once. Execute user-requested edit, publish, delete, set-default, trial, or task-config writes directly via CLI without forcing a web-page hop or opening a new session. When `--operation-id` is used, keep the exact ID/payload on retry for idempotent replay. Treat confirmed `status: "ok"` writes as final—skip redundant read-back. Keep credentials out of prompts, argv, and logs.

Answer concisely in the user's language (Simplified Chinese if asked in Chinese) with business names and status (use「待开始」for unstarted items). Never leak UUIDs, hashes, env vars, `.cmd` names, protocol fragments (`resultId-*`, `deliverableKey=`, `operationId`/`revision`), raw CLI output, paths, or CLI troubleshooting unless asked.
