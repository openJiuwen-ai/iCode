# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Approval middleware — gates tool execution with user approval."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import hashlib
import json
import logging
import os
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Protocol, cast
from urllib.parse import quote
from uuid import uuid4
from weakref import WeakKeyDictionary

from chrys.foundation import guard
from chrys.foundation.errors.redaction import contains_credential
from chrys.foundation.events.types import (
    ApprovalCancelled,
    ApprovalRequest,
    ApprovalResponse,
    Event,
    InvocationToolCallArgsUpdated,
    Warning,
)
from chrys.foundation.i18n import msg
from chrys.foundation.models.approval_evidence import (
    ApprovalEvidence,
    AskUserEvidenceRegistry,
    InheritedApprovalContext,
    current_approval_evidence,
)
from chrys.foundation.models.execution_validity import (
    ALWAYS_VALID,
    CommitTaskGroup,
    ExecutionValidity,
    PassExecutionBinding,
)
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.paths import resolve_existing_path, resolve_workspace_path
from chrys.foundation.tool_approval import declares_requires_approval
from chrys.foundation.tool_kinds import (
    KIND_FILESYSTEM_READ,
    KIND_FILESYSTEM_WRITE,
    KIND_SHELL,
    KIND_SUB_AGENT,
    get_tool_kind,
)
from chrys.foundation.trajectory.context import side_call_scope
from chrys.foundation.trajectory.envelope import ActorRole
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import read_operation_id
from chrys.foundation.util.abandonable import run_abandonable
from chrys.foundation.util.once_close import OnceClose, finish_close
from chrys.kernel.middleware import FunctionMiddleware
from chrys.service.agent_middleware._metadata_keys import (
    _APPROVAL_ATTEMPT_KEY,
    _APPROVAL_MODIFIED_ARGS_KEY,
    _APPROVAL_REJECTED_KEY,
    _HOOK_OPERATION_KEY,
    _REJECTION_MESSAGE_KEY,
    _REJECTION_SOURCE_KEY,
    _SHORT_ID_LEN,
)
from chrys.service.agent_middleware.control.approval_hooks import await_approval_with_hooks
from chrys.service.agent_middleware.control.hook_commit import prepare_and_commit_tool_execution
from chrys.service.agent_middleware.events.delegation import DelegationTool
from chrys.service.agent_middleware.events.hook_dispatch import (
    apply_before_tool_hooks,
    get_call_id,
    get_tool_invocation_order,
)
from chrys.service.approval.actions import BASELINE_TOOLS
from chrys.service.approval.arbitration import ApprovalDecisionArbiter, ApprovalJudgeInput
from chrys.service.approval.correlation import OneShotCorrelation
from chrys.service.approval.evidence import build_local_approval_evidence
from chrys.service.approval.lifecycle import ApprovalAttempt
from chrys.service.approval.policy import ApprovalMode
from chrys.service.approval.prejudge_v2 import Policy, Route, load_policy, route
from chrys.service.approval.prejudge_v2.execution import (
    LaunchCheckBusyError,
    isolated_shell_call,
    prepare_shell,
    supports_isolated_launch,
)
from chrys.service.approval.reuse_binding import ApprovalReuseBinding, PreparedReuse
from chrys.service.approval.review_types import SessionTmpReview
from chrys.service.approval.safety_classifier import (
    ShellReviewReason,
    path_arg_may_access_sensitive_data,
    shell_arg_review_reason,
    target_may_access_sensitive_data,
)
from chrys.service.sandbox import tool_calls
from chrys.service.tools.approval_targets import ApprovedTargets, FileWriteTarget, OverwriteSource, approved_targets
from chrys.service.tools.builtins.filesystem import (
    EditFilePlan,
    FilesystemTools,
    decode_write_preview_before,
    plan_edit_file,
)
from chrys.service.tools.builtins.shell import ShellTools
from chrys.service.tools.result_metadata import tool_error
from chrys.service.trajectory.approvals import ApprovalTrace
from chrys.service.trajectory.tools import tool_operation_id

_REMEMBER_FAILED = msg(
    "approval.reuse.save_failed",
    fallback="Allowed once, but the approval could not be remembered. Check storage permissions or manage grants with icode approval.",
)

_GITDIR_POINTER_PREFIX = "gitdir:"

_log = logging.getLogger(__name__)
_prejudge_logger = logging.getLogger(__name__ + ".prejudge")


@dataclass(frozen=True, slots=True)
class _PrejudgeSnapshot:
    policy: Policy


# Main, subagent and workflow middleware sharing an EventBus use one
# snapshot. The TUI retains its bus across /new; weak keys release the
# snapshot when the owning application/session host is gone.
_session_prejudge_policies: WeakKeyDictionary[EventBus, _PrejudgeSnapshot] = WeakKeyDictionary()


def _session_prejudge_policy(
    event_bus: EventBus, mode: ApprovalMode, *, report_shadow_failure: bool = False
) -> _PrejudgeSnapshot:
    if mode is ApprovalMode.BYPASS:
        # No policy validation, imports or shadow observation in BYPASS.
        # Delay the first snapshot until the session enters MANUAL/AUTO.
        return _PrejudgeSnapshot(Policy("off", "", ()))
    cached = _session_prejudge_policies.get(event_bus)
    if cached is None:
        path = get_platform().config_dir / "prejudge.yaml"
        policy = load_policy(path, report_shadow_failure=True) if report_shadow_failure else load_policy(path)
        cached = _PrejudgeSnapshot(policy)
        _session_prejudge_policies[event_bus] = cached
    return cached


if TYPE_CHECKING:
    from collections.abc import Awaitable
    from pathlib import Path

    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.models.approval_reuse import ReuseChoice
    from chrys.kernel.middleware import FunctionInvocationContext
    from chrys.service.agent_middleware.events.extension_hooks import ExtensionToolHooks
    from chrys.service.approval.judge import ApprovalJudge, JudgeVerdict
    from chrys.service.approval.policy import ApprovalPolicy
    from chrys.service.approval.prejudge_v2 import PreJudgeResult
    from chrys.service.approval.reuse import Candidate
    from chrys.service.approval.turn_context import TurnContextHolder
    from chrys.service.hooks.manager import HookManager
    from chrys.service.tools.session_tmp import SessionTmpFile


def _args_digest(args: object) -> str:
    payload = json.dumps(args, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(payload.encode("ascii")).hexdigest()


def _log_prejudge_decision(
    mode: str,
    observed: PreJudgeResult,
    *,
    reason: str,
    shell_review: ShellReviewReason | None,
    launch_prepared: bool,
) -> None:
    launch = "none"
    if launch_prepared:
        launch = "preview" if mode == "shadow" else "prepared"
    # Rule IDs may contain delimiters or line breaks. Escape each ID before grouping.
    matches = []
    for match in observed.matches:
        start, end = match.source_span
        ids = ",".join(quote(rid, safe="", errors="surrogatepass") for rid in match.rule_ids)
        matches.append(f"{start}-{end}:{ids}")
    _prejudge_logger.info(
        "%s route=%s reason=%s policy=%s digest=%s matches=%s matches_truncated=%s "
        "policy_candidate=%s decoded_sensitive_target=%s unresolved_carrier=%s shell_review=%s launch=%s",
        mode,
        Route.ALLOW if launch_prepared else Route.DEFER,
        reason,
        observed.policy_id,
        observed.analysis_digest,
        "|".join(matches) or "none",
        "true" if observed.matches_truncated else "false",
        observed.policy_candidate,
        "true" if observed.decoded_sensitive_target else "false",
        "true" if observed.unresolved_carrier else "false",
        shell_review or "none",
        launch,
    )


def _path_is_at_or_under(path: str, parent: str) -> bool:
    return path == parent or path.startswith(parent + os.sep)


def _is_session_archive_read_path(file_path: str, resolved_roots: list[str], *, base_cwd: str | None = None) -> bool:
    """Check if *file_path* resolves inside a session-owned archive root.

    *resolved_roots* must already be resolved via ``os.path.realpath``. The
    candidate is fully resolved (symlinks included) before the containment
    check, so a link planted under the archive cannot smuggle an outside
    read through the auto-approval.
    """
    try:
        resolved = os.path.realpath(resolve_workspace_path(file_path, base_cwd=base_cwd))
    except OSError, ValueError:
        return False
    return any(_path_is_at_or_under(resolved, root) for root in resolved_roots)


def _gitdir_pointer_target(git_marker: str) -> str | None:
    """Return the resolved gitdir target for a worktree/submodule .git file."""
    if not os.path.isfile(git_marker):
        return None
    try:
        with open(git_marker, encoding="utf-8", errors="replace") as f:
            line = f.readline(4096).strip()
    except OSError:
        return None
    if not line.lower().startswith(_GITDIR_POINTER_PREFIX):
        return None

    target = line[len(_GITDIR_POINTER_PREFIX) :].strip()
    if not target:
        return None
    if not os.path.isabs(target):
        target = os.path.join(os.path.dirname(git_marker), target)
    try:
        return os.path.realpath(target)
    except OSError, ValueError:
        return None


def _is_workspace_git_path(file_path: str, resolved_roots: list[str], *, base_cwd: str | None = None) -> bool:
    """Check if *file_path* is inside a workspace root AND under git version control.

    *resolved_roots* must already be resolved via ``os.path.realpath``.

    Returns ``True`` only when BOTH conditions hold:
    1. The resolved absolute path starts with one of the *resolved_roots*.
    2. A ``.git`` directory or file exists in the file's directory or any ancestor.
    Git metadata internals are excluded even when a worktree/submodule ``.git``
    pointer places the real gitdir under the workspace root by another name.
    """
    try:
        resolved = os.path.realpath(resolve_workspace_path(file_path, base_cwd=base_cwd))
    except OSError, ValueError:
        return False

    return _is_resolved_workspace_git_path(resolved, resolved_roots)


def _is_resolved_workspace_git_path(resolved: str, resolved_roots: list[str]) -> bool:
    # Check if inside any workspace root (roots are pre-resolved)
    if not any(resolved == root or resolved.startswith(root + os.sep) for root in resolved_roots):
        return False

    # Walk up from file's directory to check for .git. Worktrees and submodules
    # commonly use a .git file containing a gitdir pointer instead of a directory.
    check_dir = os.path.dirname(resolved) if not os.path.isdir(resolved) else resolved
    while True:
        git_marker = os.path.join(check_dir, ".git")
        if os.path.isdir(git_marker) or os.path.isfile(git_marker):
            resolved_git_marker = os.path.realpath(git_marker)
            if _path_is_at_or_under(resolved, resolved_git_marker):
                return False
            gitdir_target = _gitdir_pointer_target(git_marker)
            return gitdir_target is None or not _path_is_at_or_under(resolved, gitdir_target)
        parent = os.path.dirname(check_dir)
        if parent == check_dir:
            break  # reached filesystem root
        check_dir = parent

    return False


def _targets_in_workspace_git(targets: ApprovedTargets, resolved_roots: list[str]) -> bool:
    paths = {path for target in targets.files or () for path in (target.path, target.referent) if path is not None}
    return bool(paths) and all(_is_resolved_workspace_git_path(path, resolved_roots) for path in paths)


def _decision(
    *,
    request_id: str,
    tool_name: str,
    status: str,
    call_id: str = "",
    tool_order: int | None = None,
) -> dict[str, str]:
    decision = {"request_id": request_id, "tool_name": tool_name, "status": status}
    if call_id:
        decision["call_id"] = call_id
    if tool_order is not None:
        # Approval decisions are typed as dict[str, str] for persistence handoff.
        decision["tool_order"] = str(tool_order)
    return decision


def _approval_level(
    *,
    policy: bool,
    dev_sub_agent_review: bool,
    sensitive: bool,
    external_write: bool,
    shell_review: ShellReviewReason | None,
) -> str:
    """Why the dialog was shown, for ``approval.requested.approval_level``."""
    if external_write:
        return "outside_workspace"
    if shell_review is ShellReviewReason.UNRESOLVED_SYNTAX:
        return shell_review.value
    if policy:
        return "policy"
    if dev_sub_agent_review:
        return "dev_sub_agent_review"
    if sensitive:
        return "sensitive_target"
    return "unknown"


@dataclass(frozen=True, slots=True)
class ApprovalRetrySnapshot:
    """Approval decisions that predate one retryable Agent.run attempt."""

    decisions: tuple[dict[str, str], ...]
    guidance_turn: str | None = None
    guidance_refs: tuple[str | None, ...] = ()
    user_messages: tuple[str, ...] = ()


class InvocationPublisher(Protocol):
    """Bound execution identity supplied by the caller's invocation wiring."""

    @property
    def origin(self) -> InvocationOrigin: ...
    async def publish(self, event: Event) -> None: ...


@dataclass(frozen=True)
class ApprovalRoots:
    """Folders an approval decision treats as already open, resolved once per build.

    ``workspace`` is resolved here so each tool call compares against real paths
    instead of repeating ``realpath``; ``archive`` is read-only because chrys
    wrote those files from context the agent already saw.
    """

    workspace: tuple[str, ...]
    archive: tuple[str, ...]

    @classmethod
    def resolve(cls, workspace: list[str] | None, archive: list[Path] | None) -> ApprovalRoots:
        resolved_workspace: list[str] = []
        for path in workspace or ():
            with contextlib.suppress(OSError, ValueError):
                resolved_workspace.append(os.path.realpath(path))
        resolved_archive: list[str] = []
        for root in archive or ():
            with contextlib.suppress(OSError, ValueError):
                resolved_archive.append(os.path.realpath(os.path.abspath(root)))
        return cls(tuple(resolved_workspace), tuple(resolved_archive))


def _tmp_content_is_sensitive(tmp: SessionTmpFile, limit: int) -> bool:
    if tmp.signature is None:
        return False
    with tmp.open() as source:
        raw = source.read(limit + 1)
    before, warning = decode_write_preview_before(raw)
    return len(raw) > limit or bool(warning) or contains_credential(before)


def _temporary_file_review(tmp: SessionTmpFile, name: str, args: dict[str, Any]) -> SessionTmpReview:
    """Describe the actual change, including credentials assembled by a partial edit."""
    sensitive = target_may_access_sensitive_data(str(tmp.path))
    # Unknown large inputs need review. Never load their entire contents just to classify a call.
    limit = 1024 * 1024
    if tmp.size > limit:
        sensitive = True
        operation = {"delete_session_tmp": "delete", "read_file": "read"}.get(name, "unresolved")
    elif name == "edit_file":
        old, new = args.get("old_string"), args.get("new_string")
        if not isinstance(old, str) or not isinstance(new, str):
            raise ValueError("Expected text for edit_file.")
        plan = plan_edit_file(str(tmp.path), old, new, replace_all=args.get("replace_all", False))
        if isinstance(plan, EditFilePlan):
            sensitive |= contains_credential(plan.before_text) or contains_credential(plan.after_text)
            operation = "clear" if not plan.after_text.strip() else "edit"
        else:
            # A failed preview has no before_text. Check the original before letting
            # a routine match error reach the agent without a review.
            sensitive |= contains_credential(old) or contains_credential(new) or _tmp_content_is_sensitive(tmp, limit)
            match_error = plan.kind in {"empty_old_string", "missing", "identical", "not_found", "ambiguous"}
            operation = "edit" if match_error and not sensitive else "unresolved"
    else:
        sensitive |= _tmp_content_is_sensitive(tmp, limit)
        if name == "read_file":
            operation = "read"
        elif name == "delete_session_tmp":
            if tmp.signature is None:
                raise ValueError("No such session temporary file.")
            operation = "delete"
        else:
            content = args.get("content")
            if not isinstance(content, str):
                raise ValueError("Expected text for write_file.")
            sensitive |= contains_credential(content)
            operation = "clear" if tmp.size and args.get("overwrite") and not content.strip() else "write"
    return {
        "root": str(tmp.root),
        "target": str(tmp.path.relative_to(tmp.root)),
        "operation": operation,
        "sensitive": sensitive,
    }


@dataclass(frozen=True, slots=True)
class _OverwriteRefresh:
    targets: ApprovedTargets
    decision: dict[str, str]


async def _overwrite_source(target: FileWriteTarget) -> OverwriteSource | None:
    """Use the preview's file scope, without retaining the source bytes across an approval wait."""
    scope = guard.current().approval_preview_context()
    try:
        return await run_abandonable("icode-overwrite-source", lambda: scope.run(OverwriteSource.capture, target))
    except OSError:
        return None


class ApprovalMiddleware(FunctionMiddleware):
    """Gates tool execution with user approval inside the Chrys tool loop.

    Replaces the old snapshot-restore approval loop.  When a tool needs
    approval, the middleware pauses (``await`` on a future), publishes an
    ``ApprovalRequest`` event, and waits for the TUI to respond with an
    ``ApprovalResponse``.  Approved tools proceed to ``call_next()``; rejected
    tools get an error result returned to the LLM.

    Because the middleware runs *inside* the Chrys tool loop,
    ``agent.run()`` never exits early for approval — no re-submission,
    no snapshot/restore, no loop-message capture for approval iterations.
    """

    def __init__(
        self,
        approval_policy: ApprovalPolicy,
        event_bus: EventBus,
        session_id: str | None = None,
        tool_kinds: dict[str, str] | None = None,
        caller_name: str = "",
        workspace_roots: list[str] | None = None,
        session_archive_read_roots: list[Path] | None = None,
        roots: ApprovalRoots | None = None,
        approval_mode: ApprovalMode = ApprovalMode.MANUAL,
        allow_git_writes: Callable[[], bool] = lambda: True,
        approval_judge: ApprovalJudge | None = None,
        approval_log_dir: Path | None = None,
        workspace_cwd: str | None = None,
        dev_mode: bool = False,
        hook_manager: HookManager | None = None,
        profile_name: str = "",
        turn_context: TurnContextHolder | None = None,
        reuse: ApprovalReuseBinding | None = None,
        extension_hooks: ExtensionToolHooks | None = None,
        inherited_context: InheritedApprovalContext | None = None,
        ask_user_registry: AskUserEvidenceRegistry | None = None,
        sandbox_can_request: bool = True,
    ) -> None:
        from chrys.service.approval.turn_context import TurnContextHolder

        # Share the trusted snapshot for this EventBus, including /new in
        # the TUI. BYPASS does not need to load or validate the policy.
        self._prejudge_snapshot = _session_prejudge_policy(event_bus, approval_mode)
        self._policy = approval_policy
        self._extension_hooks = extension_hooks
        self._reuse = reuse
        self._inherited_context = inherited_context
        self._ask_user_registry = ask_user_registry
        self._guard_can_request = sandbox_can_request
        self._publisher: InvocationPublisher | None = None
        self._pass_binding: PassExecutionBinding | None = None
        self._guard_validity: contextvars.ContextVar[ExecutionValidity | None] = contextvars.ContextVar(
            "guard_execution_validity", default=None
        )
        self._guard_mode: contextvars.ContextVar[ApprovalMode | None] = contextvars.ContextVar(
            "guard_approval_mode", default=None
        )
        self._fallback_commit_tasks = CommitTaskGroup()
        self._close_once = OnceClose(self._close_owned)
        self._bus = event_bus
        self._session_id = session_id
        self._tool_kinds: dict[str, str] = tool_kinds or {}
        self._caller_name = caller_name
        self._decisions: list[dict[str, str]] = []
        self._turn_context = turn_context or TurnContextHolder()
        self._guidance_turn: str | None = None
        self._guidance_refs: list[str | None] = []
        self._approval_mode = approval_mode
        self._allow_git_writes = allow_git_writes
        self._approval_judge = approval_judge
        self._approval_log_dir = approval_log_dir
        self._workspace_cwd = workspace_cwd
        self._dev_mode = dev_mode
        self._hook_manager = hook_manager
        self._profile_name = profile_name
        self._approval_arbiter = ApprovalDecisionArbiter(event_bus, session_id=session_id)
        # Keep the long-standing private test seams as aliases while the race
        # itself is owned by the shared arbiter.
        self._blocked_auto_fulfill_ids = self._approval_arbiter._blocked
        self._on_auto_fulfill_blocked = self._approval_arbiter._on_blocked
        resolved = roots if roots is not None else ApprovalRoots.resolve(workspace_roots, session_archive_read_roots)
        self._workspace_roots: list[str] = list(resolved.workspace)
        self._write_roots = self._workspace_roots or list(
            ApprovalRoots.resolve([workspace_cwd] if workspace_cwd else None, None).workspace
        )
        self._session_archive_read_roots: list[str] = list(resolved.archive)
        self._guard_calls = tool_calls.attach(self)

    def bind_publisher(self, publisher: InvocationPublisher | None) -> None:
        """Bind future tool callbacks; in-flight approvals retain their publisher."""
        self._publisher = publisher
        if (
            publisher is not None
            and self._inherited_context is not None
            and self._inherited_context.kind == "workflow_anchor"
            and self._inherited_context.origin_invocation_id != publisher.origin.invocation_id
        ):
            self._inherited_context = replace(
                self._inherited_context,
                origin_invocation_id=publisher.origin.invocation_id,
            )

    def bind_pass(self, binding: PassExecutionBinding | None) -> None:
        """Bind the active pass's fixed validity and commit-task scope; cleared when the pass ends."""
        self._pass_binding = binding

    def bind_guidance(self, turn_id: str, refs: list[str | None]) -> None:
        self._guidance_turn = turn_id
        self._guidance_refs = refs

    def consume_guidance(self, item_id: str | None, text: str = "") -> None:
        if item_id not in self._guidance_refs:
            self._guidance_refs.append(item_id)
            if self._guidance_turn is not None:
                self._turn_context.append(text)

    def _authorization(
        self, context: FunctionInvocationContext, action: dict | None, source: str, outcome: str
    ) -> dict[str, Any]:
        origin = read_operation_id(context.metadata) or new_analytics_id()
        return {
            "schema_version": 1,
            "origin_evidence_id": origin,
            "origin_session_id": self._session_id or (self._reuse.session_id if self._reuse else None),
            "call_id": context.metadata.get("call_id"),
            "turn_id": self._guidance_turn,
            "user_message_refs": list(self._guidance_refs),
            "decision_source": source,
            "decision": outcome,
            "proposed_action": action,
            "approved_action": action if outcome == "approved" else None,
            "arguments_modified": False,
        }

    def set_user_message(self, text: str) -> None:
        """Store the current user message for inclusion in approval requests."""
        self.set_user_messages([text] if text else [])

    def set_user_messages(self, messages: list[str]) -> None:
        """Store current-turn user messages for inclusion in approval judge context."""
        self._turn_context.replace(messages)

    def append_user_message(self, text: str) -> None:
        """Append a current-turn user message for later approval judge context."""
        # Bound chat turns consume input by item ID when a provider request actually includes it.
        if self._guidance_turn is None:
            self._turn_context.append(text)

    def remove_user_message(self, text: str) -> None:
        """Remove the most recent occurrence of *text* from judge context.

        Used when a queued injection is cancelled after its text was already
        appended, so later approval requests do not cite withdrawn input.
        """
        if self._guidance_turn is None:
            self._turn_context.remove(text)

    @property
    def _user_message(self) -> str:
        return self._turn_context.user_message

    @property
    def _user_messages(self) -> list[str]:
        return self._turn_context.user_messages

    def set_approval_mode(self, mode: ApprovalMode) -> Path | None:
        """Update the active approval mode.

        Only affects subsequent tool calls — in-flight requests keep the
        mode they were created with.
        """
        previous = self._approval_mode
        self._approval_mode = mode
        if previous is ApprovalMode.BYPASS and mode is not ApprovalMode.BYPASS:
            # A policy error must never retain BYPASS or prevent propagation
            # to child/workflow middleware. Cache a disabled structured
            # policy and keep the independent ordinary approval path.
            try:
                self._prejudge_snapshot = _session_prejudge_policy(self._bus, mode, report_shadow_failure=True)
            except Exception as exc:
                self._prejudge_snapshot = _PrejudgeSnapshot(Policy("off", "", ()))
                _session_prejudge_policies[self._bus] = self._prejudge_snapshot
                path = get_platform().config_dir / "prejudge.yaml"
                _prejudge_logger.error(
                    "Cannot load Pre-Judge policy at %s (%s). Check its YAML and parser installation, then restart iCode.",
                    path,
                    type(exc).__name__,
                )
                return path
        return None

    @property
    def _prejudge(self) -> Policy:
        return self._prejudge_snapshot.policy

    @property
    def approval_mode(self) -> ApprovalMode:
        return self._approval_mode

    def _prepare_file_write(
        self, writer: FilesystemTools, args: dict[str, Any], tool_name: str, mode: ApprovalMode
    ) -> tuple[ApprovedTargets, bool, SessionTmpReview | None]:
        targets = writer.approval_targets(args, require_resolved=True)
        # A read-only artifact handle is rejected by the write tool itself.
        if targets.files is None:
            return targets, False, None
        tmp = writer.temporary_file(args["path"]) if writer.session_id == self._session_id else None
        if tmp is not None:
            if targets.files[0].path != str(tmp.path) or targets.files[0].link_target is not None:
                raise ValueError("Session temporary file changed while resolving its path.")
            targets = replace(targets, session_tmp=tmp)
            with approved_targets(targets):
                review = _temporary_file_review(tmp, tool_name, args) if mode != ApprovalMode.BYPASS else None
            return targets, False, review
        if tool_name == "delete_session_tmp":
            raise ValueError("Only files in the current session temporary directory can be removed.")
        roots = self._write_roots or list(ApprovalRoots.resolve([writer.working_directory], None).workspace)
        return targets, any(not target.is_within(roots) for target in targets.files), None

    def _prepare_tmp_read(
        self, reader: FilesystemTools, path: str
    ) -> tuple[ApprovedTargets | None, SessionTmpReview | None]:
        tmp = reader.temporary_file(path)
        if tmp is None:
            return None, None
        if tmp.signature is None:
            # Bind the same unique Unicode/whitespace fallback that read_file will open.
            resolved = resolve_existing_path(path, base_cwd=reader.working_directory)
            if resolved is not None:
                tmp = reader.temporary_file(resolved)
                if tmp is None:
                    raise ValueError("Resolved file is outside the session temporary directory.")
        targets = ApprovedTargets(session_tmp=tmp)
        if tmp.signature is None:
            return targets, None
        review = _temporary_file_review(tmp, "read_file", {})
        return targets, review if review["sensitive"] else None

    async def process(
        self,
        context: FunctionInvocationContext,
        call_next: Callable[[], Awaitable[None]],
    ) -> None:
        pass_binding = self._pass_binding
        mode = self._approval_mode
        validity = pass_binding.validity if pass_binding is not None else ALWAYS_VALID
        validity.require_valid()
        evidence = build_local_approval_evidence(
            context,
            ask_user_registry=self._ask_user_registry,
            inherited_context=self._inherited_context,
        )
        token = current_approval_evidence.set(evidence)
        guard_token = self._guard_validity.set(validity)
        mode_token = self._guard_mode.set(mode)

        async def proceed() -> None:
            refresh = await self._process_with_evidence(context, call_next, evidence, pass_binding, mode)
            if refresh is not None:
                # One fresh human decision, after the stale attempt and its subscriptions have closed.
                await self._process_with_evidence(context, call_next, evidence, pass_binding, mode, refresh=refresh)

        try:
            await self._guard_calls.run(context, proceed)
        finally:
            self._guard_mode.reset(mode_token)
            self._guard_validity.reset(guard_token)
            current_approval_evidence.reset(token)

    # ── chrys.service.sandbox.tool_calls.ToolCallHost: what the guard may use ──

    @property
    def session_id(self) -> str | None:
        return self._session_id

    @property
    def workspace_roots(self) -> list[str]:
        return self._workspace_roots

    @property
    def workspace_cwd(self) -> str | None:
        return self._workspace_cwd

    @property
    def execution_validity(self) -> ExecutionValidity:
        """The fixed owner of this call, even if the middleware binds a later pass."""
        captured = self._guard_validity.get()
        if captured is not None:
            return captured
        return self._pass_binding.validity if self._pass_binding is not None else ALWAYS_VALID

    @property
    def can_request(self) -> bool:
        return self._guard_can_request

    def tool_kind(self, context: FunctionInvocationContext) -> str:
        return get_tool_kind(context.function) or self._tool_kinds.get(context.function.name, "")

    def tool_call_id(self, context: FunctionInvocationContext) -> str:
        return get_call_id(context)

    def may_ask(self) -> bool:
        mode = self._guard_mode.get()
        return (self._approval_mode if mode is None else mode) is ApprovalMode.MANUAL

    def user_messages(self) -> list[str]:
        return self._turn_context.user_messages

    async def publish(self, event: Event) -> None:
        await self._bus.publish(event)

    def refuse(self, context: FunctionInvocationContext, message: str, *, source: str = "sandbox") -> None:
        context.metadata[_APPROVAL_REJECTED_KEY] = True
        context.metadata[_REJECTION_SOURCE_KEY] = source
        context.metadata[_REJECTION_MESSAGE_KEY] = message.removeprefix("Error: ")
        context.result = message

    async def ask(
        self, context: FunctionInvocationContext, *, path: str, tool_name: str, kind: str, intent: str, offer: Any
    ) -> ApprovalResponse | None:
        """Ask once for sandbox access, with the originating execution's validity.

        Access approval does not approve the tool itself. The backend must apply
        its grant synchronously after the answer, checking the same validity;
        ordinary approval and the shared execution commit still follow.
        """
        validity = self.execution_validity
        validity.require_valid()
        if not self.can_request or not self.may_ask():
            return None
        request_id = uuid4().hex[:_SHORT_ID_LEN]
        attempt = ApprovalAttempt(validity=validity)
        ended_by: BaseException | None = None
        correlation: OneShotCorrelation[ApprovalResponse] | None = None

        def accept(event: ApprovalResponse) -> bool:
            accepted = (
                attempt.try_accept_no_preview(event)
                if event.no_preview
                else attempt.try_accept_decision(event, by_user=True)
            )
            if not accepted and attempt.is_expired and correlation is not None and not correlation.future.done():
                correlation.future.cancel()
            return accepted

        try:
            correlation = OneShotCorrelation(self._bus, ApprovalResponse, request_id=request_id, accept=accept)
            async with correlation:
                if not attempt.try_start_publish():
                    validity.require_valid()
                    raise asyncio.CancelledError("sandbox approval no longer pending")
                await self._bus.publish(
                    ApprovalRequest(
                        origin=self._publisher.origin if self._publisher is not None else None,
                        request_id=request_id,
                        call_id=get_call_id(context),
                        tool_name=tool_name,
                        # Not a tool: no kind that overrides, hooks or remembered answers key on.
                        tool_kind="",
                        presentation_kind=kind,
                        args={"path": path, "tool": tool_name},
                        intent_summary=intent,
                        session_id=self._session_id,
                        caller_name=self._caller_name,
                        user_message=self._user_message,
                        workspace_roots=list(self._workspace_roots),
                        workspace_cwd=self._workspace_cwd or "",
                        reuse_offer=offer,
                    )
                )
                validity.require_valid()
                response = await correlation.future
            # Unsubscribing is also an await boundary. No stale decision may
            # escape it, even if a new pass has since bound this middleware.
            validity.require_valid()
            if attempt.no_preview or attempt.unanswered:
                return None
            if response.approved and not attempt.try_commit_remember():
                validity.require_valid()
                raise asyncio.CancelledError("sandbox approval cannot commit a grant")
            return response
        except BaseException as exc:
            ended_by = exc
            raise
        finally:
            try:
                if attempt.try_claim_cancel_publish():
                    await self._publish_abandoned(
                        request_id, ended_by=ended_by if ended_by is not None else asyncio.CancelledError()
                    )
            finally:
                attempt.close()

    async def _process_with_evidence(
        self,
        context: FunctionInvocationContext,
        call_next: Callable[[], Awaitable[None]],
        evidence: ApprovalEvidence,
        pass_binding: PassExecutionBinding | None,
        mode: ApprovalMode,
        *,
        refresh: _OverwriteRefresh | None = None,
    ) -> _OverwriteRefresh | None:
        """Return the original targets only when a changed overwrite needs a second preview."""
        publisher = self._publisher
        validity = pass_binding.validity if pass_binding is not None else ALWAYS_VALID
        validity.require_valid()

        delegation = context.function if isinstance(context.function, DelegationTool) else None
        tool_name = delegation.alias if delegation is not None else context.function.name
        call_id = get_call_id(context)
        tool_order = get_tool_invocation_order(context)

        tool_kind = get_tool_kind(context.function) or self._tool_kinds.get(tool_name, "")
        dev_sub_agent_review = self._dev_mode and tool_kind == KIND_SUB_AGENT and mode != ApprovalMode.BYPASS
        shell_review = (
            shell_arg_review_reason(context.arguments, shell_name=tool_name) if tool_kind == KIND_SHELL else None
        )
        sensitive_filesystem_read = tool_kind == KIND_FILESYSTEM_READ and path_arg_may_access_sensitive_data(
            context.arguments
        )
        sensitive_filesystem_write = tool_kind == KIND_FILESYSTEM_WRITE and path_arg_may_access_sensitive_data(
            context.arguments
        )
        raw_args = context.arguments
        try:
            if isinstance(raw_args, str):
                raw_args = json.loads(raw_args)
            elif not isinstance(raw_args, dict):
                raw_args = dict(raw_args) if raw_args else {}
        except ValueError, TypeError:
            raw_args = {}
        parsed_args = cast("dict[str, Any]", raw_args) if isinstance(raw_args, dict) else {}

        if delegation is not None:
            if not delegation.matches(parsed_args):
                self.refuse(
                    context,
                    "Error: Only the subagent prompt may be edited. Provide a nonblank task.",
                    source="approval_invalidated",
                )
                return None
            if delegation.target is None:
                # Controls and unresolved targets cannot start an invocation.
                await call_next()
                return None
        fs_writer = FilesystemTools.writer_of(context.function) if tool_kind == KIND_FILESYSTEM_WRITE else None
        file_targets: ApprovedTargets | None = None
        external_write = False
        tmp_review: SessionTmpReview | None = None
        if fs_writer is not None and (
            mode is not ApprovalMode.BYPASS
            or fs_writer.is_temporary_path(parsed_args.get("path"))
            or tool_name == "delete_session_tmp"
        ):
            try:
                file_targets, external_write, tmp_review = await run_abandonable(
                    "icode-write-target", self._prepare_file_write, fs_writer, parsed_args, tool_name, mode
                )
            except (OSError, ValueError) as exc:
                validity.require_valid()
                context.result = (
                    tool_error("delete_failed", str(exc))
                    if tool_name == "delete_session_tmp"
                    else tool_error("write_target_unresolved", f"could not resolve the file write target — {exc}")
                )
                return None
            validity.require_valid()
            sensitive_filesystem_write |= any(
                target_may_access_sensitive_data(target.path)
                or (target.referent is not None and target_may_access_sensitive_data(target.referent))
                for target in file_targets.files or ()
            )

        if refresh is not None and (file_targets is None or file_targets.files != refresh.targets.files):
            context.result = tool_error("write_target_changed", "the write path changed; request approval again.")
            return None
        human_only = external_write or refresh is not None

        if tool_kind == KIND_FILESYSTEM_READ and mode != ApprovalMode.BYPASS:
            reader = FilesystemTools.reader_of(context.function)
            path = parsed_args.get("path")
            if (
                reader
                and reader.session_id == self._session_id
                and isinstance(path, str)
                and reader.is_temporary_path(path)
            ):
                try:
                    file_targets, tmp_review = await run_abandonable(
                        "icode-read-target", self._prepare_tmp_read, reader, path
                    )
                except (OSError, ValueError) as exc:
                    validity.require_valid()
                    context.result = tool_error("read_failed", str(exc))
                    return None
                validity.require_valid()
                sensitive_filesystem_read |= tmp_review is not None

        if tmp_review is not None and fs_writer is not None:
            sensitive_filesystem_write |= tmp_review["sensitive"]
            if not sensitive_filesystem_write and tmp_review["operation"] in {"write", "edit"}:
                decision = _decision(
                    request_id="",
                    tool_name=context.function.name,
                    status="auto_approved",
                    call_id=call_id,
                    tool_order=tool_order,
                )
                decision["scope"] = "session_tmp"
                self._decisions.append(decision)
                with approved_targets(file_targets):
                    await call_next()
                return None

        from chrys.foundation.tool_call_context import get_tool_context

        policy_requires_approval = self._policy.should_require_approval(
            tool_name,
            tool_kind,
            tool_requires_approval=declares_requires_approval(context.function),
            managed=bool((get_tool_context(context.function) or {}).get("plugin_binding")),
        )
        prepared_shell = None
        prejudge_mode = self._prejudge.mode
        prejudge_scoped = tool_kind == KIND_SHELL and prejudge_mode != "off" and mode is not ApprovalMode.BYPASS
        if prejudge_scoped:
            cmd = parsed_args.get("command")
            if isinstance(cmd, str) and cmd:
                # ShellTools assigns the actual launched shell's name to its
                # FunctionTool, including a deliberately selected Git Bash.
                # The user's $SHELL is not necessarily the executed dialect.
                try:
                    observed = route(cmd, tool_name, self._prejudge)
                    sensitive = shell_review is ShellReviewReason.SENSITIVE_TARGET or observed.sensitive
                    if prejudge_mode == "enforce":
                        if sensitive:
                            shell_review = ShellReviewReason.SENSITIVE_TARGET
                        elif observed.unresolved_carrier:
                            shell_review = ShellReviewReason.UNRESOLVED_SYNTAX
                    reason = observed.reason_code
                    if sensitive:
                        reason = "sensitive_target"
                    elif observed.route is Route.ALLOW:
                        if shell_review is not None:
                            reason = shell_review.value
                        elif not policy_requires_approval or dev_sub_agent_review:
                            reason = "ordinary_policy"
                        elif not isinstance(context.arguments, dict):
                            reason = "unsupported_arguments"
                        elif (
                            not isinstance(shell_tool := context.function.bound_instance, ShellTools)
                            or shell_tool.shell.name != tool_name
                            or not shell_tool.uses_host_shell
                            or not supports_isolated_launch(shell_tool.shell)
                        ):
                            reason = "unsupported_shell_configuration"
                        else:
                            try:
                                prepared_shell = await prepare_shell(
                                    shell_tool.shell,
                                    cmd,
                                    observed.executables,
                                    tuple(self._workspace_roots),
                                    validity=validity,
                                    raise_on_busy=True,
                                )
                            except LaunchCheckBusyError:
                                reason = "launch_check_busy"
                            else:
                                if prepared_shell is None:
                                    reason = "untrusted_launch_context"
                    _log_prejudge_decision(
                        prejudge_mode,
                        observed,
                        reason=reason,
                        shell_review=shell_review,
                        launch_prepared=prepared_shell is not None,
                    )
                except asyncio.CancelledError:
                    if not validity.is_valid:
                        _prejudge_logger.info("%s pre-judge preparation cancelled reason=invalidated", prejudge_mode)
                    raise
                except Exception as exc:
                    prepared_shell = None
                    # Exceptions from source processing can embed the full command.
                    _prejudge_logger.warning(
                        "%s pre-judge evaluation failed (%s); deferring", prejudge_mode, type(exc).__name__
                    )
            else:
                _prejudge_logger.info(
                    "%s route=defer reason=no_command_text policy=%s", prejudge_mode, self._prejudge.policy_id
                )
            if prejudge_mode == "shadow":
                prepared_shell = None
        if (
            tmp_review is None
            and not policy_requires_approval
            and not dev_sub_agent_review
            and shell_review is None
            and not sensitive_filesystem_read
            and not sensitive_filesystem_write
            and not human_only
        ):
            validity.require_valid()
            with approved_targets(file_targets) if file_targets is not None else contextlib.nullcontext():
                await call_next()
            return None

        if prepared_shell is not None:
            validity.require_valid()
            token = isolated_shell_call.set(prepared_shell)
            try:
                await call_next()
            finally:
                prepared_shell.active = False
                isolated_shell_call.reset(token)
                # The final hook gate can refuse the call, and a pass can expire
                # after that gate while the Shell prepares to launch.
                if prepared_shell.issued:
                    self._decisions.append(
                        _decision(
                            request_id="",
                            tool_name=context.function.name,
                            status="prejudge_approved",
                            call_id=call_id,
                            tool_order=tool_order,
                        )
                    )
            return None

        # Auto-approve safe read-only shell commands (e.g. ls, cat, grep)
        # without showing the approval dialog.
        if tool_kind == KIND_SHELL and shell_review is None:
            cmd = parsed_args.get("command")
            if isinstance(cmd, str) and cmd:
                from chrys.service.tools.builtins.shell_filter import is_safe_readonly_command

                if is_safe_readonly_command(cmd, shell_name=tool_name):
                    validity.require_valid()
                    self._decisions.append(
                        _decision(
                            request_id="",
                            tool_name=context.function.name,
                            status="auto_approved",
                            call_id=call_id,
                            tool_order=tool_order,
                        )
                    )
                    await call_next()
                    return None

        # Auto-approve file writes inside workspace git repos.
        if (
            tool_kind == KIND_FILESYSTEM_WRITE
            and tmp_review is None
            and not human_only
            and not sensitive_filesystem_write
            and self._workspace_roots
            and self._allow_git_writes()
        ):
            file_path = parsed_args.get("path")
            if file_targets is not None:
                git_write = await run_abandonable(
                    "icode-write-git-check", _targets_in_workspace_git, file_targets, self._workspace_roots
                )
                validity.require_valid()
            else:
                git_write = (
                    isinstance(file_path, str)
                    and bool(file_path)
                    and _is_workspace_git_path(file_path, self._workspace_roots, base_cwd=self._workspace_cwd)
                )
            if git_write:
                validity.require_valid()
                decision = _decision(
                    request_id="",
                    tool_name=context.function.name,
                    status="auto_approved",
                    call_id=call_id,
                    tool_order=tool_order,
                )
                if self._reuse is not None and tool_name in BASELINE_TOOLS:
                    action = await run_abandonable("icode-write-observation", self._reuse.action, context)
                    validity.require_valid()
                    observed = (
                        self._reuse.observation(action)
                        if action and file_targets is not None and file_targets.files == (action.target,)
                        else None
                    )
                    if observed is not None:
                        decision["baseline_action"] = json.dumps(observed)
                    decision["authorization"] = json.dumps(self._authorization(context, observed, "auto", "approved"))
                self._decisions.append(decision)
                with approved_targets(file_targets):
                    await call_next()
                return None

        # Auto-approve reads of session-owned compaction archives (spilled
        # tool records, superseded LAST_WORDS notes): the agent is reading
        # back content chrys itself archived from the conversation, so the
        # dialog would gate nothing — even under a ``require`` rule or a
        # sensitive-looking archived tool name in the filename.
        if tool_kind == KIND_FILESYSTEM_READ and tmp_review is None and self._session_archive_read_roots:
            raw = context.arguments
            file_path = raw.get("path", "") if isinstance(raw, dict) else ""
            if (
                isinstance(file_path, str)
                and file_path
                and _is_session_archive_read_path(
                    file_path,
                    self._session_archive_read_roots,
                    base_cwd=self._workspace_cwd,
                )
            ):
                validity.require_valid()
                self._decisions.append(
                    _decision(
                        request_id="",
                        tool_name=context.function.name,
                        status="auto_approved",
                        call_id=call_id,
                        tool_order=tool_order,
                    )
                )
                await call_next()
                return None

        # BYPASS — silently auto-approve without ever publishing a request.
        if mode == ApprovalMode.BYPASS:
            validity.require_valid()
            self._decisions.append(
                _decision(
                    request_id="",
                    tool_name=context.function.name,
                    status="bypass_approved",
                    call_id=call_id,
                    tool_order=tool_order,
                )
            )
            with approved_targets(file_targets) if file_targets is not None else contextlib.nullcontext():
                await call_next()
            return None

        binding = (
            self._reuse
            if tmp_review is None and not external_write and self._reuse is not None and self._reuse.supports(context)
            else None
        )
        reuse: PreparedReuse | None = None
        if binding is not None:
            validity.require_valid()
            reusable = (
                not human_only
                and shell_review is None
                and not (sensitive_filesystem_read or sensitive_filesystem_write)
            )
            reuse = await asyncio.to_thread(binding.prepare, context, reusable=reusable, targets=file_targets)
            validity.require_valid()
            if reuse.grant_ids or reuse.baseline_ids:
                decision = _decision(
                    request_id="",
                    tool_name=context.function.name,
                    status="baseline_approved" if reuse.baseline_ids else "reuse_approved",
                    call_id=call_id,
                    tool_order=tool_order,
                )
                if reuse.baseline_ids:
                    decision["baseline_ids"] = json.dumps(reuse.baseline_ids)
                    decision["baseline_action"] = json.dumps(reuse.observation)
                    decision["authorization"] = json.dumps(
                        self._authorization(context, reuse.observation, "baseline", "approved")
                    )
                else:
                    decision["grant_ids"] = json.dumps(reuse.grant_ids)
                self._decisions.append(decision)
                with approved_targets(reuse.targets):
                    await call_next()
                return None

        # The error of a write that cannot succeed tells what is in the file, so it goes back unasked
        # only where the agent may read that file without asking.
        targets = reuse.targets if reuse is not None else file_targets
        if (
            fs_writer is not None
            and tool_name == "write_file"
            and parsed_args.get("overwrite")
            and tmp_review is None
            and targets is not None
            and targets.files
        ):
            source = await _overwrite_source(targets.files[0])
            validity.require_valid()
            if source is None:
                context.result = tool_error("write_failed", "could not verify the contents for overwrite approval.")
                return None
            targets = replace(targets, overwrite_source=source)
        request_args = parsed_args
        file_referent = None
        if file_targets is not None and file_targets.session_tmp is not None:
            request_args = {**parsed_args, "path": str(file_targets.session_tmp.path)}
        elif external_write and file_targets is not None and file_targets.files:
            target = file_targets.files[0]
            request_args = {**parsed_args, "path": target.path}
            file_referent = target.referent

        writer = None
        if (
            tmp_review is None
            and not human_only
            and not sensitive_filesystem_write
            and self._tool_kinds.get("read_file") == KIND_FILESYSTEM_READ
            and not self._policy.should_require_approval("read_file", KIND_FILESYSTEM_READ)
        ):
            writer = fs_writer

        request_id = uuid4().hex[:_SHORT_ID_LEN]
        decision = _decision(
            request_id=request_id,
            tool_name=context.function.name,
            status="approval_pending",
            call_id=call_id,
            tool_order=tool_order,
        )
        if tmp_review is not None:
            decision["scope"] = "session_tmp"
        if reuse is not None and reuse.observation is not None:
            decision["baseline_action"] = json.dumps(reuse.observation)
        authorization = (
            self._authorization(context, reuse.observation if reuse else None, "unknown", "pending")
            if self._reuse is not None and tool_name in BASELINE_TOOLS
            else None
        )
        # Keep this dict in _decisions and mutate it after the approval
        # response so list order stays tied to invocation order, not response
        # arrival order.
        if refresh is None:
            self._decisions.append(decision)
        else:
            # Two previews share one tool invocation and one history / learning record.
            refresh.decision.clear()
            refresh.decision.update(decision)
            decision = refresh.decision

        attempt = ApprovalAttempt(validity=validity, decision_record=decision)
        if isinstance(context.metadata, dict):
            context.metadata[_APPROVAL_ATTEMPT_KEY] = attempt

        def _record_judge_audit(verdict: JudgeVerdict) -> None:
            attempt.record_judge_audit(verdict.audit)

        judge_task: asyncio.Task[None] | None = None
        ended_by: BaseException | None = None
        try:
            validity.require_valid()
            correlation: OneShotCorrelation[ApprovalResponse] | None = None

            def _accept_human(event: ApprovalResponse) -> bool:
                accepted = (
                    attempt.try_accept_no_preview(event)
                    if event.no_preview and writer is not None
                    else attempt.try_accept_decision(event, by_user=True)
                )
                if accepted:
                    return True
                if attempt.is_expired and correlation is not None and not correlation.future.done():
                    correlation.future.cancel()
                return False

            # Subscribe BEFORE publishing (a frontend may answer synchronously)
            # and hold the subscription until the decision is in, whatever
            # interrupts the wait.
            correlation = OneShotCorrelation(self._bus, ApprovalResponse, request_id=request_id, accept=_accept_human)
            async with correlation:
                future = correlation.future
                try:
                    judging = (
                        mode is ApprovalMode.AUTO
                        and self._approval_judge is not None
                        and not dev_sub_agent_review
                        and not human_only
                    )
                    if judging:
                        # Frontends may synchronously block auto-fulfilment while handling
                        # ApprovalRequest, so install the shared arbitration subscription
                        # before publishing the request.
                        await self._ensure_auto_fulfill_block_subscription()

                    approval_trace = ApprovalTrace.open(context.metadata)
                    attempt.attach_trace(approval_trace)

                    if not attempt.try_start_publish():
                        validity.require_valid()
                        raise asyncio.CancelledError("approval attempt no longer pending")

                    await self._bus.publish(
                        ApprovalRequest(
                            origin=self._publisher.origin if self._publisher is not None else None,
                            request_id=request_id,
                            call_id=call_id,
                            tool_name=tool_name,
                            tool_kind=tool_kind,
                            args=request_args,
                            file_referent=file_referent,
                            human_only=human_only,
                            # intent_summary stays empty: the middleware has no real intent
                            # to report, and a fabricated "Execute {tool_name}" placeholder
                            # would win over the informative title fallbacks downstream
                            # (the ACP server titles shell calls by their command).
                            session_id=self._session_id,
                            caller_name=self._caller_name,
                            user_message=self._user_message,
                            workspace_roots=list(self._workspace_roots),
                            workspace_cwd=self._workspace_cwd or "",
                            judging=judging,
                            may_fail_unasked=writer is not None,
                            reuse_offer=reuse.candidate.offer() if reuse is not None and reuse.candidate else None,
                        )
                    )
                    validity.require_valid()

                    # Commit the request marker before the model review starts.
                    if approval_trace is not None:
                        await approval_trace.requested(
                            tool_name=tool_name,
                            approval_mode=mode.value,
                            approval_level=_approval_level(
                                policy=policy_requires_approval,
                                external_write=external_write,
                                dev_sub_agent_review=dev_sub_agent_review,
                                sensitive=(
                                    shell_review is ShellReviewReason.SENSITIVE_TARGET
                                    or sensitive_filesystem_read
                                    or sensitive_filesystem_write
                                ),
                                shell_review=shell_review,
                            ),
                        )
                        validity.require_valid()

                    if judging:
                        # The judge's model call is a side call of this session: rebind
                        # the ambient trajectory actor so its exchange is attributed to
                        # the judge, never to the main agent.
                        with side_call_scope(ActorRole.APPROVAL_JUDGE):
                            judge_task = asyncio.create_task(
                                self._approval_arbiter.judge(
                                    origin=self._publisher.origin if self._publisher is not None else None,
                                    request_id=request_id,
                                    judge=self._approval_judge,
                                    judge_input=ApprovalJudgeInput(
                                        user_message=self._turn_context.user_message,
                                        user_messages=self._turn_context.user_messages,
                                        tool_name=tool_name,
                                        tool_kind=tool_kind,
                                        args=(
                                            {"path": request_args["path"]}
                                            if tmp_review and tmp_review["sensitive"]
                                            else request_args
                                        ),
                                        session_tmp=tmp_review,
                                        workspace_roots=list(self._workspace_roots),
                                    ),
                                    decision_future=future,
                                    approved_value=ApprovalResponse(
                                        request_id=request_id,
                                        approved=True,
                                        outcome="judge",
                                        session_id=self._session_id,
                                    ),
                                    log_dir=self._approval_log_dir,
                                    on_verdict=_record_judge_audit,
                                    attempt=attempt,
                                    evidence=evidence,
                                )
                            )

                    response = await await_approval_with_hooks(
                        future=future,
                        judge_task=judge_task,
                        manager=self._hook_manager,
                        session_id=self._session_id,
                        profile_name=self._profile_name,
                        workspace_cwd=self._workspace_cwd or "",
                        caller_name=self._caller_name,
                        request_id=request_id,
                        tool_name=tool_name,
                        tool_kind=tool_kind,
                        call_id=call_id,
                        args=parsed_args,
                        target_operation_id=approval_trace.request_id if approval_trace is not None else None,
                        origin=publisher.origin if publisher is not None else None,
                        attempt=attempt,
                    )
                finally:
                    # Synchronously bar any new review publish or judge decision
                    # before cancelling and draining the judge task, while leaving
                    # trace finalization until after drain so owner-only judge
                    # audit is never dropped.
                    attempt.expire()
                    if judge_task is not None and not judge_task.done():
                        judge_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError, Exception):
                            await judge_task

            validity.require_valid()
            if attempt.no_preview and writer is not None:
                # Nobody decided, so the decision stays pending (unrecorded) and the tool is not run:
                # it only says, for the confirmed targets, which error it would end in.
                with approved_targets(targets):
                    failure = await run_abandonable(
                        "icode-write-check",
                        contextvars.copy_context().run,
                        writer.failure_without_writing,
                        context.function,
                        parsed_args,
                    )
                validity.require_valid()
                attempt.finalize_no_preview()
                context.result = failure or tool_error(
                    "not_previewed", "the changes could not be previewed, so nothing was written. Try again."
                )
                return None
            if not attempt.decided:
                raise asyncio.CancelledError("approval attempt was not validly decided")

            # A frontend event can also close an unanswered wait. It denies this
            # call without supplying a preference or permission to remember.
            approved = response.approved and not attempt.unanswered
            remember_choice = response.remember_choice if approved and response.outcome == "user" else ""
            reason = response.reason.strip()
            modified_args = None if attempt.unanswered else response.modified_args
            attempt.set_resolution_details(reason=reason, arguments_modified=bool(modified_args))
            if modified_args:
                decision["arguments_modified"] = "true"
            if (
                response.outcome == "user"
                and response.previewed_overwrite is not None
                and targets is not None
                and targets.overwrite_source is not None
            ):
                # A save can land between requesting approval and building the local diff.
                # Pin both the confirmation check and the locked write to what the user saw.
                source = response.previewed_overwrite
                targets = replace(targets, overwrite_source=source)
                if authorization is not None and (action := authorization["proposed_action"]) is not None:
                    operation = "file.create" if source.digest is None else "file.overwrite"
                    if action["operation"] != operation:
                        action = {**action, "operation": operation}
                        action.pop("baseline_scope", None)
                        authorization["proposed_action"] = action
                        decision["baseline_action"] = json.dumps(action)
            if authorization is not None:
                authorization.update(
                    decision_source=response.outcome,
                    decision="interrupted" if attempt.unanswered else "approved" if approved else "rejected",
                    arguments_modified=bool(modified_args),
                    approved_action=authorization["proposed_action"] if approved else None,
                )
                if modified_args and approved and binding is not None:
                    accepted = {**parsed_args, **modified_args}
                    action = binding.action(context, arguments=accepted)
                    authorization.update(
                        approved_action=binding.observation(action) if action else None,
                        proposed_args_sha256=_args_digest(parsed_args),
                        approved_args_sha256=_args_digest(accepted),
                    )
                decision["authorization"] = json.dumps(authorization)

            if approved:
                if targets is not None and targets.files and targets.overwrite_source is not None:
                    current = await _overwrite_source(targets.files[0])
                    validity.require_valid()
                    if current != targets.overwrite_source:
                        attempt.finalize_blocked("write_target_changed")
                        # Keep the stale approval in the trace only. It cannot authorize this content.
                        decision["status"] = "approval_expired"
                        decision.pop("authorization", None)
                        decision.pop("baseline_action", None)
                        if current is not None and refresh is None and not modified_args and response.outcome == "user":
                            return _OverwriteRefresh(targets, decision)
                        context.result = tool_error(
                            "write_target_changed", "file content changed; request approval again."
                        )
                        return None
                if modified_args:
                    context.arguments = {**parsed_args, **modified_args}
                    if delegation is not None and not delegation.matches(context.arguments):
                        attempt.finalize_blocked("post_approval_hook_blocked")
                        decision["status"] = "hook_rewrite_rejected"
                        self.refuse(
                            context,
                            "Error: Only the subagent prompt may be edited. Provide a nonblank task.",
                            source="approval_invalidated",
                        )
                        return None
                    if fs_writer is not None and context.arguments.get("path") == request_args.get("path"):
                        context.arguments["path"] = parsed_args.get("path")
                    approved_edit_snapshot = json.dumps(context.arguments, sort_keys=True, default=str)
                    if not attempt.try_start_hook("modified_args"):
                        validity.require_valid()
                        raise asyncio.CancelledError("approval attempt cannot start modified-args hook")
                    # Re-dispatch ``before_tool_call`` hooks with the edited args.
                    # ``ToolEventMiddleware`` already fired hooks once with the
                    # original args before approval ran; without this second pass,
                    # a hook that gates on ``args.prompt`` would approve one prompt
                    # and let the user's edited prompt execute unchecked.
                    hook_blocked = await apply_before_tool_hooks(
                        manager=self._hook_manager,
                        context=context,
                        session_id=self._session_id,
                        profile_name=self._profile_name,
                        tool_name=tool_name,
                        kind=tool_kind,
                        call_id=call_id,
                        args=context.arguments,
                        workspace_cwd=self._workspace_cwd or "",
                        # Same target as the first dispatch: a hook that gates the
                        # edited arguments belongs to the tool it can still block,
                        # not to the exchange the call came in on.
                        target_operation_id=tool_operation_id(context.metadata),
                        origin=publisher.origin if publisher is not None else None,
                        extension_hooks=self._extension_hooks,
                    )
                    validity.require_valid()
                    # A post-confirmation Hook mutation invalidates the human's
                    # argument approval. Finalize the upstream attempt as blocked
                    # before publishing any edited arguments or committing execution.
                    final_args = context.arguments if isinstance(context.arguments, dict) else modified_args
                    if (
                        not hook_blocked
                        and (delegation is not None or (self._prejudge.mode == "enforce" and tool_kind == KIND_SHELL))
                        and json.dumps(final_args, sort_keys=True, default=str) != approved_edit_snapshot
                    ):
                        attempt.finalize_blocked("post_approval_hook_blocked")
                        decision["status"] = "hook_rewrite_rejected"
                        decision.pop("modified_args", None)
                        context.metadata[_APPROVAL_REJECTED_KEY] = True
                        context.metadata[_REJECTION_SOURCE_KEY] = "approval_invalidated"
                        context.metadata[_REJECTION_MESSAGE_KEY] = "Tool arguments changed after approval."
                        context.result = "Error: Tool arguments changed after approval; submit a new approval request."
                        return None
                    context.metadata[_APPROVAL_MODIFIED_ARGS_KEY] = final_args
                    if call_id and isinstance(final_args, dict):
                        if publisher is None:
                            raise ValueError("Cannot route an unbound approval callback")
                        if not attempt.can_publish_args_updated():
                            validity.require_valid()
                            raise asyncio.CancelledError("approval attempt cannot publish args update")
                        await publisher.publish(
                            InvocationToolCallArgsUpdated(
                                origin=publisher.origin,
                                agent_name=self._caller_name,
                                tool_name=tool_name,
                                tool_kind=tool_kind,
                                call_id=call_id,
                                args=final_args,
                                session_id=self._session_id,
                            )
                        )
                        validity.require_valid()
                    try:
                        decision["modified_args"] = json.dumps(final_args, ensure_ascii=False)
                    except TypeError:
                        decision["modified_args"] = json.dumps(modified_args, ensure_ascii=False, default=str)
                    if hook_blocked:
                        validity.require_valid()
                        # Hook intercepted the edited args. ``apply_before_tool_hooks``
                        # already set ``context.result`` and ``_APPROVAL_REJECTED_KEY``;
                        # finalize the trace as approved-but-blocked and skip ``call_next``.
                        attempt.finalize_blocked("post_approval_hook_blocked")
                        return None
                    if fs_writer is not None:
                        if final_args.get("path") != parsed_args.get("path"):
                            context.result = tool_error(
                                "write_target_changed", "the write path changed; request approval again."
                            )
                            attempt.finalize_blocked("write_target_changed")
                            return None
                    elif binding is not None:
                        # An edit is approved once, for where the edited shell call acts now.
                        targets = await asyncio.to_thread(binding.targets, context)
                        validity.require_valid()
                elif remember_choice and binding is not None and reuse is not None and reuse.candidate is not None:
                    # Linearization point: verify validity and claim the remember
                    # permit synchronously, then create and register the write
                    # task with no ``await`` in between.
                    if not attempt.try_commit_remember():
                        validity.require_valid()
                        raise asyncio.CancelledError("approval attempt cannot commit remember grant")
                    write_task = asyncio.create_task(
                        self._remember(binding, reuse.candidate, remember_choice, validity=validity)
                    )
                    if pass_binding is not None and pass_binding.commit_tasks is not None:
                        pass_binding.track_commit_task(write_task)
                    else:
                        self._fallback_commit_tasks.track(write_task)
                    # Shield lets an already-accepted write finish off-thread
                    # (drained at pass exit) while delivering cancel immediately
                    # to this call so the tool never launches after invalidation.
                    await asyncio.shield(write_task)
                    validity.require_valid()

                has_hook_commit_gate = isinstance(context.metadata, dict) and _HOOK_OPERATION_KEY in context.metadata
                if not has_hook_commit_gate:
                    # Standalone middleware chain without HookCommitMiddleware:
                    # commit execution synchronously right before call_next.
                    if (
                        await prepare_and_commit_tool_execution(
                            context, validity=validity, require_hook_operation=False
                        )
                        is not None
                    ):
                        return None
                else:
                    validity.require_valid()
                with approved_targets(targets):
                    await call_next()
            else:
                validity.require_valid()
                attempt.finalize_denied()
                # Return error result — LLM sees rejection and can respond naturally.
                # Set metadata flag so ToolEventMiddleware can detect rejection
                # without string matching (decoupled from the user-facing message).
                context.metadata[_APPROVAL_REJECTED_KEY] = True
                if attempt.unanswered:
                    message = reason or "Approval request ended without a decision."
                    context.metadata[_REJECTION_SOURCE_KEY] = "approval_unanswered"
                    context.metadata[_REJECTION_MESSAGE_KEY] = message
                    context.result = f"Error: {message}"
                    return None
                message = "Tool execution was rejected by user."
                if reason:
                    message = f"{message} User reason: {reason}"
                context.metadata[_REJECTION_SOURCE_KEY] = "user"
                context.metadata[_REJECTION_MESSAGE_KEY] = message
                context.result = "Error: Tool execution was rejected by user."
                if reason:
                    context.result = f"{context.result}\nUser reason: {reason}"
        except BaseException as exc:
            ended_by = exc
            raise
        finally:
            if isinstance(context.metadata, dict):
                context.metadata.pop(_APPROVAL_ATTEMPT_KEY, None)
            attempt.finalize_expired()
            if attempt.try_claim_cancel_publish():
                await self._publish_abandoned(
                    request_id,
                    ended_by=ended_by if ended_by is not None else asyncio.CancelledError(),
                )
            attempt.close()

    async def _remember(
        self,
        binding: ApprovalReuseBinding,
        candidate: Candidate,
        choice: ReuseChoice,
        *,
        validity: ExecutionValidity = ALWAYS_VALID,
    ) -> None:
        """Save the grant for the request the person saw; a failure still allows this call."""
        if await asyncio.to_thread(binding.service.remember, candidate, choice):
            return
        if not validity.is_valid:
            _log.debug("Remembered approval grant write failed after execution invalidated")
            return
        await self._bus.publish(
            Warning(
                session_id=self._session_id,
                code="approval_reuse_save_failed",
                message=_REMEMBER_FAILED.fallback,
                display_message=_REMEMBER_FAILED.bind(),
            )
        )

    async def _publish_abandoned(self, request_id: str, *, ended_by: BaseException) -> None:
        """Retract an unanswered request, even when another cancel lands meanwhile.

        That cancel is absorbed only when a cancel already ended the wait, which
        the caller re-raises; after a failure it propagates instead, so the
        failure never swallows an interrupt.
        """
        retract = asyncio.create_task(
            self._bus.publish(ApprovalCancelled(request_id=request_id, session_id=self._session_id))
        )
        try:
            await finish_close(retract)
        except asyncio.CancelledError:
            if not isinstance(ended_by, asyncio.CancelledError):
                raise

    async def _ensure_auto_fulfill_block_subscription(self) -> None:
        """Subscribe once to frontend blocks for judge auto-fulfilment."""
        await self._approval_arbiter.ensure_subscription()

    async def close(self) -> None:
        """Drain any pending remember writes and release EventBus subscriptions."""
        await self._close_once()

    async def _close_owned(self) -> None:
        errors: list[BaseException] = []
        try:
            self._guard_calls.close()
        except BaseException as exc:
            errors.append(exc)
        groups = [self._fallback_commit_tasks]
        if self._pass_binding is not None and self._pass_binding.commit_tasks is not None:
            groups.insert(0, self._pass_binding.commit_tasks)
        for group in groups:
            try:
                await group.drain()
            except BaseException as exc:
                errors.append(exc)
        try:
            await self._approval_arbiter.close()
        except BaseException as exc:
            errors.append(exc)
        if len(errors) == 1:
            raise errors[0]
        if errors:
            raise BaseExceptionGroup("Approval cleanup failed", errors)

    def prepare_workspace_activation(self) -> Callable[[], None]:
        """Prepare the frontend's workspace handoff without changing the running session."""
        return self._guard_calls.prepare_workspace_activation()

    def end_turn(self) -> None:
        """Revoke temporary access when the logical turn ends, without clearing its decisions."""
        self._guard_calls.end_turn()

    def drain_decisions(self) -> list[dict[str, str]]:
        """Return and clear collected approval decisions."""
        decisions = list(self._decisions)
        self._decisions.clear()
        return decisions

    def snapshot_retry_state(self) -> ApprovalRetrySnapshot:
        """Capture completed decisions that must survive a later retry."""
        return ApprovalRetrySnapshot(
            tuple(dict(decision) for decision in self._decisions),
            self._guidance_turn,
            tuple(self._guidance_refs),
            tuple(self._turn_context.user_messages),
        )

    def restore_retry_state(self, snapshot: ApprovalRetrySnapshot) -> None:
        """Drop failed-attempt decisions while preserving the prior baseline."""
        self._decisions = [dict(decision) for decision in snapshot.decisions]
        if self._guidance_turn == snapshot.guidance_turn:
            self._guidance_refs[:] = snapshot.guidance_refs
            self._turn_context.replace(list(snapshot.user_messages))

    def reset(self) -> None:
        """Clear per-run state; defensively expire any grants from a prior turn."""
        self.end_turn()
        self._decisions.clear()
        # Keep the EventBus subscription alive across runs; close() owns resource teardown.
        self._approval_arbiter.clear()
        self._turn_context.reset()
