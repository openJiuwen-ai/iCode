# Workflow publication boundaries

Validating a local template file, publishing a new revision, setting the project default template, soft-deleting a template, and running a trial task are separate actions. Execute whichever action the user requested directly via CLI subject to server RBAC; do not force a manual web-page click or require opening a new session.

- **Publish (create or update)**: `business workflow publish --file <path> [--project <id>] [--expected-revision <n>] [--operation-id <id>] [--set-default] [--category <cat>] --json`. Validates and appends the next monotonically increasing integer `revision` (`1, 2, 3...`). `--expected-revision` and `--operation-id` are optional—pass them when optimistic concurrency protection or idempotent replay is needed.
- **Set default template**: `business workflow set-default --template <id> [--project <id>] --json` (or pass `--set-default` on `publish`).
- **Soft delete**: `business workflow delete --template <id> [--project <id>] [--clear-default] --json`. Marks the template deleted while preserving historical revisions so existing tasks remain intact. Deleting the current project default template fails with `409 default-template` unless another default is chosen first or `--clear-default` is passed.

**Impact rules**:
- Publishing a new revision never modifies in-progress or completed tasks (they run on their immutable creation-time snapshot); newly created tasks automatically adopt the latest revision.
- Soft-deleting a template (including a seeded reference template) never breaks existing tasks or history, and prevents new tasks from selecting it.
- Never automatically publish or delete unless the user explicitly requested it.

**Permissions and idempotency**:
- Server RBAC is the single authority: project business Owner / team Owner can publish, delete, and set defaults; regular members have read-only access. If the server returns `403` (`permission-denied`), report that permission boundary concisely without switching CLI or inspecting host source.
- On unknown write outcomes, retain the exact `--operation-id` and payload for idempotent replay instead of inventing a new publication.
- A trial task uses an existing real project and real template snapshot; never fabricate a project or business task.
