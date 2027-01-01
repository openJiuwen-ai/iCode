# Chrys ACP Frontend API

Reference for the ACP surface that non-TUI clients (e.g. the VS Code extension)
use to reach parity with the Textual TUI. Source of truth is the code — keep this
in sync with:

- `src/chrys/app/acp/server.py` — request routing, standard methods, notifications
- `src/chrys/app/acp/session_manager.py` — session/profile/config backend behavior

Related issue: #355.

## Design model

Chrys has one backend runtime (`AgentEngine` + `ChrysSessionHost`) driven by an
internal `EventBus`. Two frontends consume it:

- **TUI** — subscribes to `EventBus` events directly and calls engine/session
  helpers in-process.
- **ACP clients** — speak standard ACP plus a set of Chrys-private extensions.

Goal: a *symmetric frontend contract* — anything the TUI can do, an ACP client can
do through ACP, without reaching into Chrys internals.

Direction principles:

1. ACP clients never call Chrys internals. Missing capability becomes an ACP
   method/event, not a private import.
2. Prefer standard ACP. Only fall back to an extension when ACP has no concept for
   the capability (see *Standard vs. extension* below).
3. Events describe runtime *facts*; each frontend renders them its own way — no
   frontend-specific payload shapes.
4. Some UI stays frontend-native even with a shared backend: editor diff rendering,
   terminal integration, file pickers, notifications, settings UI.
5. Extensions use the `chrys/*`, `session/*`, `sub_agent/*`, `profiles/*`,
   `providers/*`, `settings/*`, `workflows/*`, or `mcp/*` namespaces and are documented here.

## Transport

Standard ACP methods are dispatched by name. Everything Chrys-specific rides on two
ACP escape hatches:

- **`ext_method(method, params)`** — request/response. Client → backend for
  actions/queries; backend → client for `chrys/request_input` (the `ask_user`
  callback). Dispatched by the `method` string in `ChrysAcpServer.ext_method`.
- **`ext_notification(method, params)`** — one-way backend → client push, bridged
  from `EventBus` events in `_handle_chrys_extension_event`.

Param keys are camelCase; most request handlers also accept the legacy
`session_id` spelling. Unknown methods raise JSON-RPC `method_not_found`.

Keep reading stdout while a request is pending, including during approval.
The server queues up to 64 frames within one stdio byte budget, including the
frame being written. Up to 64 more callers can wait for capacity. A response
too large for one frame returns JSON-RPC error `-32603` with its request ID
when the error fits. Check session state before retrying a mutating request.
A broken pipe, a stalled asynchronous write (30 seconds), excess waiting
callers or an update that cannot fit in one frame closes the connection.
Each completed write resets the stall timer for the remaining frames.

### Capability discovery

`initialize` declares the extension surface under `agentCapabilities._meta.chrys`:

```json
{"apiVersion": 2, "methods": ["session/delete", "..."], "notifications": ["chrys/runtime_update", "..."]}
```

The two lists are the server's own dispatch tables (`ACP_EXTENSION_METHODS`,
`ACP_EXTENSION_NOTIFICATIONS`), so a client can branch on the running build
instead of on error codes; `chrys/request_input` is a callback the server sends,
not a method it dispatches, so it is not listed. `apiVersion` changes only when a
declared name's meaning changes incompatibly, not when one is added — a client
gates on presence per name. The lists are pinned to the code by a test.
Version 2: a failed subagent pauses only for a client that declares it (below).
The same object always carries `sandbox` (`state`: `active`, `degraded` or
`inactive`; `requested`; `mechanism`; `reasons`), and the notification list always
includes `chrys/sandbox_denied`. These entries advertise protocol support, not
active confinement. Clients must inspect `requested` and `state`: a disabled
sandbox reports `requested: false`, `state: inactive`; a requested but unavailable
sandbox reports `requested: true`, `state: inactive`, with `reasons` explaining
why. Do not infer protection from the presence of either capability entry.

The client declares what it handles under `clientCapabilities._meta.chrys`:

```json
{"subAgentPause": true}
```

`subAgentPause: true` (exactly `true`) says the client shows a paused subagent
and answers it with `sub_agent/retry` or `sub_agent/abort`. Without it a failed
subagent ends immediately. The parent model receives a failure report.
The client receives `chrys/sub_agent_settled` and a compatibility
`chrys/sub_agent_aborted` notification. A session keeps
what the `initialize` before it declared, for its whole life; a client
initializes once per connection.

## Standard ACP

Implemented standard methods:

- Lifecycle: `initialize`, `session/new`, `session/load`, `session/list`,
  `session/prompt`, `session/cancel`, `session/close`, and the top-level
  `delete_session`.
- Server → client: `session/request_permission` (approvals), `session/update`
  (agent message/thought chunks, tool calls, `usage_update`, `session_info_update`,
  `current_mode_update`, `plan`). The `plan` update mirrors the builtin todo
  list: streamed live from `TodoListUpdated` events during a turn, and re-seeded
  unconditionally (empty entries = clear) on `session/new`, `session/load`, and
  after `session/rollback` — both to a turn and to welcome.

`session/prompt` takes text, resource links and embedded text resources (sent as
text), and, when the model profile has vision, images. An image needs an `image/*`
`mimeType`, but its bytes name its type; anything but PNG, JPEG, GIF or WebP fails
the whole prompt with `invalid_params`. Audio and embedded blob resources fail the same way.
`session/load` and `session/rollback` replay the images a user message was sent with
right after its text (alone, for a message that had no text), each as an `image` block in
its own `user_message_chunk` with the same `messageId` and `_meta.chrys` turn ids as the text.

`session/load` and `session/rollback` replay folded segments first, oldest to
newest, followed by the remaining transcript. Updates for a folded segment carry
`_meta.chrys.compressedContextId` alongside any turn labels. Each segment ends
with its own `chrys/context_compressed` notification, after any synthesized tool
results. A summary with no original messages sends only that notification. Close
one fold entry per notification and distinguish repeated context IDs by their
order. A rollback to turn 0 does not replay history.

Wait for `session/load` to finish before starting a prompt, retry, workflow or
rollback on that session. While the server replays history, these requests
return `invalid_params` before changing the conversation. A load during an
admitted turn or rollback synchronization also reports a conflict. Wait for
the current request to finish before trying again. Concurrent loads replay
one at a time per session. Other sessions can load independently.

`session/new` and `session/load` accept `additionalDirectories` (advertised via
`SessionCapabilities.additionalDirectories` in `initialize` so clients surface the
option); the manager builds a multi-dir `Workspace` and passes it to
`ChrysSessionHost(workspace=...)`. All `cwd` / `additionalDirectories` paths must be
**absolute** (ACP contract) — a relative path is rejected rather than resolved against
the ACP server's process cwd, which would bind the session to the wrong workspace.
For Unspecified sessions, on `session/load` of an inactive session, supplied `additionalDirectories` are
**authoritative** and replace the saved additional roots, with the primary cwd kept
first so an unchanged scope still reuses an OpenAI Responses service session. A
non-empty list narrows/swaps scope; an explicit empty list `[]` clears the saved roots
entirely. Unspecified chat sessions save their installed roots with the conversation.
Omitting the field (`null`/absent) restores those roots for an inactive session.
When a load reuses an active Unspecified session, omit the field to keep its
installed roots: any explicit list, including `[]`, or MCP overlays is rejected,
so close the session first. For Unspecified sessions, `session/list` treats a non-empty
`additionalDirectories` list as an exact, ordered filter on the session’s reported extra roots.
Omitting the filter or sending an empty list includes all sessions for the `cwd`.
Each session reports its own roots via `additionalDirectories` in the response.

Active Unspecified sessions are listed at their current cwd with their installed extra roots.
Load, history, turn details and delete check that current cwd. Closed Unspecified sessions
are listed and deleted at their saved cwd.
For workspace sessions, list, load, history and delete use the installed scope
while the session is active and the registered scope when it is closed.
A cwd pointing to the same physical directory is
accepted, including a case alias on a case-insensitive volume. List reports the
primary folder's physical path. A closed workspace session lists existing
reference folders in `additionalDirectories`. An active session lists its
installed reference folders, including ones that have since gone offline.
List skips the additional-directory
filter for workspace sessions. If any candidate is Unspecified, list validates
the requested directories as usual. An invalid directory then fails the request.
A cold load checks the resolved request `cwd` against the registered primary and
runs in the validated directory. Omitting `additionalDirectories` keeps the
registered reference folders. An explicit list sets the roots for that load, and
`[]` clears them for that load. A listed folder that no longer exists does not fail a
cold load: a workspace session skips it with a warning, and an Unspecified session keeps
it in its folder list. The registered definition stays on disk. An active
load accepts omission or the same ordered roots that list reports. Close the
session before loading it with different roots.
Changing the physical directory of an active session with `session/set_workspace`
makes it Unspecified if it belonged to a workspace. If the session is in a
workspace and the directory stays the same, it keeps the workspace and skips
the soft restart. For an Unspecified session, the agent soft-restarts on every
call. The returned `primaryCwd` uses the installed path spelling.
The returned `workingDirs` lists the session's installed reference folders.
If rollback restores an earlier working directory, subsequent workspace commands use that directory.
Stop, close and delete can abandon the initial directory precheck without waiting
for it to finish. A cancelled precheck cannot later change the workspace.
If installation succeeded but later cleanup failed, the installed workspace
and runtime information are synchronized before reporting the error.
The runtime update for an installed change completes before another change or
host shutdown can pass it, so the notification and RPC response describe the
same installed workspace.

### Workspace slash commands (standard)

`session/new` and `session/load` publish an
`available_commands_update` with `workspace` and its action hint.

A prompt that is one text block whose only line of text starts with `/workspace` is handled as a workspace command and is not sent to the model. Whitespace and blank lines around the command are ignored. Path arguments keep their spaces as typed. Any other prompt, such as one with text before the command, a second line of text or more blocks, goes to the model as usual.

A `session/cancel` notification can abandon a workspace command's pending reads or runtime build. The prompt ends with `stopReason: "cancelled"` for an abandoned switch. A selection written before a cancelled build is kept for the next open, and the client receives a warning while the current runtime keeps its previous workspace. A newly created workspace definition stays available if cancellation abandons the join.

Send a workspace command as one text block in `session/prompt`. iCode replies
with an `agent_message_chunk` and returns `end_turn`. The reply explains errors.
These requests carry no turn usage or turn metadata. History replay omits the
command and its reply. During a turn, the command replies immediately that the
agent is busy.
Configuration failures retain their repair hint; when no display message exists,
the reply includes the original diagnostic.

| Command | Effect |
| --- | --- |
| `/workspace` | Show usage and available actions. |
| `/workspace switch` | List workspaces with their primary folders, include Unspecified, and mark the current selection. |
| `/workspace switch <name>` | Join the named workspace if its primary folder is the current cwd. |
| `/workspace switch Unspecified` | Switch the current session to Unspecified and keep its cwd. |
| `/workspace new <name>` | Create a workspace at the current cwd and join it. |
| `/workspace rename <new name>` | Rename the current workspace and retain the session's installed directories. |
| `/workspace add-folder <path>` | Add a reference folder to the current workspace. |
| `/workspace remove-folder <path>` | Remove a reference folder from the current workspace. |
| `/workspace delete <name>` | Delete the named workspace. |

If a workspace's primary folder is missing, the switch reply names the workspace
and its primary folder. If the folder exists at a different cwd, the reply identifies
the folder to open in the editor and gives the command to use in a new conversation.
Editor-supplied directories apply when creating or loading a session. As in the
TUI, joining a workspace or editing its folders through a workspace command
installs the workspace definition. Switching to Unspecified keeps only the current
folder. Missing-reference-folder warnings cover the folders checked for that open
or change. Reopening an active session keeps its installed folders. A cold load
checks the editor-supplied folders when present; an edit with the same missing-folder
set does not repeat the warning.

### Session modes — approval mode (standard)

Approval mode uses ACP's native session-mode mechanism, not an extension:

- `session/new` / `session/load` advertise `modes` (`SessionModeState`):
  available `manual` / `auto` / `bypass` + the current mode.
- `set_session_mode(mode_id, session_id)` switches it.
- By default a successful `session/set_mode` has an empty result. If the client declares
  `clientCapabilities._meta.chrys.modeResult: true` and the server echoes the flag in
  `agentCapabilities._meta.chrys`, the response carries `_meta.chrys.modeResult`
  with `mode`, `revision` and `warningCodes` for that request. Compare revisions only
  within a live session. A missing receipt is an acknowledgement only. Do not retry
  the write to recover metadata. On a healthy connection
  it emits one standard `current_mode_update` (`session/update`) per call, including
  repeated selections and changes during a turn. Use the response to settle
  the request. Notifications refresh the view and have no request ID.

The switch is **per-session**: it updates the live approval middleware and does
not write the global settings-document default. `session/set_config_option` can
persist a default approval mode, which is what a later TUI launch reads: every
session of an ACP server starts on the server's own `--approval`.

### Session models — model switch (standard, per-session)

Model selection uses ACP's native model mechanism:

- `session/new` / `session/load` advertise `models` (`SessionModelState`):
  available model profiles + the current model id.
- `set_session_model(model_id, session_id)` switches it.

The switch is **per-session**: it swaps `settings.model_profile` in-memory and
soft-restarts the agent (`SetModelProfile` → `on_set_model_profile`) — **no global
settings write**. Credentials come from the `ModelProfile` (read by `create_client`),
not `os.environ`, so two sessions in one process can run different providers
without colliding. `on_settings_reload` preserves the per-session override.
Persisting a *default* model for future sessions is a separate concern handled by
the config surface (`session/set_config_option`).

### Turn identity (`turnId`, `turnNumber`, `messageId`)

A **logical turn** is one user question and everything it runs, including the
passes a retry opens; its `turnId` is minted when the first pass starts and is
never reused. A **pass** is one execution of that turn. ACP exposes the identity
on four surfaces, and all four report the same string:

| Surface | Carries |
|---|---|
| `chrys/turn_started` notification | `turnId`, `turnNumber`, `isRetry`, `userMessageId`, `openingItemId` |
| `PromptResponse._meta.chrys` | `turnId`, `turnNumber`, `sessionUsage` |
| every `session/update` of the turn | `_meta.chrys.{turnId, turnNumber}` |
| `session/history` | `turns[]` and each labelled message in `messages[]` and `compressedBlocks[].messages` |

- `turnNumber` is display order only. Reusing a number is possible after a
  failed or cancelled turn (see *Rollback and turn identity*), so join on
  `turnId`; a `null` `turnId` on `PromptResponse`/error data means the backend
  never started a turn (the prompt was rejected before admission). Older
  iCode hosts can omit this field on pre-admission errors such as `working_dir_missing`.
  A missing field alone does not establish rejection. Keep the prompt if
  `chrys/turn_started` or streamed model output already confirmed execution.
- `messageId` on `session/prompt` is the client's own id for the user message.
  It must be a UUID (`invalid_params` otherwise); omitting it makes the backend
  mint one. It is echoed verbatim, including letter case, as `userMessageId`
  and as the opener's `messageId` in replay. Every agent message and thought
  also carries a `messageId` of its own: one per streamed segment (see
  *Streamed text*).
- `itemId` names one user message in history, the prompt or text sent inside
  the turn, and is never reused. `chrys/turn_started` carries the one its pass
  opened with as `openingItemId`: the prompt, or a retry's `text` (`null` for a
  retry without text). `chrys/user_inject_result` carries a consumed
  `session/inject` text's `itemId`, and replayed user text and images carry
  `_meta.chrys.itemId` (absent for a message saved without one).
- Usage: `usage` on `PromptResponse` (and in error data) is this turn's spend,
  `sessionUsage` under `_meta.chrys` is the session total. Both count only the
  interval this request was admitted in.
- A turn's retries are reported as `chrys/retry_attempt` (scoped
  `wire | run | compaction | connection`, with `attempt`, `maxAttempts`,
  `delaySeconds`, `message`, and `kind`, `statusCode`, `hint` as in
  *Failures*), only for the main turn.

### Streamed text

The main turn's model output streams as it is generated, in **segments**: a
segment is contiguous text of one channel inside one model response, and a
tool call, a change of channel or the next response starts a new one.

- Answer text arrives as `agent_message_chunk`; readable reasoning, full or
  summarized, as `agent_thought_chunk`. Opaque reasoning (encrypted or signed
  provider state) sends nothing.
- Every chunk of one segment shares a `messageId` (a UUID), and a new segment
  is a new message. `_meta.chrys.segmentId` names the segment and
  `_meta.chrys.channel` its channel: `answer`, `reasoning` or
  `reasoning_summary`.
- A chunk carries only new text: append it. Nothing is ever replaced: the end
  of the turn sends no full answer again, and its `PromptResponse` is the
  completion.
- A turn that fails or is cancelled keeps the answer text it streamed, and a
  model call that already streamed answer text is never retried
  automatically: the turn fails, and the client can `session/retry`. The
  retry drops the kept part first: with text, the model goes on from its last
  completed tool call with that text; without text, it asks for the answer
  again. When the backend drops that answer from history (after
  `chrys/turn_started` with `isRetry: true`, before the retry streams
  anything) it sends `chrys/messages_retracted` (`sessionId`, `turnId`,
  `messageIds`) with the `messageId`s that answer went out as, live or in the
  replay of `session/load` or `session/rollback`; the client drops those
  bubbles, wherever they sit. They are exactly the answer text history no
  longer holds, which can include text sent before a provider-hosted
  `tool_call` whose response never reached history; tool calls and the answer
  text history still holds stay. A retry refused or cancelled before the drop,
  or one with nothing to drop, sends no retraction. Nothing else already sent
  is withdrawn — thoughts never are, and neither is answer text saved by a
  version that did not record its segments. A call that streamed only
  reasoning may be retried: the retry's thoughts arrive as a new message.
- `session/load` and `session/rollback` replay persisted readable reasoning as
  `agent_thought_chunk` in its place among the answer text. Replayed answer
  text starts a new message after each reasoning run and wherever the live
  answer started one, when history recorded it.

### Rollback and turn identity

Rollback refuses an active or already reserved turn immediately with `invalid_params`.
A queued request revalidates the captured host, turn number, conversation revision,
workspace directory and build generation. Rollback and its client synchronization
hold `mutation_lock → prompt_lock` together, so a new prompt cannot interleave
with replay. Close, delete and retirement join one close task and wait for this
synchronization before shutting down the captured host.
An active session is physically deleted only after its host shuts down
successfully. Cancelling a delete RPC does not release the same-ID load/delete
barrier until the storage operation finishes, including deletion of an unloaded
archive. A failed shutdown is reported and leaves the archive undeleted.

Only a rollback that actually reached the target emits `chrys/rollback_result`.
Turn 0 clears answer message IDs and sends an empty plan without reading history.
Positive targets replay history, refresh runtime, replace answer message IDs and
refresh the plan. If file restoration as a batch or the final save then failed,
these updates still happen before the RPC returns an error: `data.details` says
`Rolled back to turn N, but …` and includes readable English per-file results.
Individual failed/no-op/excluded file results remain successful rollback results
with advisory details.
Clients should display `warnings` strings from `session/rollback` and
`chrys/rollback_result` to the user. When available prior content cannot be restored in place (due to a failed swap, a move of uncertain origin, later edits, or a redirected parent directory), `warnings` reports the folder path of any recovery copies left behind or any failure to create them. Even a successful restore may report the recovery-copy directory for replaced non-empty outputs via `warnings`.

Before rolling back files, `session/rollback` exports recorded non-empty shell outputs that may be overwritten or deleted. It skips any output with another available copy. In `index.json`, `shell_output` set to `true` marks the post-command version. If export fails, file rollback is blocked.

If client synchronization raises a non-disconnect error
after the rollback reached its target while the connection can still reply (for
example, history replay fails to read the checkpoint with `PermissionError`),
stale answer message IDs are cleared and the RPC returns `internal_error`
(`-32603`). Its `data.details` reports the target turn, any rollback error,
per-file outcomes, recovery warnings and the synchronization failure, even
when the client missed the notification. If no checkpoint is found or the
client disconnects (`ConnectionError`), stale answer message IDs are still
cleared without failing the RPC. A failed reset that recovered the original
conversation sends no rollback notification or replay and keeps the existing
answer IDs.

`session/rollback` (and `chrys/rollback_result`) carry `supersededTurnIds`: the
identities of the turns this rollback discarded, in the order they ran. The ids
are never reused, so a client that labelled its transcript by `turnId` can join
on them. A turn's own number can be reused after the rollback, which is why
identity is the id.

A prompt sent after a turn that failed or was cancelled drops what that turn
left unanswered. `chrys/user_messages_dropped` (`sessionId`, `itemIds`,
`retiredTurnId`) names it before the new turn's `chrys/turn_started`: drop the
user messages with those `itemId`s; an id the client never received matches
nothing. When the failed turn did some work, it stays and only the guidance it
never answered goes: the `session/inject` and `session/retry` text sent after
its last model output, and `retiredTurnId` is null. When it did no work, the
whole turn goes: `retiredTurnId` names it, so drop it as a rollback would; the
new turn reuses its `turnNumber` under a new `turnId`, and `session/turns` lists
it in `supersededTurns`, unless a fork inherited it (see `session/turns`) or the
session's log could not record the drop. `session/load` and `session/history`
no longer return the dropped messages.

## Extension RPCs (client → backend)

All routed through `ext_method`.

### Session control

| Method | Params | Effect |
|---|---|---|
| `session/delete` | `sessionId`, `cwd?` | Delete a saved session scoped to cwd. |
| `session/inject` | `sessionId`, `text` | Inject a prompt into the active turn. An empty response confirms handling only. It does not guarantee queuing or model consumption. Rejected when no turn is running (use `session/prompt` to start one). |
| `session/preview_rollback` | `sessionId`, `targetTurn` | Returns a single-use `previewId`, candidate `paths`, `recoveryOnly`, `exclusions`, warning codes and `blockedByMissingBackup`. The preview omits files already restored and ordinary file edits that canceled each other out, unless another restore depends on them. A new preview supersedes this session's previous one. |
| `session/commit_rollback` | `sessionId`, `previewId`, `targetTurn`, `revertChanges?`, `selectedPaths?` | Requires both preview and commit capabilities. For file restoration, omit the selection or use null to select the previewed set. An empty list selects no writes and can still export backups. Omit the selection for chat-only rollback. Retaining file changes can trigger a post-restore save to preserve a reminder for the next model request. Read `committed`, `reachedTarget`, `runtimeSessionId`, `saveSucceeded` (null if no post-restore save was attempted), `synchronized`, `errorCode` and the file `result` independently. Files omitted from the preview as already restored stay out of `untouchedPaths` if they still match at commit. Check `untouchedPaths`, `recoveryPath` and `swapRecoveryPath` before removing any backups. A failed replay can follow a committed change. Require a new preview after a conflict. Never automatically repeat an uncertain commit or substitute the legacy call. |
| `session/rollback` | `sessionId`, `targetTurn`, `revertChanges?`, `selectedPaths?` | Roll back; replays history + emits `chrys/rollback_result`. When `revertChanges` is `true`, omitting `selectedPaths` (or `null`) reverts all eligible files, `[]` reverts no files, and a non-empty list restricts reversion to those paths. Response/notification carry `rolledBackUserText` (first discarded user prompt, for restoring the composer), `exclusions` (`[{path, reason}]`, reason = `RollbackExclusionReason` value like `"unrestorable"` / `"move_poisoned"`) for files the plan dropped, and advisory `warnings` (strings). `unverified_content` leaves the current file untouched when rollback cannot verify the recorded shell output or the final state of a file edit inherited by a fork, and exports any available prior version for recovery. If the rollback window encounters `backup_removed` and the request asks to revert files, the RPC rejects with an error before changing files or session state. |
| `session/switch_agent` | `sessionId`, `agentProfile` | Switch active agent profile in-session. Unknown profile → immediate error; switching to the active profile is a no-op (no 60s wait) whose response still carries the live runtime (model/tools/skills), so it won't blank client state. |
| `session/set_workspace` | `sessionId`, `primaryCwd` | Change primary workspace cwd. `primaryCwd` is validated strictly (must exist + be a directory, resolved absolutely) like `new`/`load`. Soft-restarts the agent and pushes `chrys/runtime_update` (skills/MCP/memory/context may change). A session in a workspace skips the restart when the directory is physically the same. |
| `session/skip_sleep` | `sessionId`, `callId` | Finish an active `sleep` tool call early. |
| `session/retry` | `sessionId`, `text?` | Retry the session's last failed or interrupted turn. Resumes the **same** turn (the response `_meta.chrys.turnId` is the one the original prompt reported, and `chrys/turn_started` carries `isRetry: true`; `chrys/messages_retracted` then withdraws the cut-off answer the retry drops — see *Streamed text*), opens no new user message, so the response carries no `userMessageId`. `text` is optional guidance persisted as user input inside the resumed turn, not metadata: it goes through the same approval gate and `user_prompt_submit` hooks as a prompt and can be rejected. Refused with `invalid_params` when the session has no retryable turn, and when a turn is running — cancel it first (`session/cancel`), the retry is never queued behind a live turn. |
| `session/set_config_option` | `sessionId`, `key`, `value` | Persist a supported config key to the user settings document + awaited reload, then push `chrys/runtime_update` (global default; see below). `key` accepts the logical name or its legacy `CHRYS_*` spelling; the response carries all three names (`key` echoed, `envKey`, `settingKey`). The session must be active — it is validated *before* the document write, so an inactive or unknown session changes nothing. If the save is rejected, the error names the setting that prevented the write and no runtime update is sent. A reload that fails after the write leaves the new value in the document; `sessionValue` in `settings/options` is what the session uses. |

`session/set_config_option` accepts `key="approval_allow_git_writes"` (environment alias `CHRYS_APPROVAL_ALLOW_GIT_WRITES`), a boolean defaulting to `true`. Turning it off removes the Git file-write exemption; the current approval mode then applies. The session that set it reloads once its turn ends; other open sessions follow when they reload. The returned `value` is the one written, as text (`"1"` on, `"0"` off, `""` once removed). In `settings/options`, `value` is the text the settings file holds, which a hand edit can spell another way, and `sessionValue` is the one in effect (`"1"` or `"0"`), where the environment variable still wins.

`session/set_config_option` accepts `key="approval_auto_review"` with `value="direct"` or `value="formal"`. It writes the user setting `approval.auto_review` (environment alias `CHRYS_APPROVAL_AUTO_REVIEW`), reloads settings, and applies only when the session uses `auto`. The default is `direct`. This is a global setting. In-flight reviews keep the strategy selected when they started.

Formal evaluates individual risk checks using the configured approval model and the available runtime evidence. If evidence is insufficient, a rule requires confirmation, the model still returns an invalid response after format retries, or the review fails or times out, the ACP client asks the user to decide.

For external ACP agents used as subagents or workflow nodes, individual risk
checks append local audit entries to `acp_state.translated_updates`. Each entry
uses the internal marker `update.sessionUpdate="permission_review"`, with
`request_id` and `formal_judge` inside `update`. These entries are retained in a
bounded audit ring and persisted in local subagent or workflow-node records.
A subagent Retry that withdraws the answer its failed attempt showed after its
last tool card appends `update.sessionUpdate="answer_withdrawn"`, and a reopened
subagent transcript drops that answer too.
They are not sent as ACP `session/update` notifications; frontend clients do not
need to handle `permission_review` or `answer_withdrawn` as protocol events.

Approval mode and model switching are **not** here — they use standard ACP
`set_session_mode` / `set_session_model` (see *Standard ACP*).

### Using extensions from a Python frontend

Bind `chrys.app.acp.client.SessionExtensions(agent, hello, session_id)` with the agent connection,
its initialize response and the full id returned by new or load. Keep using the standard
ACP library for prompt, cancel, approval mode and model selection. Check `can_rollback`
before offering the rollback picker. Both operations must be advertised by that connection.
Pass the returned preview to `commit_rollback` once, then inspect its receipt before refreshing
the view. On disconnect, discard the binding and any outstanding previews.

For file recovery, `session/diff` shows the recorded edits. Files may have changed since
then. Restoring a selected path can overwrite edits saved **before** the preview without
keeping a copy of those edits. Show the current file alongside the proposed restore
before confirming. If the client cannot check the live file, offer chat-only rollback.
Changes detected after preview invalidate the selection or leave the affected file untouched.

### Read-only queries

When `agentCapabilities._meta.chrys.diffMetadata` is true, call `session/diff` with
`includeContent: false` to list changes without reading snapshots. Each row includes
`relPath` and omits text, encoding and binary detection. Fetch the selected file by its
recorded `path`. If it disappears or its operation or either hash changes, refresh the list.

| Method | Params | Returns |
|---|---|---|
| `chrys/session_runtime` | `sessionId` | Runtime snapshot: profile, model, tokens/usage, tools, MCP/skills details. |
| `session/mutations` | `sessionId` | Per-turn mutation summary + rollback turns + file summary. Turns are `{turnNumber, turnId, mutationCount, mutations}`: `turnId` is the string turn identity when exactly one registered turn carries that ordinal, and `null` when several do (a failed or cancelled turn lets the running ordinal and the saved one drift apart) or none does — `turnNumber`, `mutationCount` and the mutations are returned either way, and the mutations are never attributed to the last same-numbered turn. Mutations carry `beforeSkip`/`afterSkip` (`"too_large"` / `"binary"` / `null`) when a side's content backup was withheld by snapshot policy; such files are excluded from the `files` summary. Each mutation also carries `provenance` (`"proven"` / `"assumed"` / `"foreign"`) + `contested` (bool); `turns[].mutations` and `mutationCount` are the **raw event log** (foreign rows included — clients filter/badge themselves), while the net-level `files` list excludes foreign changes and carries folded `contested`/`inferred` badges. |
| `session/diff` | `sessionId`, `path?`, `turn?`, `includeContent?` | Before/after text diff entries (binary-aware). With `path`, the host matches the recorded path first, then resolves a relative name against the primary workspace folder. Only recorded snapshots are read. Filtered entries can include `relPath` for display and `encoding`. For older hosts use the recorded absolute path. Entries whose content backup was withheld by snapshot policy (oversized/binary files) are omitted; entries whose backup blob is missing or unreadable on disk (for example after idle cleanup) are retained with empty `beforeText`/`afterText` and `contentUnavailable: true`. Each entry carries the same folded `contested`/`inferred` badges as the `session/mutations` `files` list, so clients can badge diffs without joining the two endpoints. |
| `session/history` | `sessionId`, `cwd?` | Persisted history scoped to the requesting workspace cwd, like `load` and `delete`. Returns `{sessionId, turns, messages, compressedBlocks}`. See **Rendering persisted history** below. |
| `workflows/list` | `sessionId` | Active `workflows` with the same id, source kind, layout, title and path as CLI JSON, plus `skipped` diagnostics. Uses the active workspace. No workflow code runs and no trust is granted. |
| `session/turns` | `sessionId`, `cwd?`, `turnId?` | Per-turn model-request data read from the session's trajectory log: `{sessionId, coverage, gapCount, turns, supersededTurns, unassignedPasses, sessionLevel}`. `turns` preserves log start order even when an older registry overwrote a same-numbered turn; each turn is `{turnId, turnNumber, userMessageId, inheritedFrom, traceAvailable, coverage, status, startedAt, endedAt, usage, usageUnreportedCalls, modelCallCount, failedModelCallCount, requestAttemptCount, retryCount, passes, modelCalls, retries}`. A turn holds one entry per **pass** (a retry adds a pass to the same `turnId`). Its `endedAt` is the latest pass’s end time, or `null` while that pass is unfinished. `turnNumber` comes from the registry when available, otherwise from the first logged pass that supplies it, including for superseded turns. `modelCalls[].attempts[]` are HTTP attempts of one call; `requestAttemptId` is the model request's id and has nothing to do with JSON-RPC `id`. A `modelCall` whose `model.exchange.started` the log lost is reported with `startedAt: null`; readable request attempts survive even when both exchange markers are missing. A readable terminal recovers missing `agentProfile`, `provider` and `requestModel` without replacing facts from a readable start. A call with no terminal has `endedAt: null` and `outcome: null`. Either missing boundary makes its turn and session `partial`. The request retains its envelope pass id: an unplaceable pass belongs in `unassignedPasses`, and a request outside every pass belongs in `sessionLevel`. Each `retries[]` entry is `{retryId, passId, reasonCode, delayMs, retryMode, started}` (no timestamp — the trajectory records none for a retry) and is counted in `retryCount` only when `started` is `true`: a `retry.scheduled` whose `retry.started` never arrived is a backoff an interrupt cancelled mid-sleep, so it is reported with `started: false` and the session is `partial` while it is open. For a retry without `passId`, the branch turn observed at `retry.scheduled` fixes its ownership: later turns and rollbacks cannot move or drop an assigned retry. If the schedule is missing, the branch at `retry.started` is used. `sessionLevel` holds calls outside every turn (a title generated afterwards). Coverage: `exact` only when the scan found no corruption, no unaccounted gap, no unsupported record, no torn tail and nothing unplaceable, and nothing is left outstanding; otherwise `partial`. `gapCount` counts explicit gaps only, so `gapCount == 0` does not mean `exact`. A turn is `partial` when damage overlaps any of its passes or it holds a call with a missing boundary or an unfinished backoff. Each pass ends at its finish record; an unfinished pass extends to the next pass start or the scan tail. An unfinished retry is checked independently of earlier finished passes, and a gap between finished passes and their retries touches neither pass. `coverage`, `usage` and every count cover **this** session's log only — a fork-inherited turn (`inheritedFrom` set, `traceAvailable: false`) brings no source-session numbers or calls, and its `coverage` describes the absence of a local record, not damage to one; read `traceAvailable` first. `supersededTurns` are the turns a rollback discarded, plus a failed or cancelled turn that left nothing and was dropped when the next prompt started (that prompt reuses its `turnNumber`); a turn a fork inherited and then removed either way has no local record of either, so it appears in neither list. Rollback records written before this upgrade used the ordinals of their day, so their superseded set can be off by one turn. Model calls made inside an external ACP subagent are invisible here — only the invocation granularity is recorded. `turnId` returns just that turn (`invalid_params` when no turn matches) and keeps it in the list it belongs to — a superseded turn appears in `supersededTurns` with `turns` empty, while a fork-inherited turn appears in `turns`. Filtered responses have empty `unassignedPasses`, and the session-level `coverage` still describes the whole scan. Replayed history carries the same ids: `session/load` and `session/rollback` stamp `_meta.chrys.turnId`/`turnNumber` on replayed user text and images, answers, tool cards and the synthesized terminal update of a call whose result was never persisted. Scoped to the requesting workspace cwd, like `session/history`. |
| `settings/options` | `sessionId?` | Supported config keys under all three names (`key`, `envKey`, `settingKey`). Each entry carries the durable document `value` plus `baseValue`/`baseSource` — the manager's base settings, deliberately not called any session's view. With `sessionId`, entries add `sessionValue`/`sessionSource` read from that session's own loaded settings. |
| `mcp/list` | `sessionId` | MCP tools + failures from runtime details. |
| `skills/list` | `sessionId` | Skill sources + details from runtime details. |

**Rendering persisted history**

When the last saved turn can be identified, `session/load` returns
`_meta.chrys.lastTurn` with `sessionId`, `turnId` and `status`. The status is
`interrupted` or `failed` for a trailing interruption marker, with its
`source` and a bounded `reason`. The value `unmarked` means there was no
such marker. After applying the replay updates, display the status only
for the matching session and turn, and discard it if a live pass has
started. Missing metadata leaves the outcome unknown. The status never
appears as an assistant message in the replay.

`session/history` omits auto-loaded memory entries from message metadata in both top-level messages and compacted chunks. Original records stay in the local session file. Message bodies are not redacted.

- `turns[]` lists all registered turns in start order as `{turnId, turnNumber, userMessageId, inheritedFrom?}`. The opening user message alone takes that turn's `userMessageId`, which may be `null`. `inheritedFrom` names the source session for a fork-inherited turn. Use `session/turns` for per-request timings and usage.
- `compressedBlocks[]` is in replay order. Each entry has `{compressedContextId, summary, turnRange, freedMessages, markerId, createdAt, source, messages}`. For a stored block, `markerId` identifies its ending turn marker and `createdAt` is its compaction timestamp. A summary whose block is missing has `messages: []`, `freedMessages: 0`, `turnRange: [0, 0]`, and null `markerId` and `createdAt`; `session/history` also reports an unreadable block that way. `source` is null in persisted history.
- The top-level `messages` list and each block's `messages` list contain entries of the form `{turnId, turnNumber, message}`, with null turn labels for unclaimed messages. All contain persisted message contents, with legacy plain-string contents converted to text blocks (or `{type: "legacy", raw}` for an old `Content(type=…)` repr). The top-level list omits messages flagged `_excluded`. Folded segments include their original `_excluded` messages and display them on replay.
- In both lists, skip marker messages (fold summaries, the archive index, turn and status markers), assistant tool summaries whose `additional_properties._group` has `_summary_of_group_ids`, and synthetic user continuation prompts flagged `_continuation`. Pair tool calls and results within each segment. Render each folded segment followed by its summary, then render the top-level messages.
- The history response includes full folded messages in one JSON-RPC response. Its size grows with the saved conversation. Configure the client to accept lines large enough for that response.

The CLI command `icode trajectory export --session <id> --format turns --out turns.json` uses the same turn-trace projection as `session/turns`. Its `sessionId` is the short form stored in the session folder name; ACP returns the full session ID, so these fields may differ in length for the same session.

A provider client's automatic resend within a model call adds an entry to `modelCalls[].attempts[]` and increases `requestAttemptCount`. It does not add a `retries[]` entry or increase `retryCount`. The attempt's `requestAttemptId` identifies one model HTTP request; it is distinct from a JSON-RPC `id`, a tool call ID, `tool_operation_id`, or `_chrys_operation_id`.

### Running workflows

Use `workflows/list` to pick a definition in the active workspace. The server
runs built-ins and previously confirmed definitions only. Confirm changes to
source and plugin bindings on the host. A remote request cannot grant trust.

- `workflows/run` takes the chat `sessionId`, `workflowId`, optional text `input`
  and optional `timeout` in seconds (zero means no run deadline). It reserves
  the chat session like a prompt. A competing prompt or run is refused.
  The run uses the session workspace and approval policy. Chat-only model
  overrides do not apply to workflows.
- `chrys/workflow_event` carries `sessionId`, `workflowSessionId` and `runId`.
  The first event has `kind: "accepted"`. Progress events (`node`, `loop` and
  `notice`) have `seq`, `activationId` and `attempt`. Sequence numbers can have
  gaps because the server sends only selected events. Match an agent node's
  `invocationId`, when present, to the permission card, even for parallel runs
  of the same agent.
- `workflows/cancel` takes the **chat** `sessionId` and the accepted `runId`.
  It returns `{cancelled}`. A stale ID cannot stop a later run. To stop before
  acceptance, use standard `session/cancel`.
- Use `chrys/request_input` for node questions. Dismissing a pending Python
  node question cancels that run. If a question from any node expires or the run
  stops, a workflow event with `kind: "input_withdrawn"` identifies its
  `requestId`. Close only that pending question and return `{"cancelled": true}`
  to its callback. A retry has a new request ID. Agent node approvals use independent
  permission cards with `workflowSessionId` and `invocationId` in `_meta.chrys`.
  For delegated tools and hook confirmations, these fields identify the parent
  node while `runId` and `profile` identify the subagent.
  A card settles when the decision is made, independently of tool execution.

Admission failures are RPC errors. After acceptance, the terminal response
uses the CLI JSON fields `session_id` (workflow history), `run_id`, `outcome`,
`reason`, `node_id`, `error`, `duration`, `diagnostics` and `outputs` in declaration
order. Automatic retries still apply. There is no manual retry wait. Each run
ends its own workflow session while the chat remains available. For large
outputs, set the Python SDK's subprocess reader limit as described below for
model catalogs.

### Subagent control

| Method | Params | Effect |
|---|---|---|
| `sub_agent/retry` | `sessionId`, `invocationId`, optional `pauseEventId` | Retry a paused invocation. |
| `sub_agent/abort` | `sessionId`, `invocationId`, optional `pauseEventId` | Stop one running or paused invocation. |

Clients declaring `subAgentPause` should echo the `pauseEventId` from
`chrys/sub_agent_paused` when answering a pause. The server ignores decisions
for an earlier pause. For a stop issued while running, send only the session
and invocation IDs. Older clients can still address the current pause by
invocation ID. A successful RPC acknowledges the request. Keep the card open
until the invocation settles.

### Profiles / config / MCP

| Method | Params | Notes |
|---|---|---|
| `profiles/agents/list` | — | Agent profile summaries, including a `builtin` flag. |
| `profiles/agents/read` | `name` | Full agent profile. **MCP `headers`/`env` values masked as `"***"`.** |
| `profiles/agents/write` | `profile` | Persist user settings. Built-in system and compaction prompts remain package-owned; create a custom agent with a new name and ID to change them. If explicitly submitted prompts differ from the built-in values, the response includes `ignored_fields` (using `instructions` and/or `compaction.last_words_template`); other settings are still saved. Unchanged or omitted prompt fields produce no warning. Masked `"***"` MCP secrets are restored from the stored profile. |
| `profiles/agents/delete` | `name` | Delete a user agent profile. Built-in profiles are rejected; clients should migrate the previous "delete shadow to restore built-in" behavior to `profiles/agents/reset`. |
| `profiles/agents/reset` | `name` | Reset a built-in profile while retaining Skills, MCP, Memory, and Extensions settings. System and compaction prompts remain package-owned and are excluded from reset comparisons. Returns `changed: false` when no shadow or resettable changes exist. |
| `profiles/models/list` | — | Summaries of locally saved model profiles, with secrets omitted. Includes incomplete profiles for editing. Use `availableModels` for session selection. |
| `profiles/models/read` | `id` | Full model profile. **`api_key` masked as `"***"`.** |
| `profiles/models/write` | `profile` | A rename preserves changes to other fields on disk. If the profile was removed or another edit conflicts, read it again with `profiles/models/read` before retrying. A connection can rename a profile directly from its first listing. Only a successful profile read or write updates that editing snapshot. Listing again or reloading settings preserves open edits. `api_key` of `""`/`"***"` preserves the stored key. Omitting `stream` or sending `null` streams for a new profile and keeps the stored value on an update; `false` (or another false spelling such as `0` or `""`) turns streaming off. |
| `profiles/models/delete` | `id` | Delete a model profile. Deletion checks the open editing snapshot, or the loaded model list if no edit is open. On a conflict, use `profiles/models/read` and confirm the latest version before retrying the deletion. |
| `providers/models/list` | `connection`, optional `profileId` | Fetch model IDs from an unsaved provider connection. See [Model discovery](#model-discovery). |
| `settings/reload` | `sessionId`, optional `scope` | Reload registries + soft-restart. Awaits the rebuild: a failed reload returns an error, success pushes `chrys/runtime_update`. Without `scope` (also what `session/set_config_option` runs) it returns `{}`, and an MCP server whose configuration is unchanged keeps its connection. `scope: "full"` is described below; any other `scope` is an invalid-params error. |
| `mcp/test` | `server` | One-shot HTTP MCP connection test. Client-supplied stdio is rejected. |

### Plugin management

Check `agentCapabilities._meta.chrys.plugins` for `{"version": 1, "method": "chrys/plugins", "test": true}`.
All requests to `chrys/plugins` require an active `sessionId`. The session supplies
the primary directory for local sources and execution.

1. Send `{"sessionId":"…","action":"preview","argv":["install","./kit","--scope","workdir"]}`.
   Pass each CLI argument separately, omitting the command prefix. Reads
   (`list`, `show`, `inspect`, `plan`) return `{result}`. A `plan` previews
   installation without issuing a confirmation handle. For changes (`install`,
   `enable`, `disable`, `configure`, `update`, `rollback` or `uninstall`)
   specify `--scope workdir` or `--scope user`. Leave out directory selectors,
   `--out` and `--confirm`.
2. Changes and tests return `{handle, purpose, digest, preview}`. Display the
   preview, including the target, grants and diagnostics. After user confirmation
   send `{sessionId, action: purpose, handle, digest}`. The `apply` response
   contains `receipt`. Use `["show","--receipt","<digest>"]` to recover a receipt.
   To discard a preview send `{sessionId, action: "cancel", handle}`.
3. For a separate dynamic test preview `["test","acme/kit","mcp/git"]` or
   `["test","acme/kit","workflow/review"]`. Confirming with action `test`
   returns the probe result. It can connect to MCP and list tools or load
   a workflow graph without running nodes.

A handle is valid for five minutes on the same connection, session and directory.
Confirmation consumes it once. A later change or test preview replaces it.
Session cancellation and closure also invalidate it. Plugin errors include a
machine-readable code and diagnostics in the JSON-RPC error data.

### Model discovery

Call `_providers/models/list` on the wire when `initialize` advertises
`providers/models/list`. A client can query a local service with this request.

```json
{"connection":{"provider":"openai","baseUrl":"http://localhost:11434/v1"}}
```

The request works before creating a session or saving a profile. The required
`provider` is one of `openai`, `anthropic`, `deepseek-openai`, or `glm-openai`.
A blank or omitted `baseUrl` uses the provider's configured address. A configured
address containing only whitespace is invalid.
Optional fields inside `connection` are `apiKey` (default empty),
`httpHeaders` and `extraHeaders` (string-to-string objects, the latter overrides
the former), `verifySsl` (true), `bypassProxy` (false), and `connectTimeout`
(positive seconds, default 10). Use the current form values for all fields.

Draft keys and headers are literal. A blank key sends no implicit provider key.
A client editing a saved profile may send `apiKey: "***"` and its top-level
`profileId` to use the stored key at the same provider and base URL.
Preserve TLS verification and proxy bypass if enabled in the saved profile, and
omit custom Host headers to reuse the key. Only the saved key can resolve environment templates. Credential commands
and invalid connection parameters return JSON-RPC `-32602`.
Requests carrying credentials or headers probe only the requested origin. Include
`http://` for a local plain HTTP service when sending a key or custom headers.
Clients editing a profile convert its JSON-encoded `http_headers` and
`chat_options.extra_headers` to the two header objects in the draft.

```json
{"models":[{"id":"example-model"}],"authRejected":false,"unreachable":false,"correctedBaseUrl":null,"urlCorrections":[]}
```

An empty list can carry `authRejected` or `unreachable` when the provider
rejects credentials or an address could not be checked. On success, a suggested
`correctedBaseUrl` and its `urlCorrections` can be shown in the draft. Only an
explicit profile write saves the user's selection.

A single JSON-RPC response can contain up to 5,000 model IDs. When starting
iCode with the Python ACP SDK's `spawn_agent_process`, pass
`transport_kwargs={"limit": DEFAULT_STDIO_BUFFER_LIMIT_BYTES}` (import the
constant from `acp.core`). Its default 64 KiB subprocess reader can be too
small for the complete catalog.

### Full reload

A regular reload fails if the session's pinned model ID has disappeared.
If the bound profiles no longer include that pin, `session/set_config_option` rejects the
change before writing global settings. Select another session model or run a
full reload with a valid default before retrying. A full reload can fall back
to the default and reports `controls.reload_session_model_removed`.
If the process model selection changes during a full reload, retry the reload
after the selection has settled.

`settings/reload` with `{"sessionId": "…", "scope": "full"}` rereads what the TUI's
`/reload` rereads for that one session: settings files (strictly, so an unreadable
file fails the request), agent and model profiles, memory, skills, hooks, and a new
handshake with each MCP server of the session. Themes and prompt shortcuts belong to
the TUI and are not part of it.

```json
{
  "scope": "full",
  "installed": true,
  "complete": true,
  "report": [{"key": "controls.reload_done", "message": "Reloaded settings, profiles, memory, skills, hooks and MCP servers."}]
}
```

- `report` lists what happened, in English. `key` identifies the kind of line. It does
  not list which settings changed; `controls.settings_restart_required` lists the
  changed settings this reload did not apply, some of which only the TUI reads.
- The whole request has 300 seconds, counted from before it waits for the session's
  other runtime changes, and covers finishing a turn that is ending, the reload
  itself and its completion. Each MCP server gets its usual connection timeout
  (30 seconds by default) inside that. A request made while a turn is running is
  refused with an error.
- When the time runs out or the reload fails before the new runtime is installed,
  the request returns an error and the session keeps what it was running. The turn
  being finished is not cancelled.
- After the new runtime is installed the request succeeds, whatever happens to the
  remaining steps. `complete: false` says they did not finish, `detail` says why,
  and `report` may be empty.

**The model selection belongs to the session.** A full reload decides the session's
default model from the launch and the settings file as they are now, and keeps that
decision on the session: it never changes the model of another session or the
process-wide selection. Later plain reloads, `session/set_config_option` for other
keys and `session/set_workspace` keep it, and the next full reload decides again. If
the key was removed, the session has no default until the file names one. A model
chosen with `set_session_model` is the session's own and is kept while its profile
file exists; once the file is gone, a full reload drops the choice, uses the session's
default and reports `controls.reload_session_model_removed`. Setting
`model.profile.active` through `session/set_config_option` is a process-wide choice:
the target session follows it at once, other sessions without a model of their own
at their next reload, and new sessions start with it. Without such a choice, a new
session starts from the settings file as it is at that moment.

When a client explicitly sets `model_profile` by display name through
`session/set_config_option`, iCode checks the latest saved profiles. If the name
identifies a single selectable local model, iCode saves and returns its ID.
Workspace-specific plugin routes keep their original spelling.

If the saved default names a model by display name, the session keeps its resolved ID from startup through settings reloads and workspace changes while the same selection and profile remain available. Reusing that name for another model does not switch the session.

Definitions in profile files are shared across sessions: a full reload updates them
for every session's next use without rebuilding or reconnecting any other session.
A session already using a deleted profile keeps its running client. If only its agent
named the removed profile, a rebuild can use the session default. If the session
pinned the removed ID, a regular reload rejects the change and keeps the current
runtime. Select another model or use a full reload with a selectable default.
A full reload never uses a display name to recover a missing pinned ID.
If the default is also unavailable, a name matching the removed pin or the
default ID previously used by this session cannot take over. The reload
fails and keeps the current runtime. Choose a new default or explicitly
select the replacement by ID before retrying.
Two sessions doing this at once can make one of them fail with a request to try again.
New sessions start with the `--agent` and `--approval` the server was launched with,
not `agent.default_profile` or `approval.default_mode`; the report says so when they
change. When a session's agent file is gone, a full reload falls back to
`agent.default_profile` (or `Code`) and reports it.

### Backend → client callback

`chrys/request_input` carries the whole `ask_user` batch in one request:
`sessionId`, `requestId`, `callerName`, and `questions`:

```json
{
  "sessionId": "…",
  "requestId": "…",
  "callerName": "Code",
  "questions": [
    {
      "question": "Which library?",
      "header": "Library",
      "multiSelect": false,
      "options": [{"label": "tenacity", "description": "Use the existing dependency."}]
    },
    {
      "question": "Anything else the retry layer must respect?",
      "header": "Constraints",
      "multiSelect": false,
      "options": []
    }
  ]
}
```

A receiver rejects unknown fields, wrong nested types, over-cap payloads, and
malformed metadata. There is no capability negotiation and no single-question
projection: every peer speaks this shape. If a client returns JSON-RPC
`-32601` for this callback, the server treats the question as unanswered and
skips further input requests on this connection. Cancellation and transient
failures do not disable later questions.

The client returns a fixed-length positional `answers` array:

```json
{
  "answers": [
    {"values": ["tenacity"], "note": "only for the retry layer"},
    {"values": ["Keep the retry layer transport-agnostic."], "note": ""}
  ],
  "cancelled": false
}
```

Free text is a value, not a note: a question without options (or one the user
answered by typing instead of choosing) carries the typed text as the single
entry of `values`. `note` is only accepted alongside selected option labels, so
a note-only answer invalidates the whole response. An empty `values` means the
question was left unanswered; the model sees it as `unanswered: true`.

Structured responses are accepted atomically. The answer count must match the
question count; values must be distinct and non-blank; a non-multi-select
question accepts at most one value; multiple values must all be offered option
labels; and a note is valid only with canonical selected options. Every string
in the request and the response must be valid Unicode (no unpaired surrogate
escapes), matching what the JSON transport accepts. A malformed `answers`
array, `cancelled: true`, a response without `answers`, or a failed callback
all mean no response; the model receives the retryable `ask_user_no_response`
tool error. There is no fabricated answer-text sentinel.

When a live chat or subagent question expires, `chrys/input_withdrawn`
identifies its `sessionId` and `requestId`. Dismiss only that question, even
if queued, and reply with `{"cancelled": true}`. Workflows use the existing
`chrys/workflow_event` with kind `input_withdrawn`.

`ask_user` waits for the client reply with **no backend timeout** by default under
ACP (`chrys acp` sets `ask_user_timeout_seconds=None`), so the client owns the
interaction lifetime — keep the prompt open until the user answers, or send
`session/cancel` to abandon the turn. Pass `chrys acp --ask-user-timeout SECONDS`
to opt into a backend bound instead; on expiry the model receives a "user did not
respond" result and the question is considered closed. The timeout is a
per-session `Settings.ask_user_timeout_seconds` value (TUI/CLI default to a bounded
15 minutes via `CHRYS_ASK_USER_TIMEOUT_SECONDS`). Under ACP this value is *pinned*:
`settings/reload` keeps the client-owned timeout rather than reverting to the env
default (TUI/CLI sessions are unpinned, so they pick up an edited
`CHRYS_ASK_USER_TIMEOUT_SECONDS` on reload).

In standard `session/request_permission`, `toolCall` is a `ToolCallUpdate` for
the call that needs approval. For a main-agent tool call its `toolCallId` is the
id of that call's `tool_call` and `tool_call_update` notifications, so the
request applies to the card the client already shows (with status `pending`);
once the user allows the request, the server emits a `tool_call_update` with
status `in_progress` (carrying the active turn metadata) before resuming the
tool. `toolCall._meta.chrys.approvalRequestId` carries the approval `requestId`
so clients can pair a flagged `chrys/approval_reviewed` verdict with the
permission dialog that follows.

Subagent permissions use separate cards keyed by
`subagent-permission-<requestId>`, even if a local tool call has the same ID
as a parent call or a remote agent supplies no call ID. The permission's
`toolCall._meta.chrys` identifies the owner with `runId` and `profile`, and
includes `originalCallId` when available. Child hook confirmations use their
own request IDs and include the same owner information. Answer each request
by its JSON-RPC `id`. Other children can continue and request permissions
concurrently. Discard outstanding dialogs when their requests end.

A request may carry `toolCall._meta.chrys.humanOnly: true`. An approval host
must preserve this requirement when forwarding the request and may only select
`allow_once` after a person confirms it. If no person can answer, decline the
request. Chrys approval hosts advertise support with
`clientCapabilities._meta.chrys.humanOnlyPermission: true` at initialization.
The server declines these requests when it recognizes an older Chrys client
without this capability. Third-party clients still receive the standard
permission request and are responsible for obtaining the person's decision.

A hook's `action: ask` (a blocking `before_tool_call` or `user_prompt_submit`
hook leaving the decision to the user) is also a standard
`session/request_permission`, with its own `toolCallId`
(`hook-confirm-<request id>`), never a tool card's, and the options
`allow_once` / `reject_once`. `kind` is the tool's presentation kind for a tool
call and `other` for the user's input. Clients differ in which part they show
(PyCharm shows only the content for `edit`, only the title for `other`), so the
title and the content each name the hook, its reason and the subject (the tool
and its arguments, or the message). The title is one line, its subject cut to
120 characters; in the content every argument shows by name with its value cut
to 200 characters (past 10 arguments the rest are counted) and a
message shows its first 10 lines, up to 500 characters; a shortened tool call
says that its whole arguments are in `rawInput`. A tool call asked about again, after its arguments changed
following an `allow_once` (by a hook or the user's own edit), starts its title with `Asked again:` and names the
changed arguments and the first one's new value, and its content with `Asked again: …` and one
`name: old → new` line per changed argument; a long value shows only the part
that changed, with a little text around it. The request is sent out of band: it can
arrive while a `session/prompt` is still being admitted (the input's own
check), and the session's other updates keep streaming while it is open.
Choosing `allow_once` lets the operation go on (a tool call may still need its
own permission request); `reject_once` or a cancelled request refuses it. The
answer counts as soon as the client returns it; after that the server settles
the question's `toolCallId` with a `tool_call_update` (`completed` after
`allow_once`, `failed` otherwise), and a slow update never makes an answer
given in time late. When
the backend stops waiting first (the operation ended, or the session's
approval timeout passed), the server sends a `tool_call_update` with status
`failed` for that `toolCallId`, so the client can close the dialog; a reply
that arrives after that is ignored. If the request fails, the operation is
refused as "no one could be asked", never as the user's refusal. Each card gets
one terminal update, sent with a 5-second bound: closing a session waits for
those still being sent, up to that bound, and a client that is gone may never
receive them.

Carrying these questions on `session/request_permission` is a deliberate
compatibility choice: clients show it without supporting an extension. Its cost
is that the client draws a tool card no tool call ever announced, which the
terminal `tool_call_update` above exists to end (PyCharm accepts it; other
clients are untested), and `failed` there means only "not allowed", not that a
tool failed. Revisit it if another client shows these cards wrongly or users
read `failed` as a tool failure: only the input questions' transport would
change, to an extension request like `chrys/request_input`, keeping the id,
`kind: other`, title and content as they are.

Questions reach only the client serving the session. During a workflow, the
initiating ACP session also handles hook questions from its active workflow
session. The server routes answers back to the original workflow session.

When a `user_prompt_submit` hook refuses the input a request brings (it blocks
it, the user rejects its question, the question times out, or no one can be
asked), the request ends normally, not with a JSON-RPC error: `session/prompt`
answers `stopReason: "refusal"` with its `userMessageId`, and `session/retry`
with a `text` note answers `{"stopReason": "refusal", …}` with no
`userMessageId`. Both put `code` (`hook_blocked`) and `message` (the reason) in
`_meta.chrys` next to the usual turn metadata; a refused prompt opened no turn,
so it carries no `turnId`. Before the response, the server sends one
`agent_message_chunk` of its own, `Input rejected: <reason>`, with a fresh
`messageId` and `_meta.chrys` `{code, refusedInput}` (`prompt` or
`retry_note`), so a client that shows only standard updates still says why. It
is the server's notice, not model output: the session's history never holds
it, so `session/load` and `session/history` never return it, and no
`chrys/messages_retracted` withdraws it; a client may keep it in its own
transcript. The same refusal is also reported as `chrys/error` (`code:
hook_blocked`), so a client that shows both sees one refusal twice. The
session goes on: the next `session/prompt` runs as usual. A message sent into a
running turn (`session/inject`) that its hooks refuse is refused alone: the
turn it was sent into ends as it would have, and the request that started that
turn answers with that turn's own outcome. Any other failed turn is still a
JSON-RPC error.

A text prompt that references an image on the host can be refused before
execution with `vision_unsupported` or `image_attachment_error`. The refusal
belongs to the new prompt. Errors validating ACP content blocks or loading
images from prior turns keep their existing error handling.

A retry note that references an image is refused before execution. Its
`refusal` response carries the attachment diagnostic in `_meta.chrys`.
A client rendering both `chrys/warning` and the standard refusal notice
should show the matching diagnostic only once for this request.

An unavailable qualified plugin route (such as `/acme/review:skill/check`)
uses the same refusal flow with code `plugin_route_unavailable`. A rejected
`session/inject` leaves the active turn running.

A sandbox grant request (`toolCall._meta.chrys.toolKind` is `sandbox.read` or
`sandbox.write`: reading or changing a path outside the workspace) offers a third
option, `allow_session`, of kind `allow_always`: ACP has no session-scoped kind,
and the grant lasts only for that session. The option label and
`rawInput.grant_folder` identify the folder covered by this choice. For a file
inside a directory that has yet to be created, this is the nearest existing
parent directory.

Standard `session/request_permission` callbacks use `approval.timeout_seconds`
(`CHRYS_APPROVAL_TIMEOUT_SECONDS`), shared with TUI human approvals. The default
`0` means no timeout; positive values set a deadline in seconds, after which the
server rejects the tool call. Restart the server after changing this setting.
Transport shutdown cancels and drains outstanding SDK requests before closing
sessions, so unanswered callbacks do not block exit. Unsent output is discarded
on shutdown; cleanup does not wait for the client to read stdout and continues
after a broken pipe. On Windows the pinned SDK writes stdout synchronously, so a
client that keeps stdout open without reading it can still block the server.
`session/cancel`, `session/close`, and
`session/delete` interrupt the engine first and then release pending input and
permission callbacks; close and delete additionally stop prompt admission
before releasing waits, so a prompt that arrives once admission has stopped is
refused rather than started as a fresh turn the teardown would wait behind.
Admission is per session and explicit: a second `session/prompt` or a
`session/retry` arriving while a turn is admitted is refused with
`invalid_params` instead of queueing behind the live turn — cancel it first.
Late permission replies are ignored, and unrelated sessions remain
independently promptable while one client callback is pending.

## Failures

A cold `session/load` that cannot read or build the requested session returns
`-32602` (`invalid_params`), with English diagnostic text in `data.details`.
Session transitions return their terminal failures to their own RPC; they do not
broadcast terminal `chrys/error` or `chrys/warning` into another active prompt.
Turn failures and nonterminal workspace/configuration notices retain their usual
notifications. `session/set_workspace` also returns its own result for Unspecified
directory changes, without a separate timeout waiting for a workspace event.

Close, delete and runtime-loss retirement share one close task per host. It stops
admission, releases client input/permission/hook waits, takes the mutation lock
then the prompt lock, shuts down once and finishes storage deletion and cancellation
cleanup independently of cancellation of an RPC waiter. Deletion failures are
reported to the delete RPC; closing the same host does not repeat deletion.

Every JSON-RPC error's `message` is the cause, one line of at most 500
characters (the first line of the text, cut with `…`), so a client that shows
only `message` still says what went wrong; `data` keeps the whole text in
`details` or `message`. The codes are unchanged: `-32602` for what iCode
refuses about the request or the session's state (a missing or mistyped
parameter, an unknown session, a turn already running, a rejected setting
value, a session operation that was refused, failed or timed out), `-32603` for
everything else (a failed turn, an agent or model profile that fails
validation). The code says little; read `message` for the cause. Text in
`message` and `data` is always valid JSON: an undecodable byte in a path reads
as its `\udcXX` escape. The SDK's generic texts remain only where the SDK answers by
itself: params that don't fit the ACP schema (`Invalid params`, the problems
in `data.errors`) and an unknown method (`Method not found`).

A `session/prompt` or `session/retry` whose turn failed answers `-32603` with
`message` = the failure's own text (e.g. `Error code: 402 - Insufficient
Balance`) and `data`:

| Field | Meaning |
|---|---|
| `code` | iCode's failure code: `executor_error` for a failed model or tool run |
| `message` | The whole failure text |
| `kind` | What failed, from iCode's error classifier (below) |
| `retryable` | `true` when trying again later may succeed without changing anything, including a failure iCode's own retries already gave up on (a rate limit that outlasted the backoff, a stalled stream, a response that showed nothing). `false` when something must change first (credit, key, request or configuration) or iCode cannot tell, so a client should not retry on its own |
| `statusCode` | The HTTP error status the model service answered with, when it answered with one |
| `hint` | iCode's own English wording of the failure, as its TUI shows it, with what to do when there is advice; for a client with no text of its own |
| `usage`, `sessionUsage`, `turnId`, `turnNumber` | As on a `PromptResponse` |

The four fields are always present. They are all `null` when the failure was
not classified (one of iCode's own checks, whose `code` and `message` say it
all); `statusCode` is also `null` when the model service never answered or
reported the failure inside a stream it had already answered with `200`, and
`hint` when iCode has no wording of its own. `kind` values are stable names; a client should
treat one it doesn't know as `unknown`:

- The model service's answer: `quota_exhausted` (out of credit or quota),
  `auth_failed`, `rate_limited`, `overloaded`, `server_error`,
  `context_overflow`, `payload_too_large`, `request_rejected`,
  `content_filtered`.
- The response stream: `stream_truncated`, `stream_stalled`, `invalid_response`.
- The network, before any answer: `no_route`, `host_unreachable`, `dns_failed`,
  `connection_refused`, `connect_timeout`, `connection_failed`,
  `connection_lost`, `read_timeout`, `write_timeout`, `proxy_rejected`,
  `proxy_auth_failed`, `tls_failed`, `invalid_endpoint`.
- `unknown`: anything else.

The same four fields ride every failure notification, so a client can act on a
failure as it happens instead of waiting for the request to answer:
`chrys/error` (sent when the turn fails, before it is saved), and
`chrys/sub_agent_paused` and `chrys/sub_agent_aborted` (the subagent's last
failure; `null` for an external ACP subagent, whose `lastError` tells it, and
`reason` too on `chrys/sub_agent_paused`). `chrys/retry_attempt` and
`chrys/sub_agent_retry_attempt` carry `kind`, `statusCode` and `hint` but no
`retryable`: the failure is being retried whatever its verdict (a context
overflow is resent once after compacting). They are `null` on a retry of one of
iCode's own checks (a compaction note that broke its format) and on an external
ACP subagent's.

## Extension notifications (backend → client)

One-way `ext_notification` pushes, bridged from `EventBus`:

- Workflow progress uses `chrys/workflow_event` as described under [Running workflows](#running-workflows).
- Runtime / session: `chrys/runtime_update`, `chrys/session_restored`,
  `chrys/usage_update`, `chrys/profile_switched`, `chrys/workspace_updated`,
  `chrys/approval_reviewed`, `chrys/sandbox_denied`. `chrys/approval_reviewed`
  includes `requestId`, `approved`, `reason`, plus `toolCallId` when matched to
  a pending approval request, `triggered` when rules matched, and `failureReason`
  when the reviewer failed. A sandbox refusal includes `path`, `tool`,
  `outcome`, `access`, and `toolCallId` when the calling tool has an ID. An explicit rejection
  reports `declined`, an unanswered request reports `refused`, and failure to persist an
  approved grant reports `grant_failed`. In each case the tool does not run. This event covers file
  operations that iCode attempts on behalf of a tool. The kernel answers a child command's
  file operations directly.
- Agent load lifecycle: `chrys/agent_load_started`, `chrys/agent_load_progress`,
  `chrys/agent_load_finished`, `chrys/agent_load_failed`.
  Nested initialization updates add optional `stage` (`mcp` or `skills`),
  `stageSubject` (the MCP server name, or empty for Skills), and `stageStatus`
  (`running`, `done`, or `failed`) fields to `chrys/agent_load_progress`.
  These fields are omitted when there is no nested stage. `current`, `total`,
  and `failed` keep their outer progress meaning; a nested stage finishing
  does not mean the owning subagent has finished loading. `message` remains
  the English compatibility text.
- Diagnostics: `chrys/error`, `chrys/warning`, `chrys/context_compressed`,
  `chrys/context_pressure`, `chrys/tool_compacted`,
  `chrys/compaction_started`, `chrys/compaction_finished`.
- `chrys/context_update` reports an extension context change after delivery.
  The payload includes `sessionId`, `invocationId`, `extensionId`, `key`,
  `version`, `action` and optional display text in `display`. The model-only
  context body stays private.
- Edits / turns: `chrys/rollback_result`, `chrys/user_inject_result`,
  `chrys/turn_started`, `chrys/user_messages_dropped`, `chrys/retry_attempt`,
  `chrys/messages_retracted`.
- Subagent lifecycle: `chrys/sub_agent_invocation_start`,
  `chrys/sub_agent_tool_call_start`, `chrys/sub_agent_tool_call_result`,
  `chrys/sub_agent_progress`, `chrys/sub_agent_retry_attempt`,
  `chrys/sub_agent_compaction_started`, `chrys/sub_agent_compaction_finished`,
  `chrys/sub_agent_compaction_committed`,
  `chrys/sub_agent_paused`, `chrys/sub_agent_resumed`, `chrys/sub_agent_settled`,
  `chrys/sub_agent_aborted`, `chrys/sub_agent_cascade_aborted`.

Notes:
- `chrys/context_compressed` carries `{sessionId, compressedContextId, summary, freedMessages, turnRange, source}`.
  Live compaction sends `source` `"agent"` or `"auto"`. One sent while `session/load` or
  `session/rollback` replays marks a saved segment, not a new compaction: `source` is
  null and `freedMessages` counts the original messages in the segment, including
  hidden markers and tool summaries. A summary whose block is missing reports 0
  and `turnRange: [0, 0]`; `session/history` also reports an unreadable block
  that way. A session whose saved state cannot be decoded cannot be loaded.
- `chrys/error` is `{ sessionId, code, message, recoverable, kind, retryable,
  statusCode, hint }`; see *Failures* for the last four.
- `chrys/warning` is `{ sessionId, code, message }`, plus `reason` when the code has
  a machine-readable cause. Startup migration warnings and notices are sent during
  initialization without `sessionId`. `trajectory_activation_failed` always carries one, saying
  why the session records no trajectory: `lease_held` (another live writer has it),
  `permission` (the session's files or a folder above them refused this user: the
  wrong owner or mode, an ACL, a link, or a read-only folder), `key_unavailable`,
  `schema_too_new`, `unreadable_tail`, `sequence_exhausted` or `activation_failed`
  (anything else). The session itself keeps working, so none of these calls for a
  new session.
- `chrys/runtime_update` always uses the envelope `{ sessionId, runtime: {...} }`
  for every sender (`session/new`/`load`, model switch, settings reload,
  `set_config_option`, `set_workspace`, rollback, `SessionReady`,
  `AgentRuntimeUpdated` — including mid-turn runtime-skill refreshes). The
  `runtime` object may be partial. The
  `chrys/session_runtime` *request* returns that same runtime object flat (a
  separate request/response contract).
- `chrys/usage_update` is dual-path for parent-agent session-window updates —
  emitted as a notification *and* projected through the standard
  `session/update` bridge. Subagent usage updates are extension-only so
  standard ACP clients do not replace the parent session-window gauge with a
  subagent window.
  Its extension payload includes `agentProfile` for display and `usageSourceId`
  for identity, so clients can distinguish parent-agent usage from concurrent
  same-profile subagent usage.
- Subagent events are dual-path too: each `chrys/sub_agent_*` notification is
  emitted *and* the bridge projects standard `session/update` tool-call progress
  onto the parent subagent tool call, so standard-only clients still see progress.
- Use the full `invocationId` from `chrys/sub_agent_invocation_start` as the run
  ID and `parentCallId` to locate the original delegation card. A start receipt
  acknowledges admission. Keep showing progress on that card. On
  `chrys/sub_agent_progress` with `stopping: true`, disable retry and stop.
- `chrys/sub_agent_settled` carries `sessionId`, `agentName`, `invocationId`,
  `parentCallId`, `toolName`, `status` (completed, failed or cancelled),
  `cancelSource` (user, model, parent or empty), `durationMs` and
  `totalUsageTokens`. Apply the terminal state once. A legacy abort event
  or a late receipt for the same invocation does not start another card.
  Standard clients get the reviewed output or a safe placeholder on the
  parent tool card. Its `_meta.chrys` includes `runId`, `profile`, `status`
  and, where relevant, `cancelSource`. A missing terminal record yields
  `unknown`. A later `reportUnsent: true` marks a result that never reached
  the parent model. Preserve the card's existing status and output.
- `chrys/sub_agent_tool_call_start` can repeat for the same `invocationId` and
  `callId` when an ACP subagent changes how a call shows (its title, kind,
  arguments or hosted-tool details) before its result: the latest start updates
  that call; it is not a new call.
- Free-form values are sent as plain JSON: tool arguments (`rawInput` on tool
  calls and permission requests, `args` on `chrys/sub_agent_tool_call_start`),
  `metadata` on `chrys/sub_agent_tool_call_result`, and the profile returned by
  `profiles/agents/read`. Structured values become objects: iCode's own
  records are keyed by their snake_case field names (e.g.
  `metadata.file_mutation_hashes` is
  `{ before, after, before_skip, after_skip, contested, inferred }`), and a
  structured tool argument keeps the keys of the tool's argument schema. Enum
  members become their value, dates ISO 8601 strings, sets and tuples arrays,
  and non-finite numbers `null`. Their text never carries an unpaired
  surrogate: an undecodable byte in a path (e.g. in
  `metadata.tool_error_details`) reads as its `\udcXX` escape.
- `metadata` on `chrys/sub_agent_tool_call_result` never carries file contents,
  so a large edit or a command that changes many files stays within a client's
  message limits. The edited file's before/after text (`file_snapshot`) is
  left out. File tools may report `file_snapshot_missing: [before_missing, after_missing]`.
  The `shell_file_snapshots` array lists the files a command changed as
  `{ path, operation, bytes_changed, source, before_hash, after_hash,
  before_skip, after_skip, before_missing, after_missing, provenance, contested, last_changed_at }`. The missing flags distinguish unavailable backups from empty text. `path`
  is display text (an undecodable byte reads as its `\udcXX` escape), so two
  entries can share it. `last_changed_at` is the latest observed write-interval
  end for that path in Unix epoch seconds, falling back to the recorded
  mutation time when no interval end was captured; `0` means unavailable.
  File-tool results may also include `metadata.file_changed_at`, the observed
  write-interval end in the same time format. These timestamps describe the
  write observation, independently of result delivery. The list stops at
  100 files or 256 KiB of JSON, whichever comes first;
  `shell_file_snapshots_omitted` counts the rest. Read the text through
  `session/diff`.
- `chrys/compaction_finished` and `chrys/sub_agent_compaction_finished`
  payloads include `formatViolation`. It is empty unless a malformed
  LAST_WORDS note was accepted, in which case it carries the bounded,
  single-line violation left when the corrective retry process stops. The
  parent event also carries a successful generated note in `lastWords`;
  subagent notes remain private to their invocation.
- Both `*_compaction_finished` payloads also include `failureReason` — a
  short human-readable cause set on `failed` outcomes tripped by a known
  safety limit (per-turn compaction round limit, side-call spend budget).
  Frontends should show it in place of the duration on the failure state;
  it is empty for ordinary generation failures.
- `chrys/sub_agent_compaction_committed` (payload `{ sessionId, agentName,
  invocationId, compactionId, phase }`) trails a `finished` `ok` outcome for
  the same `compactionId` once the round is durably applied — spill written,
  note set, messages excluded. A `finished(ok)` round without it was
  abandoned (its spill write failed), so clients that count or persist real
  compactions must key on this notification, not on `finished`. It is
  extension-only: the standard bridge stays silent because the finished
  update already narrated the outcome.
- Approval-mode changes use the standard `current_mode_update` `session/update`,
  not an extension.

## Standard vs. extension

Capabilities that map cleanly to ACP semantics use standard methods; the rest are
extensions because ACP has no equivalent concept.

**Standard (already migrated):** approval mode (`set_session_mode` + session
modes), model switch (`set_session_model` + session models).

**Extension by necessity (no ACP concept):** rollback, mutations/diff, subagent
hierarchy + retry/abort, runtime details (tools/MCP/skills introspection), agent
profile CRUD, `mcp/test`, mid-run injection, agent-load progress, context/tool
compaction, structured errors/warnings.

### Why config options stay an extension

ACP has a native config mechanism (`config_options` on `session/new`,
`set_config_option`, `current_config_option_update`). Chrys deliberately does
**not** use it for its config keys, because the semantics don't match:

- **Scope.** ACP `set_config_option` is *per-session*; Chrys's keys (the
  `AcpConfigOption` descriptors in `_SUPPORTED_CONFIG_OPTIONS`) write the global
  user settings document. A per-session advertisement of a global value would lie
  about scope and bleed across sessions.
- **Lifecycle.** The settings-document write persists to disk and is shared with
  the TUI and future processes. ACP config options have no "global application
  setting" concept.
- **Defaults vs. live state.** Keys like `default_agent` / `default_approval_mode`
  are defaults for the next TUI launch, not live controls: an ACP server's new
  sessions start with the `--agent` and `--approval` it was launched with.
  A TUI launched in `bypass` mode shows a warning.
- **Type.** ACP config options are `select` / `boolean` only;
  `rollback_snapshots_keep` is an integer and several keys are free identifiers.
  Values are judged by the same coercer that will read them back, *before* the
  document write (a non-integer `rollback_snapshots_keep` is rejected), so an
  unparseable value can't persist and break a later launch/reload.

So the config extension is intentionally the home for *global, persisted
application defaults*.

## Security notes

- **No config-key injection.** Config values land in the YAML settings document,
  which stores them verbatim — there is no line-oriented format for a newline to
  smuggle a second key into. With the `_SUPPORTED_CONFIG_OPTIONS` allowlist, a
  client cannot write arbitrary settings keys.
- **Secret masking.** `read_model_profile` masks `api_key`; `read_agent_profile`
  masks MCP `headers`/`env` values. Write paths restore masked sentinels from the
  stored profile so a read → edit → write round-trip never destroys secrets, and
  reject unresolved masked MCP values after server rename/add.
- **Profile path safety.** Agent profile names and model profile ids accepted over
  ACP must be filename-safe stems, not absolute or relative paths.
- **No client stdio execution.** `mcp/test` accepts HTTP MCP configs only and keeps
  client-supplied HTTP headers literal; stdio MCP execution remains limited to
  trusted profile configuration.

## Gaps vs. the full ACP protocol

Standard ACP methods Chrys does **not** implement:

- `authenticate` — Chrys advertises `auth=None`.
- `fork_session` / `resume_session` — defer or implement as standard (not ext).
- `set_config_option` (standard typed config) — intentionally replaced by the
  global config extension (see *Why config options stay an extension*).

Standard client capabilities Chrys does **not** use (server → client):

- `read_text_file` / `write_text_file` — editor-mediated file I/O. Chrys writes
  files directly and surfaces changes via `session/diff` + `session/mutations`.
- Terminal suite (`create_terminal`, `terminal_output`, `release_terminal`,
  `wait_for_terminal_exit`, `kill_terminal`) — no shell/terminal delegation yet.

Standard `session/update` variant Chrys does **not** emit: `current_config_option_update`.

## Remaining feature gaps / TODO

Priority: P1 = high-value VS Code UX, P2 = can stay TUI-only for now.

- **[P1] Approval-judge detail depth.** `chrys/approval_reviewed` carries the final
  decision; pending/intermediate judge metadata is not surfaced.
- **[P1] Richer CRUD validation.** Profile/MCP write/delete is functional, but
  field-level validation feedback and a config-dir MCP overlay beyond
  session-create are still thin.
- **[P2] Warnings outside a prompt.** `chrys/warning` is sent while a prompt runs,
  and for what a session's setup or a settings change rejected. When the first
  thing a session records comes before its first prompt (a session-start or
  session-restored hook, or a mode, model or agent switch), a recording that cannot
  start reports `trajectory_activation_failed` to no one, and does not report it again.
- **[P2] Image attachment compression events**
  (`ImageAttachmentCompressionStarted/Finished`).
- **[P2] Shell mode / terminal delegation** — use ACP's standard terminal client
  methods rather than a new extension.
- **[P2] Queryable backend logs** (`session/logs` / `runtime/logs`).
- **[P2] Session fork/resume** — use standard `fork_session` / `resume_session`.
- **[P2] Editor file mediation** — adopt standard `read_text_file` /
  `write_text_file` so VS Code can mediate edits (unsaved buffers).
- **[P2] Session raw/debug read**, gated to local clients.
- **Out of scope by design:** notifications config, theme, and the Buddy
  surface remain frontend-local cosmetic UX, not shared backend capabilities.

## Suggested implementation order

1. Approval-judge detail surfacing (trust/diagnosis).
2. CRUD validation + MCP overlay hardening.
3. Lower-priority P2 items as VS Code UX demands.
