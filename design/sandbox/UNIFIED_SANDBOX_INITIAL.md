# Unified sandbox configuration: implemented scope

This revision replaces the earlier unshipped versioned-profile draft. The
merged Shell implementation already has a settings file and runtime lifecycle;
this change extends that entry rather than introducing a second loader or a
future adapter framework. The user guide is the configuration reference:
[English](../../docs/en/guides/configuration/sandbox.md),
[简体中文](../../docs/zh-Hans/guides/configuration/sandbox.md).

## Input and selection result

The existing user settings document accepts `sandbox.enabled` (boolean) and
`sandbox.backend` (`process` or `jiuwenbox`). Environment equivalents are
`CHRYS_SANDBOX_ENABLED` and `CHRYS_SANDBOX_BACKEND`. Existing backend-specific
settings remain in that document; no renamed jiuwenbox URL, token or network
keys, new profiles, version key, capability-negotiation protocol or plugin
registry are introduced.

The pure `select_backend` function returns `SandboxSelection(backend, enabled,
problem)`. An empty problem permits the chosen path; a nonempty problem refuses
selection, never an implicit host execution. It neither imports an engine nor
claims it is available. Early process startup and Settings/Shell use this same
selection rule. The early reader reuses the normal settings migration,
flattening and coercion helpers because confinement must start before threads.

An absent backend preserves existing behavior: common enabled means jiuwenbox,
and the legacy file switch means process. Two enabled legacy switches conflict.
An explicit backend uses the common switch; an incompatible true file switch
conflicts. CLI file-sandbox switches retain their process-only semantics. The
project layer cannot change common selection. A user process request retains
its refusal policy even when a repository also requests protection.

## Lifecycle and execution

The process backend installs before runtime startup. Its actual launch decision
remains in force for tools, including CLI overrides; a late process request
without active protection is refused. Explicit legacy `warn` remains a visible
degraded state. A deferred backend switch holds the common enable bit with it.
Process enable/disable requires restart; same-backend jiuwenbox enable, URL,
token and network changes keep the main branch's existing reload lifecycle.

Only one backend is selected. Existing process hooks govern file tools and
child processes; jiuwenbox retains its Shell execution path. A confined or
inherited process cannot start or contact jiuwenbox. Network modes are not
promised for process; process grants are not promised for jiuwenbox. Tool
approval continues before execution, independently of sandbox access approval.

`icode sandbox status --json` includes backend, scope, next-start enabled state,
and whether this process is actively guarded. The process backend retains its
real throwaway confinement probe and diagnostic fields. jiuwenbox reports
`works: null` until actual execution; inspection never starts a service or
prints its URL or token. The result is not a claim about another running session.

## Delivery and verification

Both backends ship in one iCode wheel, with lazy runtime loading and separate
modules. The process package directory remains an internal source boundary,
not a second distribution to install. This combines the prior core-hook and
process-runtime work into one reviewable PR; it preserves the existing runtime
repairs and avoids merging a selector that cannot run its process choice.

Regression coverage includes user-file/env/legacy selection, invalid and
conflicting values, project trust, restart routing, Shell dispatch and refusal,
real process startup and pipe/exit behavior, engine import boundaries, and
installed-wheel completeness. Full platform and runtime acceptance is recorded
against a frozen candidate before publication; unit tests alone do not establish
native isolation or cross-platform support.

The file may be edited by the user or an authorized agent with ordinary access.
This does not add a privileged channel for a confined agent to weaken its own
protected policy. Future backends or stacking require a separate concrete design;
this change makes no compatibility promise for the retired draft profile API.

`status --session ID` continues to inspect saved process-backend grants and logs even when that backend is off. In this report, `backend` names the inspected backend; `selected_backend` and `selected_enabled` separately describe the configured next-start selection.
