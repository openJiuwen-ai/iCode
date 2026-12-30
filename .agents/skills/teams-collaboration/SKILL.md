---
name: teams-collaboration
description: "Teams collaboration & icode-teams CLI (Teams 协作/项目绑定/任务/节点/材料/环境资源): resolve workspace project bindings, find/create tasks, read status/context, report progress/results, deliver/download materials, and run authorized assignments or decisions."
---

**CLI invocation (unified across all iCode sessions)**:
- Any iCode session (regardless of launch entry) exposes the full installed business CLI.
- Entry: `ICODE_TEAMS_CLI`/user choice, then `ICODE_TEAMS_STANDALONE_CLI`, then PATH `icode-teams` (`icode-teams-main`/`icode-teams-test` coexist). Keep its configured focus; fail explicitly without probing other envs or scanning HOME/`state.json`. Never waste a turn listing `env`; resolve inline in the first command (`$cli = $env:ICODE_TEAMS_CLI; if (!$cli) { $cli = $env:ICODE_TEAMS_STANDALONE_CLI }; if (!$cli) { $cli = 'icode-teams' }` on PowerShell; `cli="${ICODE_TEAMS_CLI:-${ICODE_TEAMS_STANDALONE_CLI:-icode-teams}}"` on POSIX).
- Launch context supplies default focus (`project`, `team`, optional `task`/`node`). Omit `--context` (passing `--context` through Windows `.cmd` mangles quotes). Explicit parameters (`--project`/`--task`/`--node`, JSON `scope`) override the default focus; when omitted, the CLI uses the injected focus.
- When neither default focus nor an explicit project is provided, resolve the workspace project once via `<cli> business projects binding match --path . --json`:
  - `unique`: proceed directly, naming the project. `matchKind: worktree` is a normal verified Git membership match; keep the current worktree as cwd and do not rebind to `binding.root`.
  - `ambiguous`: reply directly in plain text listing every candidate's `project.name` and `project.projectId`, then end the turn waiting for user selection (never call blocking prompt tools like `ask_user`).
  - `none`: state unbound and ask in plain text for a project name for `business projects search --query "<name>" --limit 20 --json`.
- Server RBAC is the single authority: execute user-requested reads and writes directly. On `403` (`permission-denied`), STOP and report the permission gap concisely (never inspect client internals or retry blocked calls in a loop).
- **Minimize approvals**: batch consecutive independent read-only CLI queries (e.g., `binding match` + `task.list`, or `node.context.get` + `material download`) and sequential writes for the same deliverable (e.g., `node.start` + `progress.append` + `result.submit`) in one shell command.

**Windows PowerShell JSON**: avoid inline `--input '{...}'` via `.cmd`, and **never** assign to PowerShell's read-only automatic variable `$pid` (use `$projectId` instead). Write UTF-8 (no BOM) to `$f = Join-Path $env:TEMP "teams-$([guid]::NewGuid().ToString('N')).json"` via `[IO.File]::WriteAllText($f,$json,[Text.UTF8Encoding]::new($false))`, pass `--input-file $f`, preserve exit code (`$rc = $LASTEXITCODE`), delete `$f` in `finally`, and `exit $rc`. POSIX supports `--input '{...}'` or `--input-file -`. Prefer flat read flags (`--project`/`--task`/`--node`/`--material`/`--version`) to avoid JSON quoting.

Read one topic as needed, then reuse it (do not preload all references):

| Intent / scene | Read |
| --- | --- |
| Project task management; find or create tasks | [task management](references/task-management.md) |
| Task/node status, progress, materials, assignment or results | [task collaboration](references/task-collaboration.md) |
| Explicit template trial in its test task | [template trial](references/template-trial.md) |
| Selected project-stage inputs and continuation | [project work](references/project-work.md) |
| Requirement inputs and candidate conclusion | [requirement discussion](references/requirement-discussion.md) |
| Shared version, release facts or feature scope | [release tracking](references/release-tracking.md) |
| Project environments, resources, release windows, ephemeral leases or health refresh | [environments](references/environments.md) |
| Continue, restore or hand over original session | [session handoff](references/session-handoff.md) |

`guidance.topics` and the opening prompt identify the starting topic (they organize context, not a permission whitelist). Template and configuration management belongs to `teams-configuration`.

Use topic cheat sheets directly: deliver local files in one step with `business task material deliver` (prefer over 4 separate upload/complete/publish/link calls); read material bodies with `business task material download --material ID --version N --json` (`material get` returns metadata only). Use `<exact-cmd> --help --json` (with `--kind ACTION`) only when a parameter is genuinely unfamiliar. Never list all commands, inspect source, run top-level help, or init config before ordinary work.

Discovery is read-only. Ask in plain text to disambiguate names rather than guessing IDs. Read current basis before writes. Use a fresh unique `--operation-id` (e.g. UUID) per distinct write; replay unknown outcomes only with identical ID/payload. Denied, partial, and unknown results are not success. Once a write returns `status: "ok"`, do NOT run redundant read-back verification calls—summarize concisely and finish immediately.

Answer in the user's language (concise Simplified Chinese when asked in Chinese) with business names, status (use「待开始」for unstarted/pending items, matching Web UI), and conclusions only. Never leak raw UUIDs, hashes, env vars, `.cmd` names, internal action names, protocol fragments (`resultId-*`, `deliverableKey=`, `operationId`/`revision`), raw CLI output, private paths, or CLI troubleshooting unless asked or explaining a real blocker (`ambiguous` candidates excepted). Status queries omit node counts, rounds, and timestamps unless asked; never append account IDs beside names.
