# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Helpers for converting private rejection metadata into public result metadata."""

from __future__ import annotations

from typing import Any

from chrys.foundation.tool_result_metadata import (
    TOOL_ERROR_KIND_METADATA_KEY,
    TOOL_ERROR_MESSAGE_METADATA_KEY,
    TOOL_FAILED_METADATA_KEY,
)
from chrys.service.agent_middleware._metadata_keys import (
    _HOOK_CONFIRMATION_KEY,
    _REJECTION_MESSAGE_KEY,
    _REJECTION_SOURCE_KEY,
)
from chrys.service.agent_middleware.events.result_persistence import RESULT_APPROVAL_METADATA_KEY


def rejection_result_metadata(metadata: Any) -> dict[str, Any]:
    """Return public metadata for a rejected, unanswered or invalidated approval."""
    source = rejection_source(metadata) or "user"
    message = rejection_message(metadata, source)
    result: dict[str, Any] = {
        TOOL_FAILED_METADATA_KEY: True,
        TOOL_ERROR_MESSAGE_METADATA_KEY: message,
    }
    if source in {"hook", "sandbox"}:
        result[TOOL_ERROR_KIND_METADATA_KEY] = f"{source}_denied"
    elif source == "approval_invalidated":
        result[TOOL_ERROR_KIND_METADATA_KEY] = "approval_invalidated"
    elif source == "approval_unanswered":
        result[TOOL_ERROR_KIND_METADATA_KEY] = "approval_rejected"
    else:
        result[RESULT_APPROVAL_METADATA_KEY] = "user_rejected"
        result[TOOL_ERROR_KIND_METADATA_KEY] = "approval_rejected"
    return result


def rejection_source(metadata: Any) -> str:
    """Return the private rejection source when present."""
    if not isinstance(metadata, dict):
        return ""
    source = metadata.get(_REJECTION_SOURCE_KEY)
    return source if source in {"user", "hook", "sandbox", "approval_invalidated", "approval_unanswered"} else ""


def hook_confirmation(metadata: Any) -> str:
    """How the hook's ``ask`` that stopped the call ended (``declined``, ``timed_out`` or
    ``unavailable``); empty when no ``ask`` stopped it."""
    if not isinstance(metadata, dict):
        return ""
    outcome = metadata.get(_HOOK_CONFIRMATION_KEY)
    return outcome if isinstance(outcome, str) else ""


def rejection_message(metadata: Any, source: str) -> str:
    """Return the private rejection message or a source-specific fallback."""
    if isinstance(metadata, dict):
        message = metadata.get(_REJECTION_MESSAGE_KEY)
        if isinstance(message, str) and message:
            return message
    if source == "hook":
        return "Tool execution was blocked by hook."
    if source == "sandbox":
        return "Tool execution was blocked by sandbox."
    if source == "approval_invalidated":
        return "Tool arguments changed after approval."
    if source == "approval_unanswered":
        return "Approval request ended without a decision."
    return "Tool execution was rejected by user."
