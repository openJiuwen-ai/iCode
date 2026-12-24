# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Project original calls, approval events and user corrections from saved history."""

from __future__ import annotations

import errno
import hashlib
import json
import logging
import os
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.plugins import MANAGED_PLUGIN_HISTORY_KEY, MANAGED_SHORTCUT_RETRY_PIN_KEY
from chrys.foundation.platform.files import secure_open_owner_verified_binary
from chrys.foundation.trajectory.ids import is_valid_analytics_id
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY, read_analytics_item_id
from chrys.foundation.util.session_ids import normalized_session_id, session_id_key, session_short_id
from chrys.kernel.exchanges import DictAccessor, iter_exchanges
from chrys.service.approval.actions import BASELINE_TOOLS, OPERATIONS, PARSE_VERSION
from chrys.service.approval.baseline_corrections import ObservedCall, withdrawn_calls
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

logger = logging.getLogger(__name__)


def _local_events(folder: Path, session: str) -> tuple[dict[str, dict], set[str]]:
    resolutions = {}
    operations = set()
    path = folder / "trajectory" / "events.jsonl"
    try:
        handle = secure_open_owner_verified_binary(path)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return {}, set()
        raise
    with handle:
        for line in handle:
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValueError("Invalid trajectory event")
            if event.get("session_id") != session:
                continue
            if event.get("event_type") == "approval.resolved":
                data = event.get("payload")
                if not isinstance(data, dict):
                    raise ValueError("Invalid approval resolution")
                if target := data.get("target_tool_operation_id"):
                    resolutions[target] = data
            elif event.get("event_type") == "tool.operation.started" and (operation := event.get("operation_id")):
                operations.add(operation)
    return resolutions, operations


def _legacy_decision(approval: dict, resolved: dict) -> tuple[EvidenceKind, DecisionSource] | None:
    status = approval.get("status")
    if resolved.get("decision") in ("rejected", "interrupted"):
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
    for content in message.get("contents", ()):
        metadata = content.get("additional_properties") or {}
        if MANAGED_SHORTCUT_RETRY_PIN_KEY in metadata:
            original = metadata.get(HistoryMarkerKind.TYPED_TEXT_KEY)
            return original if isinstance(original, str) else ""
    return "\n".join(
        c["text"] for c in message.get("contents", ()) if c.get("type") == "text" and isinstance(c.get("text"), str)
    )


def _session_only(action: dict, guidance: str) -> bool:
    # Task wording may narrow the recorded scope. Only a later correction can widen it.
    return action.get("baseline_scope") == "session" or bool(SESSION_SCOPE.search(guidance))


def _action_fields(action: dict) -> tuple[str, str, str, str] | None:
    root, ws, operation, path = (action.get(key) for key in ("root", "workspace", "operation", "path"))
    if (
        not isinstance(root, str)
        or not os.path.isabs(root)
        or not isinstance(ws, str)
        or not isinstance(operation, str)
        or operation not in OPERATIONS
    ):
        return None
    if not isinstance(path, str) or "*" in path:
        return None
    try:
        path_pattern(path)
    except ValueError:
        return None
    return root, ws, operation, path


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
    if outcome not in ("approved", "rejected") or not isinstance(record.get("arguments_modified"), bool):
        return None
    negative = outcome == "rejected" or record["arguments_modified"]
    action = record.get("proposed_action" if negative else "approved_action")
    if not isinstance(action, dict) or action.get("version") != PARSE_VERSION:
        return None
    fields = _action_fields(action)
    if fields is None:
        return None
    root, ws, operation, path = fields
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
        _session_only(action, guidance),
        refs,
        "recorded" if complete else "missing",
        kind="negative" if negative else "baseline" if baseline else "approval",
    )

    return _observed(example, action, args)


@dataclass
class _LegacyHistory:
    """Resolve old observations without reading event logs for structured sessions."""

    folder: Path
    meta: dict
    registry: RegistrySnapshot | None
    origins: dict[str, str | None]

    @cached_property
    def events(self) -> tuple[dict[str, dict], set[str]] | None:
        try:
            return _local_events(self.folder, self.meta["session_id"])
        except OSError, ValueError, TypeError, RecursionError:
            # A partial trace cannot establish who approved a legacy call. Keep
            # it distinct from a session that never had a trajectory.
            logger.warning("Skipping legacy approval evidence because its trajectory could not be read")
            return None

    @cached_property
    def scope(self) -> tuple[str, str]:
        return _legacy_scope(self.meta, self.registry)

    def action(self, name: str, args: dict, approval: dict) -> dict | None:
        if "baseline_action" in approval:
            raw = approval["baseline_action"]
            try:
                action = json.loads(raw) if isinstance(raw, str) else raw
            except ValueError, RecursionError:
                return None
            if not isinstance(action, dict) or action.get("version") != PARSE_VERSION:
                return None
            return action

        # Never infer a historical target from today's filesystem.
        if not isinstance(args.get("path"), str) or (name == "write_file" and args.get("overwrite")):
            return None
        root, workspace = self.scope
        path = Path(args["path"])
        if not root or ".." in path.parts:
            return None
        if path.is_absolute():
            try:
                path = path.relative_to(root)
            except ValueError:
                return None
        return {
            "operation": "file.edit" if name == "edit_file" else "file.create",
            "path": path.as_posix(),
            "root": root,
            "workspace": workspace,
        }

    def observe(
        self,
        name: str,
        args: dict,
        approval: dict,
        opid: str,
        *,
        fallback_id: str,
        turn: int,
        query: str,
        refs: tuple[str, ...],
    ) -> ObservedCall | None:
        # Old frontends also wrote user_rejected and a user/rejected trace
        # on timeout or failure. Neither proves a refusal.
        if approval.get("status") == "user_rejected" or self.events is None:
            return None
        resolutions, local_operations = self.events
        decision = _legacy_decision(approval, resolutions.get(opid, {}))
        if decision is None:
            return None
        kind, source = decision
        session = self.meta["session_id"]
        # A legacy baseline hit has no resolution event. Check who authored it in a fork.
        local_baseline = kind == "baseline" and (
            opid in local_operations or (refs and self.origins.get(refs[-1]) == session)
        )
        if self.meta.get("parent_session_id") and opid not in resolutions and not local_baseline:
            return None
        action = self.action(name, args, approval)
        if action is None or (fields := _action_fields(action)) is None:
            return None
        root, workspace, operation, path = fields
        example = Example(
            f"{session}:{opid or fallback_id}",
            turn,
            query,
            root,
            workspace,
            operation,
            path,
            source,
            normalized_session_id(session),
            _session_only(action, query),
            refs,
            kind=kind,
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
    query = ""
    turn = -1
    refs: tuple[str, ...] = ()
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
    legacy = _LegacyHistory(folder, meta, registry, origins)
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
            if not isinstance(props, dict):
                other_tool_called = True
                continue
            approval = props.get("_approval", {})
            opid = props.get(OPERATION_ID_KEY, "")
            if not isinstance(approval, dict) or not isinstance(opid, str):
                other_tool_called = True
                continue
            # Replayed operations are not additional targets.
            if opid and opid in seen_operations:
                continue
            status = approval.get("status")
            args = _arguments(content)
            if status in ("approval_unanswered", "reuse_approved", "bypass_approved"):
                observed = None
            elif "authorization" in approval:
                observed = _recorded_example(
                    approval["authorization"],
                    texts,
                    opid,
                    content.get("call_id"),
                    baseline=status == "baseline_approved",
                    args=args,
                )
            else:
                observed = legacy.observe(
                    name, args, approval, opid, fallback_id=f"{index}.{ordinal}", turn=turn, query=query, refs=refs
                )
            # A real call without a usable target still makes "that file" ambiguous.
            if observed is None:
                other_tool_called = True
                continue
            identity = opid or observed.example.id
            if identity in seen_operations:
                continue
            seen_operations.add(identity)
            result.append(observed.example)
            turn_calls.append(observed)
    # Resolve references against the complete turn before discarding positive
    # evidence. An explicit human withdrawal still applies to its original target.
    if envelope["state"].get(MANAGED_PLUGIN_HISTORY_KEY):
        return [example for example in result if example.can_withdraw]
    return result
