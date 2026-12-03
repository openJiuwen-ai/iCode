# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read-only, best-effort import of user-level MCP connections.

Importers intentionally target only the low-hanging fruit: stable, user-level
connection settings (``command``/``args``/``env``/``cwd`` and ``url``/``headers``),
always emitted as disabled drafts with escaped template delimiters. Harmless
unsupported variable, file, or command references are preserved as literals with
field-level warnings for in-place editing, while invalid entries, unsupported
transports, and unrepresentable values are isolated as per-entry refusals.
Importers do not track full source-app schemas, project scopes, permissions,
timeouts, or read-time compatibility shims — unconsumed fields surface as
``NOT_IMPORTED`` warnings so importers stay decoupled from upstream app churn.
"""

from __future__ import annotations

from .contracts import (
    FieldOrigin,
    ImportContext,
    ImportWarning,
    McpImportCandidate,
    McpImportResult,
    McpImportSource,
    McpSourceError,
    Problem,
    SourceErrorKind,
    WarningKind,
)
from .registry import IMPORT_SOURCES, detected_sources

__all__ = [
    "IMPORT_SOURCES",
    "FieldOrigin",
    "ImportContext",
    "ImportWarning",
    "McpImportCandidate",
    "McpImportResult",
    "McpImportSource",
    "McpSourceError",
    "Problem",
    "SourceErrorKind",
    "WarningKind",
    "detected_sources",
]
