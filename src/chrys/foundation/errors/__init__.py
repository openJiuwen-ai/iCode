# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Error classification and formatting shared by every layer.

Provider and network failures are classified here, once: retry policy
(:func:`is_retryable`), semantic predicates and user-facing descriptions all
read :func:`classify_error`.  Don't add another classification walk or phrase
table elsewhere.  :func:`clean_error_message` stays the raw English text for
the model, ACP and headless output; log sinks use
:func:`format_exception_log_summary` / :func:`format_exception_traceback_for_log`.
"""

from __future__ import annotations

from ._legacy import RETRYABLE_STATUS_CODES, RETRYABLE_TYPE_NAMES
from ._walk import iter_explicit_graph
from .classify import (
    ErrorClassification,
    classify_error,
    context_overflow_limit,
    invalidates_continuation_token,
    is_blank_response,
    is_context_overflow,
    is_read_timeout,
    is_retryable,
    is_thinking_binding_rejection,
    may_be_context_overflow,
)
from .facts import failure_facts
from .formatting import EMPTY_EXCEPTION_MESSAGES, clean_error_message
from .kinds import ErrorKind, TimeoutPhase
from .network import RETRYABLE_PHRASES, is_deterministic_connection_error
from .provider import (
    NON_RETRYABLE_PROVIDER_ERROR_CODES,
    ContinuationVerdictError,
    ProviderResponseError,
    ProviderSignal,
    in_band_failure_retryable,
)
from .redaction import (
    REDACTED,
    format_exception_diagnostic,
    format_exception_log_summary,
    format_exception_traceback_for_log,
    redact_http_header_value,
    redact_http_headers,
    redact_sensitive_text,
    redact_single_line_log_text,
    redact_structured_log_data,
    redact_url_for_http_log,
    redact_url_for_log,
    safe_exception_text,
)
from .route import ROUTE_EXTENSION_KEY, Origin, RouteFacts, origin_of, route_of

__all__ = [
    "EMPTY_EXCEPTION_MESSAGES",
    "NON_RETRYABLE_PROVIDER_ERROR_CODES",
    "REDACTED",
    "RETRYABLE_PHRASES",
    "RETRYABLE_STATUS_CODES",
    "RETRYABLE_TYPE_NAMES",
    "ROUTE_EXTENSION_KEY",
    "ContinuationVerdictError",
    "ErrorClassification",
    "ErrorKind",
    "Origin",
    "ProviderResponseError",
    "ProviderSignal",
    "RouteFacts",
    "TimeoutPhase",
    "classify_error",
    "clean_error_message",
    "context_overflow_limit",
    "failure_facts",
    "format_exception_diagnostic",
    "format_exception_log_summary",
    "format_exception_traceback_for_log",
    "in_band_failure_retryable",
    "invalidates_continuation_token",
    "is_blank_response",
    "is_context_overflow",
    "is_deterministic_connection_error",
    "is_read_timeout",
    "is_retryable",
    "is_thinking_binding_rejection",
    "iter_explicit_graph",
    "may_be_context_overflow",
    "origin_of",
    "redact_http_header_value",
    "redact_http_headers",
    "redact_sensitive_text",
    "redact_single_line_log_text",
    "redact_structured_log_data",
    "redact_url_for_http_log",
    "redact_url_for_log",
    "route_of",
    "safe_exception_text",
]
