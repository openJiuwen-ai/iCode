# Workflow authoring

For listing, name lookup, details or comparison, use [workflow browsing](workflow-browsing.md) instead.

## Project-level template model

- Templates belong to a project and are isolated per project. Reference templates seeded during project initialization are ordinary maintainable project templates—there are no permanent read-only `builtin.*` templates, and no requirement to leave the session or click “创建副本并调整” before editing.
- Any iCode session exposes the full `business workflow` CLI. Omit `--project` to use the current focused project, or pass `--project <id>` explicitly.
- Server RBAC is the single authority: project business Owner / team Owner can create, edit, publish, delete, and set default templates; regular members have read-only access and receive `403` (`permission-denied`) on writes.

## CLI workflow

Always put `business <subcommand> ...` FIRST and options AFTER the command path:

- List project templates: `business workflow list [--project <id>] [--include-deleted] [--query <text>] --json`
- Read a template (omitting `--revision` reads the latest revision): `business workflow read --template <id> [--project <id>] [--revision <n>] --json`
- Validate / compute layout locally: `business workflow validate --file <path> --json` / `business workflow layout --file <path> --json`
- Publish (create or append next integer `revision`): `business workflow publish --file <path> [--project <id>] [--expected-revision <n>] [--operation-id <id>] [--set-default] [--category <cat>] --json`
- Soft delete: `business workflow delete --template <id> [--project <id>] [--clear-default] --json`
- Set project default template: `business workflow set-default --template <id> [--project <id>] --json`

For an edit request: read the current template with `business workflow read`, write the updated JSON file cleanly in one edit using file tools, validate with `business workflow validate --file <path> --json`, and when the user requests saving/publishing, run `business workflow publish --file <path> ... --json` directly. `--expected-revision` and `--operation-id` are optional (use them when concurrency protection or idempotent replay is needed). Read raw `--json` output intact. Never search installations or host repository source code outside the session workspace and this skill's `references/`.

## Flattened JSON template format

Templates are plain JSON objects with inline `nodes[]` and `edges[]`—no `standards[]` indirection, no `defineWorkflow(...)` TypeScript wrapper, and no semantic version (`1.0.0`) field to maintain (`revision` auto-increments as `1, 2, 3...` on publish):

```json
{
  "id": "requirement-delivery",
  "title": "需求交付",
  "category": "feature",
  "nodes": [
    {
      "id": "clarify",
      "title": "需求澄清",
      "join": "all",
      "roles": { "responsible": ["任务负责人"] },
      "guidance": ["确认业务目标、范围边界与验收标准"],
      "completion": ["需求目标与验收标准已明确且与需求方确认一致"],
      "deliverables": [{ "key": "requirement-brief", "name": "需求说明", "required": false }]
    }
  ],
  "edges": [
    { "id": "clarify-design", "from": "clarify", "to": "design", "kind": "dependency", "label": "需求澄清完成后开始设计" }
  ]
}
```

## Validation invariants

- `nodes` is non-empty, node `id` values are unique, dependency edges form a DAG, and at least one entry node has no dependency or conditional predecessor.
- Every later node must be reachable through `dependency` or `conditional` edges (`information` and `rework` edges do not establish prerequisites).
- Each edge has a stable `id`, `from`, `to`, `kind` (`dependency` | `conditional` | `rework` | `information`), and nonblank `label`.
- Every `conditional` or `rework` edge MUST include `condition: { nodeId: "<from node id>", output: "<declared output on from node>", equals: <literal matching output type> }`; `rework` edges may only return to an upstream ancestor. `dependency` and `information` edges MUST NOT include `condition`.
- **No hardcoded first-node title**: users may freely name the entry node (for example「需求澄清」or any domain-appropriate name);「任务分析」is not required.
- Preserve stable template and node identities and keep unrelated nodes/edges unchanged. Publishing appends a new immutable integer `revision`; existing in-progress and completed tasks retain their creation-time snapshot unaffected.

## Flow presentation

When entering template configuration, display the current workflow in the first business response as an inline `mermaid` fenced code block followed by one short, context-specific next-step sentence inviting the user to describe changes directly (for example: “可以直接说怎么改，例如将开发拆成前后端并行，最后一起验收。”). Do not add headings, node explanations, or commentary about absent detail fields in that initial response; expand roles, deliverables, or completion criteria only when asked. If the template has no nodes yet, do not fabricate a diagram—briefly ask for the goal or known steps.

Use a simple `flowchart TD` with short local node aliases and quoted business names. Omit generic dependency captions such as “完成后继续” in the diagram while keeping meaningful labels; show `information` edges as dotted arrows, `conditional` edges with their condition, and `rework` edges with “返工” plus any meaningful condition. Do not create a `.mmd` file unless requested.

```mermaid
flowchart TD
  A["实施"]
  B["评审"]
  C["发布"]
  A --> B
  B -->|评审通过| C
  B -->|返工：需修改| A
  A -.->|变更说明| C
```

Once `business workflow publish` (or `delete` / `set-default`) returns `status: "ok"`, finish immediately without redundant read-back calls. Reply concisely in the user's language (Simplified Chinese when asked in Chinese) with business names, what changed, validation, and publication status. Never leak raw UUIDs, hashes, env var names, `.cmd` names, internal `operationId`/`revision` jargon, paths, raw output, or CLI troubleshooting unless explicitly requested.
