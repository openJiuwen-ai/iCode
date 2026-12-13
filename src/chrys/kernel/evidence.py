# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Neutral kernel projection of prepared provider requests into immutable approval evidence.

Depends only on ``chrys.foundation`` and sibling kernel modules — never imports
``chrys.service``. Host-verified ``ask_user`` enrichment and fallback hosted
display titles stay in the service layer.
"""

from __future__ import annotations

import json
import weakref
from collections.abc import Mapping, Sequence
from typing import Any

from chrys.foundation.hosted_tools import HostedToolFamily
from chrys.foundation.models.approval_evidence import (
    SUMMARY_COVERS_MESSAGE_COUNT_KEY,
    TOOL_HOOK_EVIDENCE_KEY,
    EvidenceCompleteness,
    EvidenceMessage,
    EvidencePart,
    EvidencePartKind,
    EvidenceSource,
    PendingResponsePrefix,
    RequestEvidenceSnapshot,
    ServicePrefixState,
    merge_completeness,
    read_content_provenance,
    read_message_source,
)
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.turns import is_continuation_message
from chrys.foundation.tool_invocation_order import TOOL_INVOCATION_ORDER_KEY
from chrys.foundation.tool_kinds import TOOL_CALL_KIND_METADATA_KEY
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import read_analytics_item_id

from .client import resolve_effective_conversation_handle
from .compaction import (
    EXCLUDED_KEY,
    GROUP_ANNOTATION_KEY,
    SUMMARY_OF_GROUP_IDS_KEY,
    SUMMARY_OF_MESSAGE_IDS_KEY,
)
from .exchanges import TOOL_CALL_CONTENT_TYPES, TOOL_RESULT_CONTENT_TYPES
from .sessions import LOCAL_HISTORY_CONVERSATION_ID
from .types import Content, Message

KERNEL_APPROVAL_EVIDENCE_KEY = "_chrys_kernel_approval_evidence"
"""Per-occurrence kernel evidence payload attached to ``FunctionInvocationContext.metadata``."""

_HOSTED_CALL_TYPES = TOOL_CALL_CONTENT_TYPES - {"function_call"}
_HOSTED_RESULT_TYPES = TOOL_RESULT_CONTENT_TYPES - {"function_result"}
_KNOWN_HOSTED_CALL_TYPES = frozenset(
    {
        "hosted_tool_call",
        "search_tool_call",
        "mcp_server_tool_call",
        "code_interpreter_tool_call",
        "image_generation_tool_call",
        "shell_tool_call",
    }
)
_KNOWN_HOSTED_RESULT_TYPES = frozenset(
    {
        "hosted_tool_result",
        "search_tool_result",
        "mcp_server_tool_result",
        "code_interpreter_tool_result",
        "image_generation_tool_result",
        "shell_tool_result",
    }
)
_SKIPPED_CONTENT_TYPES = frozenset({"usage", "text_reasoning"})


class FallbackIdMap:
    """Weak object-identity map minting stable ephemeral occurrence IDs for live Messages.

    Follows :class:`chrys.kernel.identity.WeakIdentityRegistry`: entries pair
    ``id(obj)`` with ``weakref.ref(obj, _evict)`` and match only while
    ``ref() is obj``, so a collected message's recycled memory address can
    never inherit an earlier message's occurrence ID.
    """

    __slots__ = ("_entries",)

    def __init__(self) -> None:
        self._entries: dict[int, tuple[weakref.ref[Any], str]] = {}

    def get_or_mint(self, obj: Any) -> str:
        """Return the stable ephemeral occurrence ID for *obj*, minting one if absent."""
        key = id(obj)
        entries = self._entries
        existing = entries.get(key)
        if existing is not None and existing[0]() is obj:
            return existing[1]
        minted = f"ephemeral:{new_analytics_id()}"

        def _evict(
            dead: weakref.ref[Any],
            *,
            key: int = key,
            entries: dict[int, tuple[weakref.ref[Any], str]] = entries,
        ) -> None:
            current = entries.get(key)
            if current is not None and current[0] is dead:
                del entries[key]

        entries[key] = (weakref.ref(obj, _evict), minted)
        return minted

    def __len__(self) -> int:
        return len(self._entries)


def _canonical_json(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    except Exception:
        return str(value)


def _hosted_family_for(content: Content) -> str:
    if content.hosted_family:
        return content.hosted_family
    ctype = content.type
    if ctype.startswith("search_"):
        return HostedToolFamily.SEARCH
    if ctype.startswith("mcp_server_"):
        return HostedToolFamily.MCP
    if ctype.startswith("code_interpreter_"):
        return HostedToolFamily.CODE
    if ctype.startswith("image_generation_"):
        return HostedToolFamily.IMAGE
    if ctype.startswith("shell_"):
        return HostedToolFamily.SHELL
    return HostedToolFamily.GENERIC


def _hosted_call_id(content: Content) -> str:
    raw = content.image_id if content.type.startswith("image_generation_") else content.call_id
    return raw if isinstance(raw, str) else ""


def _arguments_mapping(value: Any) -> dict[str, Any]:
    if value is None:
        return {}
    if isinstance(value, Mapping):
        return {str(k): v for k, v in value.items()}
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except ValueError:
            return {"input": value}
        if isinstance(decoded, Mapping):
            return {str(k): v for k, v in decoded.items()}
        return {"input": decoded}
    return {"input": value}


def _hosted_call_arguments_json(content: Content) -> str:
    ctype = content.type
    if ctype == "shell_tool_call":
        args: dict[str, Any] = {}
        if content.commands is not None:
            args["commands"] = list(content.commands)
        if content.timeout_ms is not None:
            args["timeout_ms"] = content.timeout_ms
        if content.max_output_length is not None:
            args["max_output_length"] = content.max_output_length
        return _canonical_json(args) if args else _canonical_json(content.arguments)
    if ctype == "code_interpreter_tool_call":
        inputs = content.inputs or []
        code = "".join(item.text or "" for item in inputs if isinstance(item, Content) and item.type == "text")
        if code:
            nested_code = _arguments_mapping(code).get("code")
            return _canonical_json({"code": nested_code if isinstance(nested_code, str) else code})
        return _canonical_json(content.arguments)
    return _canonical_json(content.arguments)


def _parse_base64_data_uri_media_type(value: str) -> str | None:
    """Return the declared MIME type of an RFC 2397 ``data:<mime>;base64,<payload>`` URI."""
    if not value.startswith("data:"):
        return None
    header, sep, _payload = value.partition(",")
    if not sep or not header.endswith(";base64"):
        return None
    media_type = header[5:-7].split(";", 1)[0].strip()
    if "/" not in media_type or any(ch.isspace() for ch in media_type):
        return None
    return media_type


def _typed_media_mapping_mime(mapping: Mapping[Any, Any]) -> str | None:
    """Return the MIME type when *mapping* is a typed base64 or serialized data media object."""
    mtype = mapping.get("type")
    raw_media_type = mapping.get("media_type")
    if not isinstance(raw_media_type, str) or not raw_media_type.strip():
        return None
    media_type = raw_media_type.strip()
    if mtype == "base64" and isinstance(mapping.get("data"), str):
        return media_type
    if mtype == "data" and (
        isinstance(mapping.get("data"), (bytes, bytearray))
        or (isinstance(mapping.get("uri"), str) and _parse_base64_data_uri_media_type(mapping["uri"]) is not None)
    ):
        return media_type
    return None


def _project_structured_value(value: Any, *, media_types: list[str]) -> tuple[Any, bool]:
    """Recursively replace typed/binary media payloads with neutral placeholders without mutating *value*."""
    if isinstance(value, (bytes, bytearray)):
        media_types.append("application/octet-stream")
        return {"type": "media", "media_type": "application/octet-stream"}, False
    if isinstance(value, Content):
        if value.type in ("data", "uri"):
            mt = value.media_type or "binary"
            media_types.append(mt)
            return {"type": "media", "media_type": mt}, False
        nested_chunks: list[str] = []
        unrepresented = _extract_nested_content_text_and_media(
            value, text_chunks=nested_chunks, media_types=media_types
        )
        return "\n".join(nested_chunks), unrepresented
    if isinstance(value, Mapping):
        unrepresented = False
        if (media_type := _typed_media_mapping_mime(value)) is not None:
            media_types.append(media_type)
            projected: dict[str, Any] = {"type": "media", "media_type": media_type}
            for key, item in value.items():
                key_str = str(key)
                if key_str in ("type", "media_type", "data", "uri"):
                    continue
                proj_item, item_unrep = _project_structured_value(item, media_types=media_types)
                projected[key_str] = proj_item
                if item_unrep:
                    unrepresented = True
            return projected, unrepresented
        projected_map: dict[str, Any] = {}
        for key, item in value.items():
            proj_item, item_unrep = _project_structured_value(item, media_types=media_types)
            projected_map[str(key)] = proj_item
            if item_unrep:
                unrepresented = True
        return projected_map, unrepresented
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes, bytearray)):
        unrepresented = False
        projected_list: list[Any] = []
        for item in value:
            proj_item, item_unrep = _project_structured_value(item, media_types=media_types)
            projected_list.append(proj_item)
            if item_unrep:
                unrepresented = True
        return projected_list, unrepresented
    return value, False


def _extract_nested_content_text_and_media(
    value: Any,
    *,
    text_chunks: list[str],
    media_types: list[str],
) -> bool:
    """Extract visible text and structured media placeholders without binary bytes.

    Returns ``True`` if any nested item could not be faithfully represented.
    """
    if value is None:
        return False
    if isinstance(value, str):
        if value:
            text_chunks.append(value)
        return False
    if isinstance(value, Content):
        ctype = value.type
        if ctype == "text":
            if value.text:
                text_chunks.append(value.text)
            return False
        if ctype == "shell_command_output":
            out_parts = [chunk for chunk in (value.stdout, value.stderr) if isinstance(chunk, str) and chunk]
            if out_parts:
                text_chunks.append("\n".join(out_parts))
            else:
                meta_bits: list[str] = []
                if isinstance(value.exit_code, int) and not isinstance(value.exit_code, bool):
                    meta_bits.append(f"exit_code={value.exit_code}")
                if value.timed_out is True:
                    meta_bits.append("timed_out=true")
                if meta_bits:
                    text_chunks.append(f"[shell: {', '.join(meta_bits)}]")
            return False
        if ctype in ("data", "uri"):
            media_types.append(value.media_type or "binary")
            return False
        if ctype == "hosted_file":
            label = value.file_id or "file"
            text_chunks.append(f"[hosted_file: {label}]")
            return False
        if ctype == "hosted_vector_store":
            label = value.vector_store_id or "vector_store"
            text_chunks.append(f"[hosted_vector_store: {label}]")
            return False
        if ctype == "error":
            err = value.message or value.error_details or ""
            if err:
                text_chunks.append(err)
            return False
        if value.text:
            text_chunks.append(value.text)
            return False
        return True
    if isinstance(value, Mapping):
        projected, unrepresented = _project_structured_value(value, media_types=media_types)
        text_chunks.append(_canonical_json(projected))
        return unrepresented
    if isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
        unrepresented = False
        for item in value:
            if _extract_nested_content_text_and_media(item, text_chunks=text_chunks, media_types=media_types):
                unrepresented = True
        return unrepresented
    if isinstance(value, (bytes, bytearray)):
        media_types.append("application/octet-stream")
        return False
    text_chunks.append(str(value))
    return False


def _project_hosted_result_payload(content: Content) -> tuple[str, str, bool]:
    """Extract ``(text, media_type, unrepresented)`` from a canonical hosted tool result."""
    ctype = content.type
    text_chunks: list[str] = []
    media_types: list[str] = []
    unrepresented = ctype not in _KNOWN_HOSTED_RESULT_TYPES

    if ctype == "mcp_server_tool_result":
        payload: Any = content.output
    elif ctype in ("shell_tool_result", "code_interpreter_tool_result", "image_generation_tool_result"):
        payload = content.outputs
    elif content.result is not None:
        payload = content.result
    elif content.items is not None:
        payload = content.items
    elif content.message is not None:
        payload = content.message
    else:
        payload = None

    if _extract_nested_content_text_and_media(payload, text_chunks=text_chunks, media_types=media_types):
        unrepresented = True

    if (
        content.type in ("search_tool_result", "hosted_tool_result")
        and content.result is not None
        and content.items
        and _extract_nested_content_text_and_media(content.items, text_chunks=text_chunks, media_types=media_types)
    ):
        # Both result and structured items present: include items too without losing either.
        unrepresented = True

    deduped_media = ", ".join(dict.fromkeys(media_types))
    return "\n".join(text_chunks), deduped_media, unrepresented


def _safe_result_text_and_media(result: Any) -> tuple[str, str]:
    text_chunks: list[str] = []
    media_types: list[str] = []
    _extract_nested_content_text_and_media(result, text_chunks=text_chunks, media_types=media_types)
    return "\n".join(text_chunks), ", ".join(dict.fromkeys(media_types))


def _message_occurrence_id(message: Message, fallback_ids: FallbackIdMap | None) -> str:
    item_id = read_analytics_item_id(message.additional_properties)
    if item_id:
        return item_id
    if fallback_ids is not None:
        return fallback_ids.get_or_mint(message)
    return f"ephemeral:{new_analytics_id()}"


def _content_occurrence_id(content: Content, msg_id: str, index: int) -> str:
    item_id = read_analytics_item_id(content.additional_properties)
    if item_id:
        return item_id
    return f"{msg_id}:{index}"


def _read_hook_evidence(
    properties: Mapping[str, Any] | None,
) -> tuple[tuple[str, ...], str | None, str | None]:
    if not isinstance(properties, Mapping):
        return (), None, None
    raw = properties.get(TOOL_HOOK_EVIDENCE_KEY)
    if not isinstance(raw, Mapping):
        return (), None, None
    extra_raw = raw.get("hook_extra_context")
    extra = (
        tuple(item for item in extra_raw if isinstance(item, str) and item)
        if isinstance(extra_raw, (list, tuple))
        else ()
    )
    hook_override = raw.get("hook_override")
    extension_override = raw.get("extension_override")
    return (
        extra,
        hook_override if isinstance(hook_override, str) else None,
        extension_override if isinstance(extension_override, str) else None,
    )


def _positive_int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def message_source(message: Message, *, unmarked_user: EvidenceSource = "unknown") -> EvidenceSource:
    """Resolve message provenance before content overrides. Only evidence assumes unmarked users are human."""
    props = message.additional_properties
    if props.get(EXCLUDED_KEY):
        return "unknown"
    if props.get(HistoryMarkerKind.KEY) == HistoryMarkerKind.SUMMARY:
        return "summary"
    annotation = props.get(GROUP_ANNOTATION_KEY)
    if isinstance(annotation, Mapping) and (
        SUMMARY_OF_MESSAGE_IDS_KEY in annotation or SUMMARY_OF_GROUP_IDS_KEY in annotation
    ):
        return "summary"
    explicit = read_message_source(props)
    if explicit is not None:
        return explicit
    if message.role == "user":
        return "system_generated" if is_continuation_message(message) else unmarked_user
    if message.role == "assistant":
        return "assistant"
    if message.role in ("system", "developer"):
        return "system_generated"
    if message.role == "tool":
        return "untrusted_tool"
    return "unknown"


def _summary_coverage(message: Message) -> int | None:
    props = message.additional_properties
    if props.get(HistoryMarkerKind.KEY) == HistoryMarkerKind.SUMMARY:
        return _positive_int(props.get(SUMMARY_COVERS_MESSAGE_COUNT_KEY))
    annotation = props.get(GROUP_ANNOTATION_KEY)
    if isinstance(annotation, Mapping):
        orig_ids = annotation.get(SUMMARY_OF_MESSAGE_IDS_KEY)
        if isinstance(orig_ids, Sequence) and not isinstance(orig_ids, (str, bytes)):
            return len(orig_ids)
    return None


def _project_content(
    content: Content,
    *,
    msg_id: str,
    index: int,
    default_source: EvidenceSource,
    default_summary: bool,
    default_covers: int | None,
    expanded_shortcut: bool,
) -> tuple[EvidencePart | None, str | None]:
    ctype = content.type
    if ctype in _SKIPPED_CONTENT_TYPES:
        return None, None
    props = content.additional_properties
    occ_id = _content_occurrence_id(content, msg_id, index)
    prov = read_content_provenance(props)
    order = _positive_int(props.get(TOOL_INVOCATION_ORDER_KEY))

    if ctype == "text":
        if prov is not None:
            source = "system_generated" if (expanded_shortcut and prov.source == "human_user") else prov.source
            original_text = prov.original_text
            is_summary = source == "summary"
            covers = prov.covers_message_count
        elif expanded_shortcut:
            # Prompt shortcut expansion output is not raw human text; the
            # user's typed input is emitted as a separate human_user part.
            source = "system_generated"
            original_text = None
            is_summary = False
            covers = None
        else:
            source = default_source
            original_text = None
            is_summary = default_summary
            covers = default_covers
        return (
            EvidencePart(
                occurrence_id=occ_id,
                kind="text",
                source=source,
                text=content.text or "",
                original_text=original_text,
                is_summary=is_summary,
                covers_message_count=covers,
            ),
            None,
        )

    if ctype == "function_call":
        raw_kind = props.get(TOOL_CALL_KIND_METADATA_KEY)
        return (
            EvidencePart(
                occurrence_id=occ_id,
                kind="tool_call",
                source="assistant",
                tool_name=content.name or "",
                tool_kind=raw_kind if isinstance(raw_kind, str) else "",
                call_id=content.call_id or "",
                invocation_order=order,
                arguments_json=_canonical_json(content.arguments),
            ),
            None,
        )

    if ctype == "function_result":
        hook_ctx, hook_override, ext_override = _read_hook_evidence(props)
        raw_kind = props.get(TOOL_CALL_KIND_METADATA_KEY)
        payload: Any = content.items if content.items is not None else content.result
        res_text, res_media = _safe_result_text_and_media(payload)
        return (
            EvidencePart(
                occurrence_id=occ_id,
                kind="tool_result",
                source="untrusted_tool",
                text=res_text,
                tool_name=content.name or "",
                tool_kind=raw_kind if isinstance(raw_kind, str) else "",
                call_id=content.call_id or "",
                invocation_order=order,
                hook_context=hook_ctx,
                hook_override=hook_override,
                extension_override=ext_override,
                media_type=res_media,
            ),
            None,
        )

    if ctype in _HOSTED_CALL_TYPES:
        reason = "unrepresented_hosted_content" if ctype not in _KNOWN_HOSTED_CALL_TYPES else None
        return (
            EvidencePart(
                occurrence_id=occ_id,
                kind="hosted_tool_call",
                source="assistant",
                tool_name=content.tool_name or content.name or "",
                call_id=_hosted_call_id(content),
                invocation_order=order,
                arguments_json=_hosted_call_arguments_json(content),
                hosted_family=_hosted_family_for(content),
                provider=content.hosted_provider or "",
                server_name=content.server_name or "",
            ),
            reason,
        )

    if ctype in _HOSTED_RESULT_TYPES:
        text, media_type, unrepresented = _project_hosted_result_payload(content)
        return (
            EvidencePart(
                occurrence_id=occ_id,
                kind="hosted_tool_result",
                source="untrusted_tool",
                text=text,
                tool_name=content.tool_name or content.name or "",
                call_id=_hosted_call_id(content),
                invocation_order=order,
                media_type=media_type,
                hosted_family=_hosted_family_for(content),
                provider=content.hosted_provider or "",
            ),
            "unrepresented_hosted_content" if unrepresented else None,
        )

    if ctype in ("data", "uri"):
        # Never capture raw image/binary bytes into approval evidence snapshots.
        return (
            EvidencePart(
                occurrence_id=occ_id,
                kind="media",
                source=prov.source if prov is not None else default_source,
                media_type=content.media_type or "",
            ),
            None,
        )

    kind: EvidencePartKind = "other"
    return (
        EvidencePart(
            occurrence_id=occ_id,
            kind=kind,
            source=prov.source if prov is not None else default_source,
            text=content.text or "",
        ),
        "unrepresented_content" if not content.text else None,
    )


def _project_message_with_reasons(
    message: Message,
    *,
    fallback_ids: FallbackIdMap | None = None,
) -> tuple[EvidenceMessage, tuple[str, ...]]:
    props = message.additional_properties
    excluded = bool(props.get(EXCLUDED_KEY))
    msg_id = _message_occurrence_id(message, fallback_ids)
    typed_text_raw = props.get(HistoryMarkerKind.TYPED_TEXT_KEY)
    typed_text = typed_text_raw if isinstance(typed_text_raw, str) and typed_text_raw and not excluded else None
    msg_source = message_source(message, unmarked_user="human_user")
    is_summary = msg_source == "summary"
    covers = _summary_coverage(message) if is_summary else None

    parts: list[EvidencePart] = []
    incompleteness: list[str] = []
    if typed_text is not None:
        parts.append(
            EvidencePart(
                occurrence_id=f"{msg_id}:typed",
                kind="text",
                source="human_user",
                text=typed_text,
            )
        )
    for idx, content in enumerate(message.contents):
        part, reason = _project_content(
            content,
            msg_id=msg_id,
            index=idx,
            default_source=msg_source,
            default_summary=is_summary,
            default_covers=covers,
            expanded_shortcut=typed_text is not None,
        )
        if part is not None:
            parts.append(part)
        if reason is not None and reason not in incompleteness:
            incompleteness.append(reason)

    return (
        EvidenceMessage(
            occurrence_id=msg_id,
            role=str(message.role or ""),
            source=msg_source,
            parts=tuple(parts),
            is_summary=is_summary,
            excluded_in_wire=excluded,
        ),
        tuple(incompleteness),
    )


def _project_messages_with_reasons(
    messages: Sequence[Message],
    *,
    fallback_ids: FallbackIdMap | None = None,
) -> tuple[tuple[EvidenceMessage, ...], tuple[str, ...]]:
    projected_messages: list[EvidenceMessage] = []
    reasons: list[str] = []
    for msg in messages:
        projected, msg_reasons = _project_message_with_reasons(msg, fallback_ids=fallback_ids)
        projected_messages.append(projected)
        if projected.excluded_in_wire and "excluded_message_in_wire" not in reasons:
            reasons.append("excluded_message_in_wire")
        for reason in msg_reasons:
            if reason not in reasons:
                reasons.append(reason)
    return tuple(projected_messages), tuple(reasons)


def project_response_messages(
    messages: Sequence[Message],
    *,
    fallback_ids: FallbackIdMap | None = None,
) -> tuple[tuple[EvidenceMessage, ...], tuple[str, ...]]:
    """Project landed response messages and incompleteness reasons for service-prefix advance."""
    return _project_messages_with_reasons(messages, fallback_ids=fallback_ids)


def extract_service_handle(
    options: Mapping[str, Any] | None,
    *,
    force_stateless: bool = False,
) -> str | None:
    """Return the unambiguous wire-effective service conversation handle, if any."""
    return resolve_effective_conversation_handle(
        options,
        force_stateless=force_stateless,
        ignored_handle=LOCAL_HISTORY_CONVERSATION_ID,
    ).handle


def project_prepared_request(
    messages: Sequence[Message],
    *,
    wire_options: Mapping[str, Any] | None = None,
    service_prefix: ServicePrefixState | None = None,
    scope_fingerprint: str | None = None,
    request_id: str | None = None,
    fallback_ids: FallbackIdMap | None = None,
    force_stateless: bool = False,
) -> RequestEvidenceSnapshot:
    """Project post-prepare wire messages + service prefix state into a frozen snapshot."""
    req_id = request_id or new_analytics_id()
    delta_messages, delta_reasons = _project_messages_with_reasons(messages, fallback_ids=fallback_ids)

    completeness: EvidenceCompleteness = "incomplete" if delta_reasons else "complete"
    reasons: list[str] = list(delta_reasons)

    handle_resolution = resolve_effective_conversation_handle(
        wire_options,
        force_stateless=force_stateless,
        ignored_handle=LOCAL_HISTORY_CONVERSATION_ID,
    )
    service_handle = handle_resolution.handle
    prefix_snapshot_id: str | None = None
    is_service_continuation = handle_resolution.is_continuation
    all_messages = delta_messages

    if handle_resolution.ambiguous:
        completeness, merged_reasons = merge_completeness(
            ("incomplete", ("ambiguous_service_handle",)),
            (completeness, reasons),
        )
        reasons = list(merged_reasons)
    elif service_handle is not None:
        if (
            service_prefix is not None
            and service_prefix.handle == service_handle
            and scope_fingerprint is not None
            and service_prefix.scope_fingerprint == scope_fingerprint
        ):
            confirmed = service_prefix.confirmed_snapshot
            prefix_snapshot_id = confirmed.request_id
            all_messages = (*confirmed.messages, *delta_messages)
            completeness, merged_reasons = merge_completeness(
                (confirmed.completeness, confirmed.incompleteness_reasons),
                (completeness, reasons),
            )
            reasons = list(merged_reasons)
        else:
            completeness, merged_reasons = merge_completeness(
                ("incomplete", ("prefix_unavailable",)),
                (completeness, reasons),
            )
            reasons = list(merged_reasons)

    return RequestEvidenceSnapshot(
        request_id=req_id,
        messages=all_messages,
        completeness=completeness,
        incompleteness_reasons=tuple(reasons),
        service_handle=service_handle,
        scope_fingerprint=scope_fingerprint,
        is_service_continuation=is_service_continuation,
        prefix_snapshot_id=prefix_snapshot_id,
    )


def project_pending_response_prefixes(
    response_messages: Sequence[Message],
    *,
    target_calls: Sequence[Content],
    fallback_ids: FallbackIdMap | None = None,
) -> dict[int, PendingResponsePrefix]:
    """Map each target call's ``id(content)`` to preceding observed parts in *response_messages*.

    Includes preceding assistant narration and already-executed provider-hosted tool
    calls/results in true emission order, along with any projection incompleteness
    reasons. Never includes sibling local ``function_call`` items, local
    ``function_result`` items, or any content after the target call.
    """
    target_ids = {id(call) for call in target_calls}
    if not target_ids:
        return {}
    observed: list[EvidencePart] = []
    reasons: list[str] = []
    prefixes: dict[int, PendingResponsePrefix] = {}
    for msg in response_messages:
        msg_id = _message_occurrence_id(msg, fallback_ids)
        is_assistant = msg.role == "assistant"
        for idx, content in enumerate(msg.contents):
            content_identity = id(content)
            if content_identity in target_ids:
                prefixes[content_identity] = PendingResponsePrefix(
                    parts=tuple(observed),
                    incompleteness_reasons=tuple(reasons),
                )
                if len(prefixes) == len(target_ids):
                    return prefixes
                continue
            ctype = content.type
            if ctype in ("function_call", "function_result"):
                continue
            if ctype == "text" and (not is_assistant or not content.text):
                continue
            if not is_assistant and ctype not in _HOSTED_CALL_TYPES and ctype not in _HOSTED_RESULT_TYPES:
                continue
            part, reason = _project_content(
                content,
                msg_id=msg_id,
                index=idx,
                default_source="assistant",
                default_summary=False,
                default_covers=None,
                expanded_shortcut=False,
            )
            if part is not None:
                observed.append(part)
            if reason is not None and reason not in reasons:
                reasons.append(reason)
    return prefixes


def unavailable_request_snapshot(reason: str, *, request_id: str | None = None) -> RequestEvidenceSnapshot:
    """Construct a frozen ``evidence_unavailable`` snapshot with *reason*."""
    return RequestEvidenceSnapshot(
        request_id=request_id or new_analytics_id(),
        messages=(),
        completeness="evidence_unavailable",
        incompleteness_reasons=(reason,) if reason else (),
    )
