# tfs_provenance — Non-Invasive Provenance Layering Extension (TFS-MLS)

A non-invasive Python extension and agent profile demonstrating **Token Flow Steering (TFS-MLS)** input-source provenance layering on top of iCode's public `chrys.extensions` API, without modifying iCode's kernel, wire encoders, compaction engine, session history, or approval evidence.

## What It Includes

- `src/tfs_provenance/__init__.py`: Extension module (`tfs_provenance`) using `@extension.runtime`, `@extension.on_user_input`, `@extension.after_model`, `@extension.after_tool`, `@extension.on_tool_result`, `@extension.on_history_change`, and `@extension.before_model`.
- `agents/TFS-Code.yaml`: Example agent profile combining static input-authority hierarchy instructions, `extensions: [tfs_provenance]`, and `compaction.last_words_template`.
- `pyproject.toml`: Optional standalone package metadata exposing the `chrys.extensions` entry point `tfs_provenance = "tfs_provenance:extension"`.

## Install & Usage

Copy or install the extension and profile into your iCode configuration directory (`~/.chrys` on Linux/macOS):

```bash
# Option A: Install as a file extension + custom agent profile
cp -r playground/tfs_provenance/src/tfs_provenance ~/.chrys/extensions/tfs_provenance
cp playground/tfs_provenance/agents/TFS-Code.yaml ~/.chrys/agents/TFS-Code.yaml

# Option B: Editable package install into your environment
uv pip install -e playground/tfs_provenance
cp playground/tfs_provenance/agents/TFS-Code.yaml ~/.chrys/agents/TFS-Code.yaml
```

Run with:

```bash
icode -a TFS-Code
```

When disabled (default `Code` agent without `tfs_provenance`), core iCode runtime behavior is completely unchanged.

## Design Highlights

1. **Zero Core Intrusion & Prefix-Cache Preservation**: Never rewrites tool outputs (`@extension.after_tool` returns `None`), user messages, or dropped compaction archives. Clean local turns return `None` from `@extension.before_model` with zero extra context injection.
2. **Tail-Anchored Dynamic Guard**: Emits a single-key `ContextUpdate("tfs_provenance", ...)` at the tail slot only when active untrusted/external channels (`skill`, `web_fetch`, `web_search`, `mcp`, `doc_converter`, `extension.*`, `hosted`) or delegated/replay states are present, and deduplicates consecutive identical reminders.
3. **Resilient Across Retries, Rollbacks, Compaction & `previous_response_id`**:
   - Prunes rolled-back or withdrawn turns cleanly via `on_history_change`.
   - Re-emits updated provenance guidance in `incremental=True` (`previous_response_id`) continuation requests when new untrusted outputs arrive.
   - Emits `withdraw("tfs_provenance")` before issuing an updated update if an earlier boundary reminder was compacted away.

## Known Upstream Extension API Limitations

Observed when running strictly against unmodified `chrys.extensions`:

1. `ObservedCall` has no `kind` field, and `ToolCall.call_id` in `after_tool` is an internal 12-char call ID rather than `ObservedCall.call_id` (`provider_call_id`) or `execution_id`, requiring fallback correlation by `(name, result_digest)`.
2. `extension_context._snapshot` filters out `summary` (`compressed_context`, `[LAST_WORDS]`), `hook_context`, and `system_generated` (`<available_skills>`, `<mcp_instructions>`), so extensions cannot inspect those blocks directly in `before_model`.
3. `RequestMessage` does not expose `event_id`, and upstream steering/retry replay re-encodes injected user inputs with `source="unknown"`, requiring text-digest correlation against `on_user_input`.
