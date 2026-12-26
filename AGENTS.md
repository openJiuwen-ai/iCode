# AGENTS.md

**Read [the TUI rules](src/chrys/app/tui/AGENTS.md) before developing or reviewing the TUI**, including tests, patches and Textual upgrades outside that directory.

Use **iCode** / `icode` for users and **iCode-TUI** for distribution. Preserve `chrys` in imports, storage, environment, protocol and data keys.

Trace each change from the affected state or side effect to its producers and consumers. Check what survives cancellation, retry, restore and replay across the affected frontends.

## Commands
Set up with `uv sync`. Use `uv run` for pinned tools. Headless `icode run` and `icode workflow run` bypass approvals.

```bash
uv run python scripts/chrys_test.py --smart --paths <changed files...>  # default
uv run python scripts/chrys_test.py --full   # only when requested
uv run pytest tests/x/test_y.py::test_fn -n0 # debugging
uv run ruff check src/ tests/ scripts/chrys_test.py scripts/check_wheel.py scripts/calibrate_gc_freeze.py scripts/gc_freeze_calibration_math.py scripts/chat_panel_workloads.py hatch_build.py scripts/i18n_mo.py
uv run ruff format --check src/ tests/ scripts/chrys_test.py scripts/check_wheel.py scripts/calibrate_gc_freeze.py scripts/gc_freeze_calibration_math.py scripts/chat_panel_workloads.py hatch_build.py scripts/i18n_mo.py
uv run ty check --error-on-warning --python-platform linux src/chrys  # repeat for darwin and win32
```

## Verification, gates & commits
- Pass only this task's changed paths, including deletions and both sides of renames. Read the final `Summary:` and exit codes. Add Smart Test watches for repo files tests read without importing.
- Smart Test is a local optimization only. Report the suites actually run. Python 3.9 workflow-worker cases skip without a matching interpreter (`CHRYS_PY39_INTERPRETER`). CI/CD keeps its direct complete PR gates and must never use Smart Test to select or skip tests.
- Verify pytest paths before xdist runs. For directories pass `-m "not integration and not gc_calibration"`. Direct pytest includes integration by default and explicit `-m` replaces the configured filter.
- Check Ruff, formatting, ty, i18n and build separately as applicable. For packaging run `uv build` and `uv run python scripts/check_wheel.py dist/icode_tui-*.whl`.
- Refresh affected builtin workflow manifests and the trajectory wait manifest with the guards' commands. Review every reopened wait and reapply valid rules. CI accepts `unresolved`.
- Protect concurrent edits. Undo probes with inverse edits, never stash or restore whole files. Use `git archive` in scratch to test HEAD. Run both Ruff commands before committing (check edits unless given `--no-fix`). Stage explicit paths and commit with `--no-verify` to avoid hook stashing.

## Releases and dependencies
- Never loosen pins to unblock a change. Pin Actions to SHAs and supply inputs previously inferred from selector branches (`toolchain`, `tool`).
- Pin Python dependencies with `==` except documented ranges. Commit `uv.lock` and run `uv lock --check`. Sync Ruff with pre-commit and Babel across build and dev groups.
- Update Pillow with `scripts/offline_wheel_overrides.txt`. Mirror the published GitHub tag immediately on GitCode or sync deletes it. See `.github/workflows/pillow-manylinux2014.yml`.
- Pin full CPython in `.python-version`. Match `PYTHON_BUILD_STANDALONE_RELEASE` across `.github/workflows/cd.yml`, `scripts/build.sh` and `scripts/build.ps1` for every release target.
- For version bumps update `pyproject.toml`, run `uv sync`, regenerate i18n with the installed version and commit all three together.

## Source map (`src/chrys/`)
- Import within a layer or downwards only: `app → orchestration → service → kernel → foundation`. Register new top-level modules in `TIER_ORDER`. Type-only imports are normally exempt except for explicitly banned edges. Use relative imports inside the kernel and its public API from outside.
- Below `app`, defer heavy and dev imports so headless and ACP startup stay lightweight. Keep `chrys.extensions` stdlib-only and backward compatible.

## Conventions
- Match adjacent file headers and use `from __future__ import annotations`. State invariants without issue or PR numbers. Use literal Unicode except for invisible or confusable characters and lone surrogates. Specify UTF-8 for text I/O.
- Use typed fields or Protocols even for doubles. Reserve `getattr`/`hasattr` for external boundaries. In production replace assertions with raising checks or typed accessors, never casts, ignores or silent returns.
- Keep runtime paths async and cleanup cancellation-safe. Use platform abstractions for behavior and guard OS-only imports. On Windows use IOCP for handle waits. Executor waits starve the loop. Keep handles open through deregistration, bound cancellation cleanup and never give a real proactor fake handles.
- Validate persisted and external data before defaulting or keying. Distinguish missing, null and falsy values. Strict integers exclude booleans and floats. Restrict Pillow formats even through indirect decoders.

### Documentation and localization
- For user-visible changes update both `docs/en/` and `docs/zh-Hans/` in the same change. Register pages in `docs/index.yaml`. Use GitHub anchors and explain actions and visible results.
- Localize display prose only. Keep model, tool, protocol, persisted marker, diagnostic, ACP and CLI entry-point text in English. Use module-level `msg` declarations and bind `{app}` to `APP_DISPLAY_NAME`.
- For added, changed, moved or removed messages use `uv run python scripts/i18n.py` with `extract`, then `update`. Translate new/fuzzy entries in `locales/zh-Hans/LC_MESSAGES/chrys.po`, clear fuzzy flags and run `check`. Repeat to confirm stability. Update the catalog oracle IDs. Never commit MO files or run the pipeline concurrently with pytest.

## Architecture & control flow

### CLI, ACP and runtime startup
- Decide sandboxing before dispatch or starting threads. Each browser session decides separately. Delegate unavailability to the shared policy, which accounts for who requested confinement. Limit host-storage privileges to synchronous internal I/O, never callbacks or child launches.
- Reuse runtime bootstrap. Update the entrypoint guard for new dispatch patterns. Preserve same-origin referrers for browser form POSTs.
- Show singular CLI nouns, accept plural aliases and default listing groups to `list`.
- Reserve ACP stdout for JSON-RPC. Send logs to stderr. Non-interactive children must set stdin explicitly because it may be the protocol pipe. Use managed subprocess helpers and the Windows hiding wrapper for synchronous runs. Never use `CREATE_NO_WINDOW` (console resets).
- Accept only HTTP client-supplied MCP servers with literal headers. Keep ACP questions unbounded unless explicitly configured.

### Events across frontends
- Route frontend–backend events through EventBus. Subscribe before triggering work. Use exact event types with `subscribe`. Only `stream` also matches subclasses. Await EventBus publication even though it guarantees neither handler success nor stream consumption. Register new turn events in the headless stream and include the session ID or ACP and CLI can silently miss them.
- Bind invocation origin before awaiting. For admission and continuation, match the logical invocation across attempts. For publication, match the exact attempt. Exclude workflow traffic from ordinary chat on all surfaces. ACP and headless chat also exclude side questions. Keep child prose private in host streams. Discard abandoned thinking and buffered output. Never append a completion snapshot as new text.

### Execution ownership and session transitions
- Never retain loaded agent state across an await. Once acquired, hold execution ownership through final save even if admission fails. Workflows exclude concurrent turns and rebuilds. Track retry handoff per call. After transfer, cancellation must not make the former owner release the resource.
- Settle session transitions exactly once. Read the original command's result, never infer success from a notification. Publish projections and notices, not terminal request errors. Retry with a fresh command.

### Settings, profiles and workspace trust
- Repositories cannot opt themselves into settings, hooks or skills. Require separate user opt-ins and deny workdir settings unless explicitly allowed.
- Use `load_settings()` in production. Keep `Settings.from_env()` for compatibility only. Never load or migrate `.env` files. Keep environment settings fixed after bootstrap. Rebuild from base settings plus live session choices. Never feed session overrides back into the next reload. For profile edits check stored names on case-insensitive filesystems.
- When settings affect live connections, check [MCP refresh](#mcp-connections-and-web-access).

### Agent builds, tools and extensions
- Check main, sub-agent and workflow builds together for shared tools, MCP, skills, web, start hooks and extensions. Preserve intentional differences. Configured memory belongs to main and workflow builds, Auto Memory to eligible main agents only. Keep CLI Auto Memory guidance read-only under BYPASS. Linked worktrees share repository identity.
- Assemble local tools through packs and use shared name reservations before adding MCP and extensions. Implement new pack tools in the tool itself. Do not intercept their kind in middleware to perform their work. Tool parameter annotations must resolve at runtime. Use kind helpers and `tool_error` so failures retain metadata across execution, save and replay. Expose exception text only via `ModelVisibleToolError`.
- Check [approval](#approval-and-execution) for tool side effects and [rollback](#files-and-rollback) for file changes.

### Sub-agents and workflow nodes
- Keep structured validation in callers and child failure handling in the shared shell. Only TUI chat and opted-in ACP clients may pause for child retry. Workflow nodes never pause for that decision. Headless runs must not depend on user interaction. Keep pending child records until parent save succeeds. Use `FinalSegment.of` for kernel child results. Returning `response.text` can leak intermediate prose to the parent.
- For ACP children auto-retry only spawn and initialization, never session creation. Protect audit and pending files, redact argument values and retain full commands only as keyed HMACs.

### MCP connections and web access
- Include all connection-affecting inputs in MCP cache keys. Isolate bound servers by build and consumer, wrappers and result limits by consumer, and disclosure state by run. Keep old leases valid through refresh and discard aborted candidates.
- Bad web config should disable only web tools. Route web traffic through the shared IP-pinned client.

## Trust boundaries

### Plugins and grants
- Bind any required plugin confirmation to the exact plan. Verify content and recheck the baseline under lock. Never widen grant scope or reuse revoked IDs.
- Preserve managed plugin influence on history through disablement and rollback. Block grant reuse and positive learning from affected history, but honor explicit human withdrawals. Check [approval evidence after restart](#approval-evidence-and-restart).

### Approval and execution
- Only pre-tool and prompt-submit hooks may block or ask. Only pre-tool hooks may rewrite arguments. Hooks never grant approval.
- Use the public `shell_filter` API. For read-only shell decisions examine the full invocation, including wrappers, substitutions, flag values and operands. Fail closed on incomplete parsing. Test similar safe and side-effecting forms.
- Keep launch approval mode separate from per-tool rules. Share it across chat, workflows, new sessions and restore. Never persist it. When learning decisions, distinguish explicit refusal from silence or interruption. Preserve session scope and verify withdrawal targets.
- Invalidate execution and descendants synchronously before teardown awaits. Bind decisions, hooks, remembered grants and final side effects to that lifetime, including ACP, sleep and ask-user. Accept one winner, drain grant tasks per pass and close each trace once on every exit.

### Approval evidence and restart
- Capture approval evidence from the prepared request, after compaction. Tag provenance without mutating shared metadata. Trust only host-verified user answers. Separate hook overrides, tool claims and remote identities. Isolate ACP input by transport.
- Keep legacy approval judges compatible. Preserve live evidence across compatible rebuilds and retry rollback. Bind it before terminal polling clears continuation state. After restart mark missing prefixes unavailable.

## Files and rollback
- Resolve paths from the owning session, never process cwd. Preserve raw filesystem identity through persistence, events and child launches. Sanitize only output copies. Fuzzy correction is read-only. File tools and the shell must agree on session storage ownership even through path aliases.
- Shell Git calibration includes both command and primary workspace directories, even outside the workspace. Neither a snapshot nor a successful exit proves a tool changed a file. Never attribute later files to skipped operations, even after restore.
- Use one rollback selection for confirmation, recovery and restoration. Distinguish all files from an empty selection. Protect discarded versions even with no restore writes. Hidden dependencies may require verification but grant no write access.
- Exclude reserved Auto Memory paths and session-owned temporary files during rollback preparation and restore. Revalidate before writing. Missing or unreadable required backups block file restoration for the range. Allow explicit conversation-only rollback. Verify unselected files and recovery copies too.
- Keep idle cleanup opt-in. Remove only verified inactive-session backups under verified storage. Preserve checkpoints and mutation metadata.

## Model requests
- Represent wire differences with API styles and variants, not provider IDs or codec subclasses. Separate wire shape from storage capability. Require explicit storage opt-in and honor the client's stateless veto. Clear provider session IDs on retry, interrupt or incompatible restore. Require matching workspace and fingerprints for reuse. Local history remains authoritative.
- Use the shared error classifier. Retry name-not-found only for a first hop that previously answered in this process. New rules follow explicit causes only, as implicit chains can contain stale failures. Keep codec repairs until tests prove their cases impossible. Count adapter retries separately. Never retry an Anthropic thinking mismatch against explicit `prefix_mismatch_behavior: error`.
- Replay reasoning only in its original format and field. A provider name alone cannot identify the dialect. Check every adapter that reads shared protected data when adding a writer.

### Retry and replay
- Separate local per-call retries from service-side whole-run retry. After stall exhaustion only main and kernel workflow runs may fall back to non-streaming. Local fallback gets a fresh budget, service-side one attempt. A resumed workflow attempt is distinct from a resend. Check [extension observers on rollback](#extension-observers-and-workflow-rollback).
- Once answer text is visible, preserve it and report the error. Block all automatic resends, including overflow, blank and fallback. Reasoning can repeat. Count actual exposure on each surface: buffered headless answers are unseen, TUI child segments count on completion, workflow node answers count everywhere.
- Never retry admission failures. Only runs with a wire retry policy may resend for overflow or an unseen blank response, once each per logical call, independent of transient and stall budgets. Other rejected responses are terminal.
- Any answered local call blocks whole-run retry, even an invalid or failed call. Synthetic interruption results do not count.
- Block replay of unknown or side-effectful hosted work even if decoding fails. Check the entire run for whole-run retry and only the current response for wire retry. In every build path, retain evidence across polls of that response, including failed polls.
- Polling resumes an existing response. Keep input consumed by its original request, never replay it on a poll and leave new input queued. Invalidate continuation tickets when replacing history.

### Compaction
- Choose one mode per request. Never add routine post-run folding to a conversation with a compaction strategy. It invalidates cached prefixes. Preserve scheduled boundaries and their suspension across restart and retry rollback.
- Report strict overflow before deciding retries. Exclude 413, 5xx and thinking-binding refusals. When enabled outside the summarizer itself, schedule compaction even below threshold. Compact before the single eligible wire resend. A smaller provider window, live continuation, blocking hosted work or second overflow rules it out. When the provider reports a smaller window, show both limits on main and child failures. Output truncation without reasoning tokens flags the next pass but stays terminal.
- Record prefix changes at commit before awaiting. Skip cache comparisons across rebuilds. Count displaced reminders again before reporting a fold, including queued folds. Consecutive token counts must reconcile.
- For cut-off LAST_WORDS, request a shorter note once if possible. Preserve usable partial text with a notice even on overflow or extension fallback. Shrink the prompt on overflow. Never accept tool-bearing or undersized fragments. If note recovery fails, stop dropping current-turn work for the rest of the turn.

## Transcript and history
- Centralize new history edits in `SessionHistoryManager`. Check other writers across main, child and workflow conversations, including retry, restore and rebuild.
- Record trajectory only after commit and never block the user on it. Construct drafts at emission so timestamps and sequence reflect the same operation boundary.
- Call IDs recur across exchanges and message IDs across archives. Pair within each exchange, including on TUI and ACP replay. One result can answer several same-ID calls. Never pair globally or by count. Preserve occurrence IDs on every copy.
- Across the model boundary, copy message wrappers but share content objects. Identity links outgoing content to history and distinguishes echoes from new work.
- Streaming fragments can change identity during assembly. Anchor mid-stream effects by role, call IDs and content signature. Reassembling the final response downstream loses execution order and result metadata. Never infer either from position. Fail closed on missing order. Pin copy semantics in the copy-freshness tests and guard long-lived identity caches against ID reuse.

### Extension observers and workflow rollback
- Keep [extension observers](docs/en/guides/extensions/python-extensions.md#observe-execution) consistent with retained history. On workflow loop rollback invalidate only events from the revoked iteration, including its retries. Check folded inputs before withdrawing hook notices.

### Reminders and LAST_WORDS
- Attach reminders to per-call user copies only. Keep the delivery record on the original user message and preserve it through rewrites. Replay byte-for-byte to preserve the cached prefix. Keep superseded memory in history but omit its obsolete body on replay, retaining replacement and withdrawal notices.
- Replace LAST_WORDS on the same message throughout a turn. Forks must resolve the note's records in their own copy. Repair a missing or stale legacy note only when delivered.

### Turns and input
- Preserve displayed answers on interruption or failure. Continue and steer withdraw only the trailing answer, keeping tool exchanges. Never send a request ending in assistant text. Remove exactly those segments across live and replayed views, including nested agents and ACP.
- Use the shared turn helpers. Neither user role nor text alone opens a turn. Never mint legacy `_continuation` placeholders or deduplicate injections by text. Mid-turn input stays in the turn.
- A steer interrupts only from attempt start until a tool-free final answer lands. Outside that window it only queues. Latch it before any await, settle committed work, close outstanding calls across frontends and continue in the same turn without repeating hooks. Continue only if the cause remains steer and no stop or shutdown intervened. Return undelivered input to the user instead of starting another run.

## Persistence
- Distinguish lock contention from storage failure. Catch `TimeoutError` before its parent `OSError`.
- Reject empty session IDs before deletion. They resolve to the sessions root. Use resolved owner-verified storage paths. Never let a project redirect session storage.
- Keep workspace membership out of session files. Decide which artifacts a fork inherits and rebind parent references. Exclude remembered grants, live logs and the parent session’s top-level `tmp/`, preserving nested namesakes.
- Register new provider-state keys in `src/chrys/service/state/serializers.py` or saves silently drop them. Verify round trips with meaningful falsy values. Keep legacy compatibility read-only on load. Never mix crash recovery with backup repair. Consider recovery only when explicitly requested and the active lock is owned or free. Prefer it when newer or the primary is absent or unreadable.
- Treat selector metadata as a read-only workspace hint. After acquiring the active session lock, recheck identity and session kind and derive state and metadata from one checkpoint before migration or repair. Failed startup restore must neither save over the session nor silently start a new one.

## Testing rules
A guard that can't go red is worse than none — it is believed. Check `tests/support/` before adding helpers or doubles.

- Prove new guards catch realistic mistakes under normal xdist concurrency. Mark portable whole-repo scans outside `tests/architecture` with `@CI_LINUX_ONLY`. Test the production boundary and every writer of shared state. Keep an engine-driven test per kernel↔middleware contract. Fix transcript violations at the source. Change the oracle and its negative tests together only for a real contract change.
- Keep doubles faithful to signatures, missing attributes, omitted arguments and exact results. Avoid catch-all keyword parameters.

### Waits and teardown
- Use `wait_for` for readiness. Assert or branch on `wait_until`. No fixed sleeps or count-based polling. Use a zero-delay yield only to force a known interleaving. Wait for readiness or producer completion and surface early failures.
- Prove the task is pending before releasing a race blocker. Before interrupting, injecting or approving, prove the run reached the intended phase. For tool execution, hold the tool and gate on call count. A frontend completion event can precede persistence. Use `await_run_task_chain` before reading final engine state.
- Use `ENGINE_TURN_TIMEOUT` for turns and process cold starts. Share `ENGINE_TEST_WAIT_TIMEOUT` across serial waits. Budget `wait_until` and raw `asyncio.wait_for` separately because they ignore `with_wait_deadline`. Include production delays and stay below the test timeout. Never scale by OS or inflate for flakes.
- Own and tear down all background work. Never globally silence or detach the path under test. Check a process captured while alive to prove reaping. PIDs can be reused.

### Isolation and failures
- Preserve fixture isolation. Redirect child `HOME`, `USERPROFILE` and `APPDATA` to temp. Mark non-loopback traffic `integration`, including subprocesses. Bind port 0 and keep the socket to avoid a port selection race. For direct HTTP tests use `direct_route`. Clearing proxy variables still permits system proxies on macOS and Windows.
- Use scoped monkeypatches for environment changes. Never undo the shared fixture mid-test. Set absent keys before `delenv` so teardown removes later writes. Patch where a name is used. Shadow clocks and sleeps locally instead of changing stdlib modules.
- Use `git_repo_factory` and owner-verified file fixtures. Probe filesystem semantics. Keep parametrization deterministic across workers and move blocking setup off the event loop.
- For flakes read stall diagnostics first, establish the cause and reproduce before/after. If deterministic scheduling is impossible record platform, worker topology, seed and stress runs. Check similar sites. Quarantine only confirmed flakes with owner or issue, signature and expiry. Inspect xfails for new failure modes.
