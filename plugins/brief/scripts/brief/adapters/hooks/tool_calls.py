"""Stage tool fingerprints, confirm final results and maintain before the next request."""

# ruff: noqa: TID252 - iCode assigns the installed package a dynamic name.

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from chrys.extensions import ObservedResult, ToolCall, ToolResult
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.platform.paths import resolve_workspace_path
from chrys.foundation.tool_result_metadata import result_text_exit_code
from chrys.orchestration.invoker.origin import current_invocation_origin

from ...implementation.evidence.actions import classify_shell, split_trailing_check
from ...implementation.evidence.observation import ToolObservation
from ..session.scope import is_non_main_invocation
from ..session.tool_session import tool_session

if TYPE_CHECKING:
    from ..session.comparison import MatchedResult
    from ..session.information import InformationInput

logger = logging.getLogger(__name__)

EVIDENCE_KINDS = frozenset({"filesystem.read", "filesystem.write", "search", "shell"})
# Shells the native shell tool launches with -o pipefail. iCode keeps this list
# private (chrys.service.tools.builtins.shell); a test fails if the two differ.
PIPEFAIL_SHELLS = frozenset({"bash", "zsh", "git_bash"})


def is_brief_call(call: ToolCall, extension_id: str = "brief") -> bool:
    """Managed tool kinds are host-generated. Only the target binding identifies our calls."""
    if call.context.binding_id is not None:
        return call.target_binding_id == call.context.binding_id
    return call.target_binding_id is None and call.kind == f"extension.{extension_id}"


def record_tool_result(
    information: InformationInput, call: ToolCall, result: ToolResult, origin: InvocationOrigin | None
) -> None:
    """Retain only the identity and fingerprints until all result filters have run."""
    origin = information.check_origin(origin, call.context)
    if result.rejected:
        disposition = "rejected_not_executed"
    elif is_brief_call(call, information.extension_id):
        disposition = "brief_feedback_not_repository_evidence"
    elif call.kind not in EVIDENCE_KINDS:
        disposition = "unmapped_tool_kind"
    else:
        disposition = "repository_observation"
    suffix = result_text_exit_code(result.text) if call.kind == "shell" else None
    information.comparison.remember(origin.invocation_id, call, result, disposition, suffix)


def _integrity(event: ObservedResult, matched: MatchedResult) -> str:
    if event.status not in ("success", "failed"):
        return event.status
    if matched.arguments is None:
        return "execution_unconfirmed"
    if event.withheld:
        return "withheld"
    if event.truncated:
        return "truncated"
    if matched.original is None:
        return "replaced"
    return "complete"


def _change_only(kind: str, arguments: dict, *, failed: bool) -> dict | None:
    """Only retain write information for an executed call with unavailable output."""
    if kind == "filesystem.write" and not failed:
        return arguments
    if kind != "shell":
        return None
    for key in ("command", "cmd", "script"):
        command = arguments.get(key)
        if isinstance(command, str):
            if split_trailing_check(command, succeeded=False) or (not failed and classify_shell(command) == "change"):
                return arguments
            break
    return None


async def confirm_tool_result(event: ObservedResult) -> None:
    """Only matched, dispatched main-turn results may enter the evidence queue."""
    if event.context.invocation_type != "turn":
        return
    origin = current_invocation_origin.get()
    if origin is None or origin.invocation_id != event.context.invocation_id:
        return
    information = tool_session(event.context).information
    information.check_origin(origin, event.context)
    matched = information.comparison.observe(event)
    if matched is None:
        return
    hook = matched.hook
    fields = hook.fields
    kind = fields["kind"]
    disposition = fields["hook_disposition"]
    integrity = _integrity(event, matched)
    arguments = matched.arguments or {}
    # Never infer a status from a partial or redacted suffix.
    code = event.exit_code if kind == "shell" else None
    source = "not_provided"
    if code is not None:
        source = "on_tool_result"
    elif integrity == "complete" and fields["hook_exit_code"] is not None:
        code = fields["hook_exit_code"]
        source = "result_text_suffix"
    failed = fields["hook_status"] == "failed" or event.status != "success" or code not in (None, 0)
    evidence_args = None
    if disposition == "repository_observation":
        if integrity == "complete":
            evidence_args = arguments
        else:
            if integrity in ("withheld", "truncated", "replaced"):
                evidence_args = _change_only(kind, arguments, failed=failed)
            disposition = "change_only" if evidence_args is not None else integrity + "_not_evidence"
    requested = arguments.get("workdir") if kind == "shell" else None
    cwd = (
        resolve_workspace_path(requested, base_cwd=event.context.cwd)
        if isinstance(requested, str) and requested
        else str(event.context.cwd)
    )
    shell_pipefail = kind == "shell" and event.call.name in PIPEFAIL_SHELLS
    text = matched.original if integrity == "complete" else ""
    information.record(
        "after_tool",
        origin,
        confirmed_by="on_tool_result",
        execution_id=event.call.execution_id,
        event_id=event.event_id,
        integrity=integrity,
        truncated=event.truncated,
        withheld=event.withheld,
        context=information.context_facts(event.context),
        tool={"name": event.call.name, "kind": kind, "call_id": fields["hook_call_id"], "arguments": arguments},
        result={
            "text": text,
            "failed": failed,
            "rejected": event.status == "rejected",
            "duration_ms": hook.duration_ms,
        },
        working_dir=cwd,
        working_dir_source="shell.workdir_resolved" if isinstance(requested, str) and requested else "context.cwd",
        exit_code=code,
        shell_pipefail=shell_pipefail,
        exit_code_source=source,
        evidence_eligible=evidence_args is not None,
        disposition=disposition,
    )
    if (
        disposition == "brief_feedback_not_repository_evidence"
        and event.call.name == "inspect_brief"
        and integrity == "complete"
        and not failed
        and text.strip()
        and isinstance(arguments.get("refs"), list)
    ):
        information.gate.confirm_inspection(arguments["refs"])
    if evidence_args is None:
        return
    information.gate.observe(
        ToolObservation(
            tool_name=event.call.name,
            tool_kind=kind,
            arguments=evidence_args,
            change_only=disposition == "change_only",
            result=text,
            failed=failed,
            exit_code=code if integrity == "complete" or failed else None,
            shell_pipefail=shell_pipefail,
            working_dir=cwd,
            phase="icode",
            invocation_id=origin.invocation_id,
            tool_call_id=fields["hook_call_id"],
        )
    )
    information.maintenance_invocation = origin.invocation_id


async def observe_execution(call: ToolCall, result: ToolResult) -> None:
    if is_non_main_invocation():
        return
    try:
        record_tool_result(tool_session(call.context).information, call, result, current_invocation_origin.get())
    except Exception as exc:
        # Observation must never hide the host's actual tool result.
        logger.warning(
            "Brief evidence capture failed (%s); original result retained",
            type(exc).__name__,
        )


async def deliver_after_execution(call: ToolCall, result: ToolResult) -> str | None:
    if is_non_main_invocation() or result.rejected:
        return None
    try:
        delivery = tool_session(call.context).delivery
        result_id = delivery.tool_identity.calls.pop(call.call_id, None)
        if result_id is None:
            return None
        return await delivery.tool_result(result.text, result_id=result_id)
    except Exception as exc:
        # A failed delivery never hides the original result or acknowledges the Brief.
        logger.warning(
            "Brief tool delivery failed (%s); Brief remains pending",
            type(exc).__name__,
        )
        return None
