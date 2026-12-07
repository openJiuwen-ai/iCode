# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Service-layer approval evidence assembly, enrichment, and scope fingerprinting."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from dataclasses import replace

from chrys.foundation.hosted_tools import HOSTED_TOOL_DEFAULT_TITLE_BY_FAMILY
from chrys.foundation.models.approval_evidence import (
    AcpInputBridgeRecord,
    ApprovalEvidence,
    AskUserEvidenceRegistry,
    EvidenceCompleteness,
    EvidenceMessage,
    EvidencePart,
    InheritedApprovalContext,
    PendingResponsePrefix,
    RemoteToolIdentity,
    RequestEvidenceSnapshot,
    merge_completeness,
)
from chrys.foundation.tool_kinds import TOOL_KINDS, is_extension_kind
from chrys.kernel import KERNEL_APPROVAL_EVIDENCE_KEY, AgentSession
from chrys.kernel.middleware import FunctionInvocationContext

# Canonical mapping from ACP standard tool kind to Chrys display/policy kind family.
_ACP_STANDARD_TO_CHRYS_KIND: dict[str, str] = {
    "execute": "shell",
    "read": "filesystem.read",
    "edit": "filesystem.write",
    "delete": "filesystem.write",
    "move": "filesystem.write",
    "search": "search",
}


def compute_scope_fingerprint(
    *,
    provider: str = "",
    model: str = "",
    base_url: str = "",
    agent_profile_fingerprint: str = "",
    model_profile_fingerprint: str = "",
    workspace_roots: Sequence[str] = (),
) -> str:
    """Compute an opaque scope fingerprint for service-side prefix matching."""
    payload = {
        "provider": provider,
        "model": model,
        "base_url": base_url,
        "agent_profile_fingerprint": agent_profile_fingerprint,
        "model_profile_fingerprint": model_profile_fingerprint,
        "workspace_roots": sorted(str(root) for root in workspace_roots if root),
    }
    # ASCII-escape JSON so raw POSIX surrogateescaped workspace paths encode
    # losslessly to UTF-8 without replacing bytes or colliding with literal escapes.
    encoded = json.dumps(payload, sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _hosted_fallback_label(part: EvidencePart) -> str:
    """Preserve real provider tool identity; fall back to family label only when unnamed."""
    if part.tool_name:
        return part.tool_name
    if part.hosted_family and (title := HOSTED_TOOL_DEFAULT_TITLE_BY_FAMILY.get(part.hosted_family)):
        return title
    return ""


def _enrich_hosted_part(part: EvidencePart) -> EvidencePart:
    if part.kind not in ("hosted_tool_call", "hosted_tool_result"):
        return part
    label = _hosted_fallback_label(part)
    if label != part.tool_name:
        return replace(part, tool_name=label)
    return part


def enrich_request_snapshot(
    snapshot: RequestEvidenceSnapshot,
    *,
    ask_user_registry: AskUserEvidenceRegistry | None = None,
) -> RequestEvidenceSnapshot:
    """Attach live host-verified ``ask_user`` records and fallback hosted family labels."""
    changed_messages = False
    enriched_messages: list[EvidenceMessage] = []
    for msg in snapshot.messages:
        changed_parts = False
        enriched_parts: list[EvidencePart] = []
        for part in msg.parts:
            updated = part
            if (
                part.kind == "tool_result"
                and ask_user_registry is not None
                and (record := ask_user_registry.get(part.occurrence_id)) is not None
            ):
                updated = replace(
                    updated,
                    source="verified_ask_user",
                    ask_user_record=record,
                    hook_context=record.hook_extra_context or updated.hook_context,
                    hook_override=record.hook_override if record.hook_override is not None else updated.hook_override,
                    extension_override=(
                        record.extension_override
                        if record.extension_override is not None
                        else updated.extension_override
                    ),
                )
            else:
                updated = _enrich_hosted_part(updated)
            if updated is not part:
                changed_parts = True
            enriched_parts.append(updated)
        if changed_parts:
            changed_messages = True
            enriched_messages.append(replace(msg, parts=tuple(enriched_parts)))
        else:
            enriched_messages.append(msg)
    if not changed_messages:
        return snapshot
    return replace(snapshot, messages=tuple(enriched_messages))


def build_remote_tool_identity(
    *,
    standard_kind: str | None,
    extension_tool_kind: str | None,
) -> RemoteToolIdentity:
    """Keep ACP standard kind and remote ``_meta.chrys`` toolKind separate and remote-reported."""
    raw_standard = standard_kind.strip() if isinstance(standard_kind, str) else ""
    display_standard = _ACP_STANDARD_TO_CHRYS_KIND.get(raw_standard, "")
    raw_ext = extension_tool_kind.strip() if isinstance(extension_tool_kind, str) else ""
    ext_valid = bool(raw_ext) and (raw_ext in TOOL_KINDS or is_extension_kind(raw_ext))
    conflicts = bool(display_standard and raw_ext and raw_ext != display_standard)
    return RemoteToolIdentity(
        standard_kind=raw_standard,
        standard_display_kind=display_standard,
        extension_tool_kind=raw_ext,
        extension_kind_valid=ext_valid,
        conflicts_with_standard=conflicts,
        source="remote_reported",
    )


def build_local_approval_evidence(
    context: FunctionInvocationContext,
    *,
    ask_user_registry: AskUserEvidenceRegistry | None = None,
    inherited_context: InheritedApprovalContext | None = None,
) -> ApprovalEvidence:
    """Assemble an immutable :class:`ApprovalEvidence` bundle for a local kernel tool call."""
    registry = ask_user_registry
    if registry is None and isinstance(context.session, AgentSession):
        registry = context.session.ask_user_evidence

    raw_bundle = context.metadata.get(KERNEL_APPROVAL_EVIDENCE_KEY) if isinstance(context.metadata, dict) else None
    request_snapshot: RequestEvidenceSnapshot | None = None
    pending_prefix: tuple[EvidencePart, ...] = ()
    pending_reasons: tuple[str, ...] = ()
    if isinstance(raw_bundle, tuple) and len(raw_bundle) == 2:
        snap, prefix = raw_bundle
        if isinstance(snap, RequestEvidenceSnapshot):
            request_snapshot = enrich_request_snapshot(snap, ask_user_registry=registry)
        if isinstance(prefix, PendingResponsePrefix):
            pending_prefix = tuple(_enrich_hosted_part(part) for part in prefix.parts)
            pending_reasons = prefix.incompleteness_reasons

    entries: list[tuple[EvidenceCompleteness, Sequence[str]]] = []
    if request_snapshot is None:
        entries.append(("evidence_unavailable", ("missing_request_snapshot",)))
    else:
        entries.append((request_snapshot.completeness, request_snapshot.incompleteness_reasons))
    if pending_reasons:
        entries.append(("incomplete", pending_reasons))
    if inherited_context is not None and inherited_context.parent_evidence is not None:
        parent = inherited_context.parent_evidence
        if parent.completeness != "complete":
            entries.append((parent.completeness, parent.incompleteness_reasons))
    completeness, reasons = merge_completeness(*entries)

    return ApprovalEvidence(
        request_snapshot=request_snapshot,
        inherited_context=inherited_context,
        pending_response_prefix=pending_prefix,
        completeness=completeness,
        incompleteness_reasons=reasons,
    )


def build_acp_approval_evidence(
    *,
    inherited_context: InheritedApprovalContext | None = None,
    acp_input_bridge: Sequence[AcpInputBridgeRecord] = (),
    remote_tool_identity: RemoteToolIdentity | None = None,
) -> ApprovalEvidence:
    """Assemble an immutable :class:`ApprovalEvidence` bundle for a remote ACP permission request.

    Remote ACP agents own their internal model prompts, which the host cannot
    observe; therefore the evidence is always marked ``incomplete`` with
    ``remote_context_unobservable`` while carrying explicit parent/workflow
    inherited context, host input-bridge records, and separate remote tool kind.
    """
    entries: list[tuple[EvidenceCompleteness, Sequence[str]]] = [
        ("incomplete", ("remote_context_unobservable",)),
    ]
    if inherited_context is not None and inherited_context.parent_evidence is not None:
        parent = inherited_context.parent_evidence
        if parent.completeness != "complete":
            entries.append((parent.completeness, parent.incompleteness_reasons))
    completeness, reasons = merge_completeness(*entries)
    return ApprovalEvidence(
        request_snapshot=None,
        inherited_context=inherited_context,
        pending_response_prefix=(),
        acp_input_bridge=tuple(acp_input_bridge),
        remote_tool_identity=remote_tool_identity,
        completeness=completeness,
        incompleteness_reasons=reasons,
    )
