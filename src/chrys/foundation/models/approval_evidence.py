# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Immutable approval evidence DTOs, source markers, and live host registries.

All types in this module depend only on the standard library and sibling
``chrys.foundation`` models so ``foundation``, ``kernel``, ``service``, and
``orchestration`` share one neutral contract without upward imports.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass, replace
from typing import Any, Literal

from chrys.foundation.models.ask_user import AskUserAnswer, AskUserQuestion

EvidenceSource = Literal[
    "human_user",
    "parent_delegation",
    "workflow_generated",
    "assistant",
    "summary",
    "system_generated",
    "verified_ask_user",
    "hook_context",
    "extension_context",
    "untrusted_tool",
    "unknown",
]

EvidenceCompleteness = Literal["complete", "incomplete", "evidence_unavailable"]

EvidencePartKind = Literal[
    "text",
    "tool_call",
    "tool_result",
    "hosted_tool_call",
    "hosted_tool_result",
    "media",
    "other",
]

CONTENT_PROVENANCE_KEY = "_chrys_content_provenance"
"""Non-wire provenance dict stamped only on newly created per-call ``Content`` objects."""

MESSAGE_SOURCE_KEY = "_chrys_message_source"
"""Creation-time message source tag on ``Message.additional_properties``."""

TOOL_HOOK_EVIDENCE_KEY = "_chrys_tool_hook_evidence"
"""Host-recorded hook/extension result transformations on a tool result occurrence."""

SUMMARY_COVERS_MESSAGE_COUNT_KEY = "_chrys_summary_covers_count"
"""Exact count of messages replaced by a general compaction summary message."""

_VALID_SOURCES: frozenset[str] = frozenset(
    {
        "human_user",
        "parent_delegation",
        "workflow_generated",
        "assistant",
        "summary",
        "system_generated",
        "verified_ask_user",
        "hook_context",
        "extension_context",
        "untrusted_tool",
        "unknown",
    }
)


@dataclass(frozen=True, slots=True)
class ContentProvenance:
    """Structured provenance for one newly created per-call content segment."""

    source: EvidenceSource
    original_text: str | None = None
    transformed: bool = False
    covers_message_count: int | None = None


def stamp_content_provenance(
    properties: dict[str, Any],
    *,
    source: EvidenceSource,
    original_text: str | None = None,
    transformed: bool = False,
    covers_message_count: int | None = None,
) -> None:
    """Attach JSON-safe provenance metadata to a freshly created per-call Content."""
    record: dict[str, Any] = {"source": source}
    if original_text is not None:
        record["original_text"] = original_text
    if transformed:
        record["transformed"] = True
    if covers_message_count is not None:
        record["covers_message_count"] = covers_message_count
    properties[CONTENT_PROVENANCE_KEY] = record


def read_content_provenance(properties: Mapping[str, Any] | None) -> ContentProvenance | None:
    """Read structured provenance from Content ``additional_properties``, if present."""
    if not isinstance(properties, Mapping):
        return None
    raw = properties.get(CONTENT_PROVENANCE_KEY)
    if isinstance(raw, ContentProvenance):
        return raw
    if not isinstance(raw, Mapping):
        return None
    source = raw.get("source")
    if not isinstance(source, str) or source not in _VALID_SOURCES:
        return None
    original_text = raw.get("original_text")
    covers = raw.get("covers_message_count")
    return ContentProvenance(
        source=source,  # type: ignore[arg-type]
        original_text=original_text if isinstance(original_text, str) else None,
        transformed=raw.get("transformed") is True,
        covers_message_count=covers if isinstance(covers, int) and not isinstance(covers, bool) else None,
    )


def stamp_message_source(properties: dict[str, Any], source: EvidenceSource) -> None:
    """Record the creation-time source of a message on its properties dict."""
    properties[MESSAGE_SOURCE_KEY] = source


def read_message_source(properties: Mapping[str, Any] | None) -> EvidenceSource | None:
    """Read a message's creation-time source tag, if valid."""
    if not isinstance(properties, Mapping):
        return None
    raw = properties.get(MESSAGE_SOURCE_KEY)
    if isinstance(raw, str) and raw in _VALID_SOURCES:
        return raw  # type: ignore[return-value]
    return None


@dataclass(frozen=True, slots=True)
class AskUserEvidenceRecord:
    """Host-bound structured evidence for one ``ask_user`` tool occurrence."""

    request_id: str
    occurrence_id: str
    call_id: str
    questions: tuple[AskUserQuestion, ...]
    answers: tuple[AskUserAnswer, ...]
    cancelled: bool
    answered: bool
    source: Literal["verified_ask_user"] = "verified_ask_user"
    raw_result_text: str = ""
    hook_override: str | None = None
    hook_extra_context: tuple[str, ...] = ()
    extension_override: str | None = None


@dataclass(frozen=True, slots=True)
class AcpInputBridgeRecord:
    """Host-side ``chrys/request_input`` bridge interaction for one ACP transport.

    Proves only that the host showed a question and received an answer over the
    ACP bridge; never injected into ``request_snapshot`` and never proves the
    remote model consumed it.
    """

    transport_id: str
    request_id: str
    questions: tuple[AskUserQuestion, ...]
    answers: tuple[AskUserAnswer, ...]
    cancelled: bool
    answered: bool


@dataclass(frozen=True, slots=True)
class RemoteToolIdentity:
    """Separate ACP standard kind and remote ``_meta.chrys`` extension kind."""

    standard_kind: str
    standard_display_kind: str
    extension_tool_kind: str = ""
    extension_kind_valid: bool = False
    conflicts_with_standard: bool = False
    source: Literal["remote_reported"] = "remote_reported"


@dataclass(frozen=True, slots=True)
class EvidencePart:
    """One immutable content part inside an :class:`EvidenceMessage`."""

    occurrence_id: str
    kind: EvidencePartKind
    source: EvidenceSource
    text: str = ""
    original_text: str | None = None
    tool_name: str = ""
    tool_kind: str = ""
    call_id: str = ""
    invocation_order: int | None = None
    arguments_json: str = ""
    ask_user_record: AskUserEvidenceRecord | None = None
    hook_context: tuple[str, ...] = ()
    hook_override: str | None = None
    extension_override: str | None = None
    is_summary: bool = False
    covers_message_count: int | None = None
    media_type: str = ""
    hosted_family: str = ""
    provider: str = ""
    server_name: str = ""


@dataclass(frozen=True, slots=True)
class EvidenceMessage:
    """One immutable message in an effective provider request snapshot."""

    occurrence_id: str
    role: str
    source: EvidenceSource
    parts: tuple[EvidencePart, ...]
    is_summary: bool = False
    excluded_in_wire: bool = False


def merge_completeness(
    *entries: tuple[EvidenceCompleteness, Sequence[str]],
) -> tuple[EvidenceCompleteness, tuple[str, ...]]:
    """Combine completeness verdicts monotonically (unavailable > incomplete > complete)."""
    reasons: list[str] = []
    seen: set[str] = set()
    rank = 0
    order: dict[EvidenceCompleteness, int] = {
        "complete": 0,
        "incomplete": 1,
        "evidence_unavailable": 2,
    }
    reverse: tuple[EvidenceCompleteness, ...] = ("complete", "incomplete", "evidence_unavailable")
    for status, entry_reasons in entries:
        rank = max(rank, order[status])
        for reason in entry_reasons:
            if reason and reason not in seen:
                seen.add(reason)
                reasons.append(reason)
    return reverse[rank], tuple(reasons)


@dataclass(frozen=True, slots=True)
class PendingResponsePrefix:
    """Observed preceding parts in the same provider response plus any projection reasons."""

    parts: tuple[EvidencePart, ...] = ()
    incompleteness_reasons: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class RequestEvidenceSnapshot:
    """Immutable projection of one prepared provider request."""

    request_id: str
    messages: tuple[EvidenceMessage, ...]
    response_id: str = ""
    completeness: EvidenceCompleteness = "complete"
    incompleteness_reasons: tuple[str, ...] = ()
    service_handle: str | None = None
    scope_fingerprint: str | None = None
    is_service_continuation: bool = False
    prefix_snapshot_id: str | None = None

    def with_response_id(self, response_id: str) -> RequestEvidenceSnapshot:
        """Return a snapshot associated with *response_id* without mutating self."""
        if not response_id or self.response_id == response_id:
            return self
        return replace(self, response_id=response_id)


@dataclass(frozen=True, slots=True)
class InheritedApprovalContext:
    """Parent delegation or workflow-anchor context carried into a child/node."""

    kind: Literal["parent_delegation", "workflow_anchor"]
    origin_invocation_id: str = ""
    parent_evidence: ApprovalEvidence | None = None
    workflow_anchor_text: str = ""
    workflow_anchor_item_id: str = ""
    delegation_depth: int = 0


@dataclass(frozen=True, slots=True)
class ApprovalEvidence:
    """Complete immutable runtime evidence bundle delivered to approval consumers."""

    request_snapshot: RequestEvidenceSnapshot | None = None
    inherited_context: InheritedApprovalContext | None = None
    pending_response_prefix: tuple[EvidencePart, ...] = ()
    acp_input_bridge: tuple[AcpInputBridgeRecord, ...] = ()
    remote_tool_identity: RemoteToolIdentity | None = None
    completeness: EvidenceCompleteness = "evidence_unavailable"
    incompleteness_reasons: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ServicePrefixState:
    """Confirmed service-side conversation prefix bound to handle + opaque scope fingerprint."""

    handle: str
    scope_fingerprint: str
    confirmed_snapshot: RequestEvidenceSnapshot


@dataclass(frozen=True, slots=True)
class ResponseContinuation:
    """Live background-response continuation paired with its creation request snapshot."""

    token: Any
    request_snapshot: RequestEvidenceSnapshot
    scope_fingerprint: str | None = None
    # A pending last-chance response must stay tool-free across retries.
    tail_fallback_text: str | None = None


class AskUserEvidenceRegistry:
    """Live host-owned registry of verified ``ask_user`` occurrences for one session.

    Keyed by the result occurrence's analytics item ID. Deliberately runtime-only
    and never copied across session forks or loaded from persisted session files.
    """

    __slots__ = ("_records",)

    def __init__(self) -> None:
        self._records: dict[str, AskUserEvidenceRecord] = {}

    def record(self, record: AskUserEvidenceRecord) -> None:
        """Store a host-verified ``ask_user`` evidence record for *record.occurrence_id*."""
        if not record.occurrence_id:
            return
        self._records[record.occurrence_id] = record

    def get(self, occurrence_id: str) -> AskUserEvidenceRecord | None:
        """Return the live host-verified record for *occurrence_id*, if any."""
        return self._records.get(occurrence_id)

    def copy_into(self, target: AskUserEvidenceRegistry) -> None:
        """Copy live verified records into *target* in place without replacing *target*."""
        if target is self:
            return
        target._records.update(self._records)

    def clear(self) -> None:
        """Drop all live verified records (e.g. session reset/close)."""
        self._records.clear()

    def __len__(self) -> int:
        return len(self._records)


current_approval_evidence: ContextVar[ApprovalEvidence | None] = ContextVar(
    "chrys.current_approval_evidence",
    default=None,
)
"""Explicitly bound approval evidence for the active parent tool occurrence."""
