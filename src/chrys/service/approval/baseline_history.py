# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Project original calls, approval events and user corrections from saved history."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.platform.files import secure_open_owner_verified_binary
from chrys.foundation.trajectory.ids import is_valid_analytics_id
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY, read_analytics_item_id
from chrys.foundation.util.session_ids import normalized_session_id, session_id_key, session_short_id
from chrys.kernel.exchanges import DictAccessor, iter_exchanges
from chrys.service.approval.actions import BASELINE_TOOLS, OPERATIONS, PARSE_VERSION
from chrys.service.approval.baseline_corrections import WORKSPACE_SCOPE, ObservedCall, withdrawn_calls
from chrys.service.approval.baseline_evidence import (
    SESSION_SCOPE,
    DecisionSource,
    EvidenceKind,
    Example,
    decision_source,
)
from chrys.service.approval.baseline_rules import path_pattern
from chrys.service.session.sub_agent_transcript import complete_kernel_messages
from chrys.service.trajectory.state import user_message_origins
from chrys.service.workspaces.registry import RegistrySnapshot


def _local_events(folder: Path, session: str) -> tuple[dict[str, dict], set[str]]:
    resolutions = {}
    operations = set()
    path = folder / "trajectory" / "events.jsonl"
    if path.is_file():
        with secure_open_owner_verified_binary(path) as handle:
            for line in handle:
                event = json.loads(line)
                if event.get("session_id") != session:
                    continue
                if event.get("event_type") == "approval.resolved":
                    data = event["payload"]
                    if target := data.get("target_tool_operation_id"):
                        resolutions[target] = data
                elif event.get("event_type") == "tool.operation.started" and (operation := event.get("operation_id")):
                    operations.add(operation)
    return resolutions, operations


def _legacy_decision(approval: dict, resolved: dict) -> tuple[EvidenceKind, DecisionSource] | None:
    status = approval.get("status")
    # Old frontends also wrote user_rejected and a user/rejected trace on
    # timeout or failure. Neither the trace nor free text proves a refusal.
    if status == "user_rejected" or resolved.get("decision") in ("rejected", "interrupted"):
        return None
    if status == "baseline_approved":
        return "baseline", "unknown"
    source = decision_source(resolved.get("decider"))
    if approval.get("arguments_modified") or resolved.get("arguments_modified"):
        return "negative", source if resolved else "user"
    if resolved.get("decision") == "approved" and source != "unknown":
        return "approval", source
    if status == "auto_approved":
        return "approval", "auto"
    # Older histories used user_approved for both a person and the judge.
    if status == "user_approved":
        return "approval", "unknown"
    return "observation", "unknown"


def _legacy_scope(meta: dict, registry: RegistrySnapshot | None) -> tuple[str, str]:
    cwd = meta.get("primary_cwd")
    if not isinstance(cwd, str) or not os.path.isabs(cwd):
        return "", ""
    root = os.path.normpath(cwd)
    recorded = meta.get("workspace_id")
    if isinstance(recorded, str) and recorded:
        return root, recorded
    if registry is not None:
        if registry.error is not None:
            raise registry.error
        workspace = registry.session_workspace(meta["session_id"])
        if workspace is not None and os.path.normcase(root) == os.path.normcase(
            os.path.normpath(workspace.primary_cwd)
        ):
            return root, workspace.id
    return root, ""


def _original_messages(state: dict) -> list[dict]:
    """Use the same archive reconstruction as transcript replay, keeping each identified occurrence once."""
    if not state.get("compressed_msgs"):
        return state["messages"]
    seen = set()
    originals = []
    for message in complete_kernel_messages(state):
        props = message.get("additional_properties")
        item_id = read_analytics_item_id(props)
        if item_id:
            if item_id in seen:
                continue
            seen.add(item_id)
        originals.append(message)
    return originals


def _arguments(content: dict) -> dict:
    args = content.get("arguments")
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError, RecursionError:
            return {}
    return args if isinstance(args, dict) else {}


def _observed(example: Example, action: dict, args: dict) -> ObservedCall:
    # Older transcripts only kept the supplied spelling in the original call arguments.
    raw = action.get("requested_path", args.get("path"))
    return ObservedCall(example, raw if isinstance(raw, str) else None)


def _original_user_text(message: dict) -> str:
    props = message.get("additional_properties") or {}
    typed = props.get(HistoryMarkerKind.TYPED_TEXT_KEY)
    if isinstance(typed, str):
        return typed
    return "\n".join(
        c["text"] for c in message.get("contents", ()) if c.get("type") == "text" and isinstance(c.get("text"), str)
    )


def _recorded_example(
    raw: object, texts: dict[str, str], opid: str, call_id: object, *, baseline: bool, args: dict
) -> ObservedCall | None:
    """Only recorded authorization facts feed this path. Never retry an unreadable record as legacy."""
    try:
        record = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError, RecursionError:
        return None
    if not isinstance(record, dict) or record.get("schema_version") != 1:
        return None
    origin = record.get("origin_evidence_id")
    session = record.get("origin_session_id")
    if (
        not isinstance(origin, str)
        or not is_valid_analytics_id(origin)
        or not isinstance(session, str)
        or (opid and origin != opid)
        or (call_id and record.get("call_id") != call_id)
    ):
        return None
    outcome = record.get("decision")
    if outcome not in {"approved", "rejected"} or not isinstance(record.get("arguments_modified"), bool):
        return None
    negative = outcome == "rejected" or record["arguments_modified"]
    action = record.get("proposed_action" if negative else "approved_action")
    if not isinstance(action, dict) or action.get("version") != PARSE_VERSION:
        return None
    root, ws, operation, path = (action.get(key) for key in ("root", "workspace", "operation", "path"))
    if not isinstance(root, str) or not os.path.isabs(root) or not isinstance(ws, str) or operation not in OPERATIONS:
        return None
    if not isinstance(path, str) or "*" in path:
        return None
    try:
        path_pattern(path)
    except ValueError:
        return None
    turn = record.get("turn_id")
    raw_refs = record.get("user_message_refs")
    refs = tuple(ref for ref in raw_refs if isinstance(ref, str)) if isinstance(raw_refs, list) else ()
    complete = (
        isinstance(turn, str)
        and is_valid_analytics_id(turn)
        and bool(refs)
        and isinstance(raw_refs, list)
        and len(refs) == len(raw_refs)
        and all(ref in texts for ref in refs)
    )
    # An image-only message exists even though the text extractor cannot use it.
    # Partial guidance may narrow a withdrawal, but cannot justify a new grant
    # or widen an existing session restriction to the workspace.
    available = [texts[ref] for ref in refs if ref in texts]
    guidance = "\n".join(available)
    query = guidance if complete and all(part.strip() for part in available) else ""
    source = decision_source(record.get("decision_source"))
    example = Example(
        origin,
        turn if isinstance(turn, str) else origin,
        query,
        root,
        ws,
        operation,
        path,
        source,
        normalized_session_id(session),
        bool(SESSION_SCOPE.search(guidance))
        or (action.get("baseline_scope") == "session" and not WORKSPACE_SCOPE.search(query)),
        refs,
        "recorded" if complete else "missing",
        kind="negative" if negative else "baseline" if baseline else "approval",
    )

    return _observed(example, action, args)


def read_examples(
    folder: Path,
    *,
    selected: str | None = None,
    registry: RegistrySnapshot | None = None,
    expected_hash: str | None = None,
) -> list[Example]:
    with secure_open_owner_verified_binary(folder / "session.json") as handle:
        data = handle.read()
    # Check and parse the same bytes. A later save must not supply either
    # model input or withdrawals to a job queued for an earlier reply.
    if expected_hash is not None and hashlib.sha256(data).hexdigest() != expected_hash:
        return []
    envelope = json.loads(data)
    del data
    meta = envelope["meta"]
    session = meta["session_id"]
    if selected is not None and selected not in {session_id_key(session), session_short_id(session)}:
        raise ValueError("Session ID differs from saved history")
    resolutions, local_operations = _local_events(folder, session)
    query = ""
    turn = -1
    refs: tuple[str, ...] = ()
    legacy_scope = None
    result: list[Example] = []
    turn_calls: list[ObservedCall] = []
    other_tool_called = False
    seen_operations: set[str] = set()
    messages = _original_messages(envelope["state"])
    accessor = DictAccessor()
    texts = {
        item_id: _original_user_text(msg)
        for msg in messages
        if accessor.role(msg) == "user"
        and not accessor.has_marker(msg)
        and not (msg.get("additional_properties") or {}).get(HistoryMarkerKind.CONTINUATION_KEY)
        and (item_id := read_analytics_item_id(msg.get("additional_properties")))
    }
    origins = user_message_origins(
        envelope["state"], texts, session_id=session, is_fork=bool(meta.get("parent_session_id"))
    )
    responses = {i for exchange in iter_exchanges(messages, accessor) for i in exchange.response_indices}
    for index, message in enumerate(messages):
        if accessor.has_marker(message):
            kind = message["additional_properties"][HistoryMarkerKind.KEY]
            if kind not in {HistoryMarkerKind.TURN, HistoryMarkerKind.INTERRUPTED}:
                turn_calls.clear()
                other_tool_called = False
            if kind != HistoryMarkerKind.INTERRUPTED:
                turn = index
                query = ""
                refs = ()
            continue
        contents = accessor.contents(message)
        if accessor.role(message) == "user":
            props = message.get("additional_properties") or {}
            if props.get(HistoryMarkerKind.CONTINUATION_KEY):
                continue
            text = _original_user_text(message)
            item_ref = read_analytics_item_id(props)
            injected = props.get(HistoryMarkerKind.INJECTED_KEY)
            if not injected:
                turn = index
                query = ""
                refs = ()
            query = "\n".join(part for part in (query, text) if part)
            if item_ref:
                refs = (*refs, item_ref)
            # A following correction counts even if the agent makes no further tool call.
            origin = origins.get(item_ref) if item_ref else (None if meta.get("parent_session_id") else session)
            result.extend(
                withdrawn_calls(
                    text, turn_calls, index, message_id=item_ref, session=origin, require_path=other_tool_called
                )
            )
            if not injected:
                turn_calls.clear()
                other_tool_called = False
            continue
        if index not in responses:
            continue
        for ordinal, content in enumerate(contents):
            if content.get("type") != "function_call" or content.get("informational_only"):
                continue
            name = content.get("name")
            if not isinstance(name, str) or name not in BASELINE_TOOLS:
                other_tool_called = True
                continue
            props = content.get("additional_properties", {})
            approval = props.get("_approval", {})
            opid = props.get(OPERATION_ID_KEY, "")
            if approval.get("status") in {"approval_unanswered", "reuse_approved", "bypass_approved"}:
                # Calls excluded from learning can still make "that file" ambiguous.
                other_tool_called = True
                continue
            baseline = approval.get("status") == "baseline_approved"
            args = _arguments(content)
            if "authorization" in approval:
                recorded = _recorded_example(
                    approval["authorization"], texts, opid, content.get("call_id"), baseline=baseline, args=args
                )
                if recorded is None or recorded.example.id in seen_operations:
                    continue
                seen_operations.add(recorded.example.id)
                result.append(recorded.example)
                turn_calls.append(recorded)
                continue
            legacy = _legacy_decision(approval, resolutions.get(opid, {}))
            if legacy is None:
                # Do not redirect a subsequent "that file" to an earlier call.
                other_tool_called = True
                continue
            # Old baseline hits had no approval.resolved event. A local tool event
            # or a preceding locally authored user message establishes their origin.
            local_baseline = baseline and (opid in local_operations or (refs and origins.get(refs[-1]) == session))
            if meta.get("parent_session_id") and opid not in resolutions and not local_baseline:
                continue
            evidence_kind, source = legacy
            observed = approval.get("baseline_action")
            if observed:
                action = json.loads(observed)
                if action.get("version") != PARSE_VERSION:
                    continue
            else:
                # Legacy records carry no physical target. Never infer historical file state
                # from today's filesystem. Use only unambiguous shapes for candidate discovery.
                if not isinstance(args.get("path"), str):
                    continue
                if name != "edit_file" and not (name == "write_file" and not args.get("overwrite")):
                    continue
                if legacy_scope is None:
                    legacy_scope = _legacy_scope(meta, registry)
                root, workspace = legacy_scope
                path = Path(args["path"])
                if not root or ".." in path.parts:
                    continue
                if path.is_absolute():
                    try:
                        path = path.relative_to(meta["primary_cwd"])
                    except ValueError:
                        continue
                action = {
                    "operation": "file.edit" if name == "edit_file" else "file.create",
                    "path": path.as_posix(),
                    "root": root,
                    "workspace": workspace,
                }
            root, path, operation = action["root"], action["path"], action["operation"]
            if not os.path.isabs(root) or not isinstance(path, str) or "*" in path or operation not in OPERATIONS:
                continue
            try:
                path_pattern(path)
            except ValueError:
                continue
            if opid:
                if opid in seen_operations:
                    continue
                seen_operations.add(opid)
            example = Example(
                f"{session}:{opid or f'{index}.{ordinal}'}",
                turn,
                query,
                root,
                action["workspace"],
                operation,
                path,
                source,
                normalized_session_id(session),
                bool(SESSION_SCOPE.search(query))
                or (action.get("baseline_scope") == "session" and not WORKSPACE_SCOPE.search(query)),
                refs,
                kind=evidence_kind,
            )
            result.append(example)
            turn_calls.append(_observed(example, action, args))
    return result
