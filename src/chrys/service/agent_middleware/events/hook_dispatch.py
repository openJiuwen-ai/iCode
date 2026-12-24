# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Hook helpers for tool middleware.

The hook dispatch is deliberately owned by ``ToolEventMiddleware`` and
``SubAgentEventMiddleware`` instead of a standalone ``FunctionMiddleware``.
Those event middlewares own the Chrys call id, file-lock selection, mutation
tracking, and UI tool events; running ``before_tool_call`` inside them ensures
hook-modified arguments become the single source of truth for all downstream
systems.
"""

from __future__ import annotations

import inspect
import logging
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, TypeGuard

from chrys.extensions import ToolResult
from chrys.foundation.io.result_content import (
    extract_result_attachments,
    extract_result_images,
    extract_result_text,
)
from chrys.foundation.models.approval_evidence import (
    TOOL_HOOK_EVIDENCE_KEY,
    AskUserEvidenceRecord,
    AskUserEvidenceRegistry,
)
from chrys.foundation.tool_call_context import get_tool_context, resolve_tool_call_context
from chrys.foundation.tool_invocation_order import read_tool_invocation_order
from chrys.foundation.tool_result_metadata import COMMITTED_ERROR_TEXT_KEY, HOOK_RESULT_APPLIED_KEY, tool_output_flags
from chrys.kernel.tools import SyncToolCancelledAfterCompletion
from chrys.service.agent_middleware._metadata_keys import (
    _APPROVAL_MODIFIED_ARGS_KEY,
    _APPROVAL_REJECTED_KEY,
    _BEFORE_TOOL_CONTEXT_KEY,
    _CALL_ID_KEY,
    _HOOK_CONFIRMATION_KEY,
    _HOOK_OPERATION_KEY,
    _HOST_ASK_USER_EVIDENCE_KEY,
    _REJECTION_MESSAGE_KEY,
    _REJECTION_SOURCE_KEY,
    _TOOL_INVOCATION_ORDER_KEY,
)
from chrys.service.agent_middleware.events.result_persistence import (
    clear_error_details,
    result_status_metadata,
    write_result_carriage,
)
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.manager import check_operation
from chrys.service.hooks.operation import HookOperation
from chrys.service.hooks.schema import HookDecision
from chrys.service.tools.result_metadata import INVALID_TOOL_OUTPUT_KEY
from chrys.service.tools.spill import commit_deferred_spills

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.kernel.middleware import FunctionInvocationContext
    from chrys.service.agent_middleware.events.extension_hooks import ExtensionToolHooks
    from chrys.service.hooks.manager import HookManager
    from chrys.service.tools.spill import DeferredSpill


def _target_binding_id(context: FunctionInvocationContext) -> str | None:
    """The managed binding the called tool belongs to, from its tool context; None for native tools."""
    target = (get_tool_context(context.function) or {}).get("plugin_binding")
    return target if isinstance(target, str) else None


def is_mutable_tool_args(value: object) -> TypeGuard[dict[str, Any]]:
    """Narrow validated tool argument dictionaries."""
    return isinstance(value, dict)


def tool_may_have_run(context: FunctionInvocationContext) -> bool:
    """Whether the call's tool body may have started: the commit step took its operation, or it has none.

    The commit step is the last one before the tool runs, so an operation that
    is still pending or was invalidated proves the tool never started.
    """
    metadata = context.metadata if isinstance(context.metadata, dict) else None
    operation = metadata.get(_HOOK_OPERATION_KEY) if metadata is not None else None
    return not isinstance(operation, HookOperation) or operation.state == "committed"


async def apply_before_tool_hooks(
    *,
    manager: HookManager | None,
    context: FunctionInvocationContext,
    session_id: str | None,
    profile_name: str,
    tool_name: str,
    kind: str,
    call_id: str,
    args: dict[str, Any],
    workspace_cwd: str,
    target_operation_id: str | None = None,
    origin: InvocationOrigin | None = None,
    extension_hooks: ExtensionToolHooks | None = None,
) -> bool:
    """Check the call's current arguments with ``before_tool_call`` hooks; True when it must not run.

    The first check of a call makes its ``HookOperation`` (kept in its
    metadata for the commit middleware); a later one (an approval edit)
    makes a new version of the same operation and checks it from the first
    hook. Every call is checked this way, hooks configured or not. On a pass
    ``context.arguments`` becomes the version the hooks checked. When the
    call must not run, ``context.result`` says why, and the caller should
    still publish the normal tool start/result events with the current
    arguments so the UI and persisted history reflect the denied call.
    The extensions' before hooks (*extension_hooks*) check each version
    first, so the external hooks check what they leave.
    On a pass, the hooks' ``extra_context`` for the checked version is kept
    in the call's metadata, for :func:`before_tool_context` to deliver with
    the result; each check replaces what an earlier one kept.
    *origin* is the invoking call, given to the payload as ``origin`` for every event. The
    ``HookOperation`` keeps it only for a sub-agent, which is what its field has always
    meant (a confirmation names the sub-agent its tool call belongs to, or None for the
    main agent); widening that would change an existing field's meaning.
    """
    metadata = context.metadata if isinstance(context.metadata, dict) else None
    if metadata is not None:
        metadata.pop(_BEFORE_TOOL_CONTEXT_KEY, None)
    existing = metadata.get(_HOOK_OPERATION_KEY) if metadata is not None else None
    if isinstance(existing, HookOperation):
        operation = existing
        operation.replace_arguments(args)
    else:
        operation = HookOperation(
            subject="tool",
            session_id=session_id,
            origin=origin if origin is not None and origin.kind != "turn" else None,
            caller_name=profile_name,
            tool_name=tool_name,
            tool_kind=kind,
            arguments=args,
        )
        if metadata is not None:
            metadata[_HOOK_OPERATION_KEY] = operation

    if extension_hooks is not None and extension_hooks.before:
        denial = await extension_hooks.check_call(
            operation, name=tool_name, kind=kind, call_id=call_id, target_binding_id=_target_binding_id(context)
        )
        if denial is not None:
            reject_tool_call(context, denial)
            return True

    decision = await check_operation(
        manager,
        HookEvent.BEFORE_TOOL_CALL,
        operation,
        lambda: _build_payload(
            session_id=session_id,
            profile_name=profile_name,
            tool_name=tool_name,
            kind=kind,
            call_id=call_id,
            args=operation.arguments(),
            workspace_cwd=workspace_cwd,
            origin=origin,
        ),
        target_operation_id=target_operation_id,
        origin=origin,
    )
    if decision.blocked or decision.invalidated:
        if decision.blocked:
            message = decision.block_reason or "Tool execution was blocked by hook."
        else:
            message = f"Tool call was dropped before it ran ({operation.end_reason or 'invalidated'})."
        reject_tool_call(context, message, confirmation=decision.confirmation or "")
        return True

    # Only a version the hooks changed is handed back: the call's own arguments, when they are
    # the checked version, keep their objects (a copy of an object without a stable text form
    # would no longer match).
    if is_mutable_tool_args(context.arguments) and not operation.matches(context.arguments):
        checked = operation.arguments()
        context.arguments.clear()
        context.arguments.update(checked)
    if metadata is not None and decision.extra_context:
        metadata[_BEFORE_TOOL_CONTEXT_KEY] = list(decision.extra_context)
    return False


def before_tool_context(context: FunctionInvocationContext) -> list[str]:
    """The ``extra_context`` ``before_tool_call`` hooks returned for the version of the call that ran.

    Empty for a call that was rejected: it never ran, so there is no result to
    attach a note to, and the model already reads the rejection reason.
    """
    metadata = context.metadata if isinstance(context.metadata, dict) else None
    if metadata is None or metadata.get(_APPROVAL_REJECTED_KEY, False):
        return []
    kept = metadata.get(_BEFORE_TOOL_CONTEXT_KEY)
    return [text for text in kept if isinstance(text, str) and text] if isinstance(kept, list) else []


def reject_tool_call(context: FunctionInvocationContext, message: str, *, confirmation: str = "") -> None:
    """Stop a call on the hooks' behalf: the model reads ``Error: <message>``, after-tool hooks see a hook denial."""
    if isinstance(context.metadata, dict):
        context.metadata[_APPROVAL_REJECTED_KEY] = True
        context.metadata[_REJECTION_SOURCE_KEY] = "hook"
        context.metadata[_REJECTION_MESSAGE_KEY] = message
        if confirmation:
            context.metadata[_HOOK_CONFIRMATION_KEY] = confirmation
    context.result = f"Error: {message}"


def result_hooks_installed(
    manager: HookManager | None,
    extension_hooks: ExtensionToolHooks | None,
) -> bool:
    """Whether anything may replace or redact this call's result after the tool returns."""
    if extension_hooks is not None and extension_hooks.after:
        return True
    if manager is None:
        return False
    return manager.has_hooks_for(HookEvent.AFTER_TOOL_CALL, blocking_only=True) or manager.has_hooks_for(
        HookEvent.TOOL_ERROR, blocking_only=True
    )


@dataclass(frozen=True, slots=True, kw_only=True)
class AfterToolCall:
    """Facts captured before result review. Hook rewrites must not change the execution outcome."""

    tool_name: str
    kind: str
    call_id: str
    args: dict[str, Any]
    result_text: str
    duration_ms: int
    errored: bool
    rejected: bool
    terminated: bool
    raised_text: str | None
    raised_error_kind: str | None
    target_operation_id: str | None
    origin: InvocationOrigin | None


async def fire_after_tool_hooks(
    *,
    call: AfterToolCall,
    context: FunctionInvocationContext,
    manager: HookManager | None,
    extension_hooks: ExtensionToolHooks | None,
    session_id: str | None,
    profile_name: str,
    workspace_cwd: str,
    failed: bool,
    rejection_source: str,
    hook_confirmation: str = "",
    deferred_spills: list[DeferredSpill],
    metadata: dict[str, Any],
) -> tuple[str, str, HookDecision]:
    """Review once, commit once, then notify observers of both result events."""
    result_text = call.result_text
    # A cancellation during review may persist the status, never the unreviewed output.
    invalid_notice = result_text if metadata.pop(INVALID_TOOL_OUTPUT_KEY, False) else None
    status = result_status_metadata(metadata)
    write_result_carriage(context, metadata=status, tool_context=resolve_tool_call_context(context.function, call.args))
    extension_override = await apply_after_tool_extensions(
        extension_hooks,
        context,
        tool_name=call.tool_name,
        kind=call.kind,
        call_id=call.call_id,
        args=call.args,
        result_text=result_text,
        raised_text=call.raised_text,
        failed=call.errored or failed or call.rejected,
        rejected=call.rejected,
        duration_ms=call.duration_ms,
    )
    if extension_override is not None:
        result_text = extension_override
    decision = HookDecision()
    events = []
    if manager is not None:
        if manager.has_hooks_for(HookEvent.AFTER_TOOL_CALL):
            events.append(HookEvent.AFTER_TOOL_CALL)
        if call.errored and manager.has_hooks_for(HookEvent.TOOL_ERROR):
            events.append(HookEvent.TOOL_ERROR)
    image_count = len(extract_result_images(context.result)) if call.raised_text is None else 0
    result = {
        "text": result_text,
        "duration_ms": call.duration_ms,
        "image_count": image_count,
        "error": call.errored,
        "failed": failed,
        "approval_rejected": call.rejected,
        "outcome": _tool_outcome_name(errored=call.errored, failed=failed, approval_rejected=call.rejected),
    }
    if rejection_source:
        result["rejection_source"] = rejection_source
        result["hook_denied"] = rejection_source == "hook"
        if hook_confirmation:
            # Denied through an ``ask`` that did not end in the user continuing, not an ``action: block``.
            result["hook_confirmation"] = hook_confirmation
    payload = _build_payload(
        session_id=session_id,
        profile_name=profile_name,
        tool_name=call.tool_name,
        kind=call.kind,
        call_id=call.call_id,
        args=call.args,
        workspace_cwd=workspace_cwd,
        origin=call.origin,
    )
    payload["result"] = result

    if extension_override == "" or invalid_notice is not None:
        decision.withhold_result()
        result.update(text="", image_count=0, withheld=True)
    if manager is not None:
        for event in events:
            latest = await manager.fire(
                event,
                {**payload, "result": dict(result)},
                target_operation_id=call.target_operation_id,
                origin=call.origin,
                phase="blocking",
            )
            _merge_decision(decision, latest)
            if decision.withheld:
                result.update(text="", image_count=0, withheld=True)
            elif decision.result_override is not None:
                result["text"] = decision.result_override

    cancelled = None
    if deferred_spills and call.raised_text is None and not decision.withheld and decision.result_override is None:
        original = (
            extract_result_text([i for i in context.result if i.type == "text"])
            if isinstance(context.result, list)
            else result_text
        )
        try:
            spilled = await commit_deferred_spills(deferred_spills, original)
        except SyncToolCancelledAfterCompletion as exc:
            # The file already exists. Journal the reviewed pointer before propagating cancellation.
            spilled = exc.completed_result
            cancelled = exc
        if spilled != original:
            context.result = spilled if isinstance(spilled, list) else _with_result_text(context.result, spilled)
            result_text = extract_result_text(context.result)
    card, model = finish_result_hooks(context, result_text, call.raised_text, decision, invalid_notice=invalid_notice)
    replacement = decision.result_override if decision.result_override is not None else extension_override
    if decision.withheld:
        metadata.clear()
        metadata.update(status)
    else:
        if replacement is not None and replacement != call.result_text and (failed or call.errored):
            clear_error_details(metadata)
        write_result_carriage(context, metadata=metadata)
    if cancelled is not None:
        raise cancelled
    if manager is not None:
        result["text"] = model
        for event in events:
            await manager.fire(
                event, payload, target_operation_id=call.target_operation_id, origin=call.origin, phase="nonblocking"
            )
    return card, model, decision


async def apply_after_tool_extensions(
    extension_hooks: ExtensionToolHooks | None,
    context: FunctionInvocationContext,
    *,
    tool_name: str,
    kind: str,
    call_id: str,
    args: dict[str, Any],
    result_text: str,
    raised_text: str | None,
    failed: bool,
    rejected: bool,
    duration_ms: int,
) -> str | None:
    """Apply the extension hooks and return their replacement, or None if unchanged.

    *raised_text* is what the model reads for a tool that raised (the kernel
    answers it after this middleware). Hooks may withhold that error, but
    cannot rewrite it. Otherwise they see the result's text without
    its attachments (images, audio, files), and their text replaces it,
    keeping the attachments.
    """
    if extension_hooks is None or not extension_hooks.after:
        return None
    attachments = extract_result_attachments(context.result) if raised_text is None else []
    if raised_text is not None:
        shown = raised_text
    elif attachments and isinstance(context.result, list):
        # Not the placeholders the tool card shows for them: the model reads the attachments themselves.
        shown = extract_result_text([item for item in context.result if all(item is not a for a in attachments)])
    else:
        shown = result_text
    seen = ToolResult(
        text=shown,
        failed=failed,
        rejected=rejected,
        duration_ms=duration_ms,
        image_count=len(extract_result_images(context.result)) if raised_text is None else 0,
    )
    text = await extension_hooks.review_result(
        name=tool_name,
        kind=kind,
        call_id=call_id,
        arguments=args,
        result=seen,
        target_binding_id=_target_binding_id(context),
    )
    if text is None or (text != "" and (raised_text is not None or text == shown)):
        return None
    _record_tool_hook_evidence(context, extension_override=text)
    if attachments and text:
        from chrys.kernel import Content

        context.result = [Content.from_text(text), *attachments]
    else:
        # A withheld result drops its images with the text; none comes back from a later hook.
        context.result = text
    return extract_result_text(context.result)


def _record_tool_hook_evidence(
    context: FunctionInvocationContext,
    *,
    hook_override: str | None = None,
    hook_extra_context: tuple[str, ...] = (),
    extension_override: str | None = None,
) -> None:
    """Record host-observed hook/extension result transformations without mutating tool metadata."""
    if not isinstance(context.metadata, dict):
        return
    if hook_override is not None or hook_extra_context or extension_override is not None:
        existing = context.metadata.get(TOOL_HOOK_EVIDENCE_KEY)
        evidence: dict[str, Any] = dict(existing) if isinstance(existing, dict) else {}
        if extension_override is not None:
            evidence["extension_override"] = extension_override
        if hook_override is not None:
            evidence["hook_override"] = hook_override
        if hook_extra_context:
            prev_extra = list(evidence.get("hook_extra_context") or ())
            evidence["hook_extra_context"] = [*prev_extra, *hook_extra_context]
        context.metadata[TOOL_HOOK_EVIDENCE_KEY] = evidence

    ask_entry = context.metadata.get(_HOST_ASK_USER_EVIDENCE_KEY)
    if isinstance(ask_entry, tuple) and len(ask_entry) == 2:
        record, registry = ask_entry
        if isinstance(record, AskUserEvidenceRecord):
            updated = replace(
                record,
                extension_override=(
                    extension_override if extension_override is not None else record.extension_override
                ),
                hook_override=hook_override if hook_override is not None else record.hook_override,
                hook_extra_context=(
                    (*record.hook_extra_context, *hook_extra_context)
                    if hook_extra_context
                    else record.hook_extra_context
                ),
            )
            context.metadata[_HOST_ASK_USER_EVIDENCE_KEY] = (updated, registry)
            if isinstance(registry, AskUserEvidenceRegistry) and updated.occurrence_id:
                registry.record(updated)


def apply_result_hooks(
    result: Any,
    result_text: str,
    *,
    result_override: str | None = None,
    extra_context: list[str] | tuple[str, ...] = (),
) -> tuple[Any, str]:
    """Write a hook-provided replacement and context onto a tool result.

    *result_override* replaces the text the model reads; ``None`` means no override,
    ``""`` clears the text. *extra_context* is appended to it. A result
    that holds images keeps them, since a hook returns text only and dropping them
    would lose what the model was shown. One that is not text at all keeps
    its value; only the rendered text changes, as it does for appended context.
    """
    overridden = result_override is not None
    if overridden:
        result_text = result_override
    clean = [text for text in extra_context if text]
    if not clean:
        return (_with_result_text(result, result_text), result_text) if overridden else (result, result_text)
    suffix = "\n\n".join(clean)
    updated_text = f"{result_text}\n\n{suffix}" if result_text else suffix
    if overridden:
        return _with_result_text(result, updated_text), updated_text
    if isinstance(result, str) or result is None:
        return updated_text, updated_text
    if isinstance(result, list):
        from chrys.kernel import Content

        list_suffix = f"\n{suffix}" if result_text else suffix
        return [*result, Content.from_text(list_suffix)], updated_text
    logger.debug(
        "Hook extra_context updated rendered text but left non-text tool result unchanged: %s",
        type(result).__name__,
    )
    return result, updated_text


def finish_result_hooks(
    context: FunctionInvocationContext,
    card_text: str,
    raised_text: str | None,
    decision: HookDecision,
    *,
    invalid_notice: str | None = None,
) -> tuple[str, str]:
    """Commit the result and return the card text and the model-visible text."""
    if decision.withheld:
        if (flags := tool_output_flags.get()) is not None:
            flags.add("withheld")
        decision.extra_context.clear()
        context.metadata.pop(TOOL_HOOK_EVIDENCE_KEY, None)
        _record_tool_hook_evidence(context, hook_override="", extension_override="")
        note = invalid_notice or "[Result withheld. The action may have run. Check its state before retrying.]"
        context.result = note
        context.metadata[HOOK_RESULT_APPLIED_KEY] = True
        if raised_text is not None:
            context.metadata[COMMITTED_ERROR_TEXT_KEY] = note
        return note, note
    extra = [*before_tool_context(context), *decision.extra_context]
    clean_extra = tuple(text for text in extra if text)
    if decision.result_override is not None or clean_extra:
        _record_tool_hook_evidence(
            context,
            hook_override=decision.result_override,
            hook_extra_context=clean_extra,
        )
    context.result, card_text = apply_result_hooks(
        context.result, card_text, result_override=decision.result_override, extra_context=extra
    )
    public_text = card_text
    if raised_text is not None:
        # The card may show private exception details. Build the model's error
        # from its public text, including when cancellation replaces the re-raise.
        if decision.result_override is None:
            public_text = "\n\n".join(text for text in (raised_text, *extra) if text)
        context.result = public_text
        if decision.result_override is not None or any(extra):
            context.metadata[COMMITTED_ERROR_TEXT_KEY] = public_text
    context.metadata[HOOK_RESULT_APPLIED_KEY] = True
    return card_text, public_text


def _with_result_text(result: Any, text: str) -> Any:
    """*result* with its text replaced by *text*, keeping its attachments; a non-text result as it is."""
    if isinstance(result, str) or result is None:
        return text
    if inspect.isawaitable(result):
        # A middleware can leave its own awaitable in the context when it fails.
        # Only the replacement text belongs in the result.
        close = getattr(result, "close", None)
        if close is not None:
            close()
        return text
    if isinstance(result, list):
        from chrys.kernel import Content

        attachments = extract_result_attachments(result)
        return [Content.from_text(text), *attachments] if attachments else text
    logger.debug(
        "Hook result_override left a non-text tool result unchanged: %s",
        type(result).__name__,
    )
    return result


def final_tool_args(context: FunctionInvocationContext, args: dict[str, Any]) -> dict[str, Any]:
    """Return the final tool arguments for post-execution consumers.

    Approval can rewrite arguments after the event middleware captured its
    ``args`` local (``ApprovalMiddleware`` rebinds ``context.arguments`` and
    records the edit under ``_APPROVAL_MODIFIED_ARGS_KEY``). Both event
    middlewares use this one helper for after-tool hook payloads and
    persisted call provenance so main-agent and sub-agent inner calls stay
    behaviorally identical.
    """
    if isinstance(context.metadata, dict):
        modified = context.metadata.get(_APPROVAL_MODIFIED_ARGS_KEY)
        if is_mutable_tool_args(modified):
            return modified
    if is_mutable_tool_args(context.arguments):
        return context.arguments
    return args


def get_call_id(context: FunctionInvocationContext) -> str:
    """Return a Chrys call id from metadata, if one has already been set."""
    if isinstance(context.metadata, dict):
        return str(context.metadata.get(_CALL_ID_KEY) or "")
    return ""


def get_provider_call_id(context: FunctionInvocationContext) -> str:
    """Return the raw framework/provider function-call id from metadata."""
    if isinstance(context.metadata, dict):
        raw = context.metadata.get("call_id")
        if isinstance(raw, str):
            return raw
        if raw is not None:
            return str(raw)
    return ""


def set_call_id(context: FunctionInvocationContext, call_id: str) -> None:
    """Store the Chrys call id for downstream middleware/helpers."""
    if isinstance(context.metadata, dict):
        context.metadata[_CALL_ID_KEY] = call_id


def get_tool_invocation_order(context: FunctionInvocationContext) -> int | None:
    """Return the current-run tool invocation ordinal from metadata."""
    if not isinstance(context.metadata, dict):
        return None
    return read_tool_invocation_order(context.metadata)


def set_tool_invocation_order(context: FunctionInvocationContext, order: int) -> None:
    """Store the current-run tool invocation ordinal for downstream middleware."""
    if isinstance(context.metadata, dict):
        context.metadata[_TOOL_INVOCATION_ORDER_KEY] = order


def _tool_outcome_name(*, errored: bool, failed: bool, approval_rejected: bool) -> str:
    """How the call ended, as one word, so a hook counts each call once without inferring it.

    ``rejected``: approval refused it, so it never ran. ``errored``: it raised. ``failed``: it
    returned a failure result without raising. ``ok``: it ran and returned. Both ``after_tool_call``
    and ``tool_error`` carry the same value for the same call: they are two events about one call,
    told apart by nothing but their name.
    """
    if approval_rejected:
        return "rejected"
    if errored:
        return "errored"
    if failed:
        return "failed"
    return "ok"


def _merge_decision(target: HookDecision, source: HookDecision) -> None:
    if source.blocked and not target.blocked:
        target.blocked = True
        target.block_reason = source.block_reason
    if source.args_override is not None:
        target.args_override = {**(target.args_override or {}), **source.args_override}
    target.system_reminders.extend(source.system_reminders)
    if source.withheld:
        target.withhold_result()
    elif not target.withheld:
        target.extra_context.extend(source.extra_context)
        if source.result_override is not None:
            target.result_override = source.result_override


def _build_payload(
    *,
    session_id: str | None,
    profile_name: str,
    tool_name: str,
    kind: str,
    call_id: str,
    args: dict[str, Any],
    workspace_cwd: str,
    origin: InvocationOrigin | None,
) -> dict[str, Any]:
    return {
        "session_id": session_id,
        "profile": profile_name,
        "cwd": workspace_cwd,
        "origin": origin_payload(origin),
        "tool": {"name": tool_name, "kind": kind, "call_id": call_id, "args": args},
    }


def origin_payload(origin: InvocationOrigin | None) -> dict[str, Any] | None:
    """The calling invocation and its bound ancestry, as hooks receive it; None when unbound.

    A sub-agent's tool calls name the invocation its ``sub_agent_start`` announced, so
    concurrent instances of one profile stay apart, and ``parent`` walks back to the
    chat turn or workflow node the call ultimately belongs to.
    """
    if origin is None:
        return None
    return {
        "kind": origin.kind,
        "session_id": origin.session_id,
        "invocation_id": origin.invocation_id,
        "attempt": origin.attempt,
        "parent": origin_payload(origin.parent),
    }
