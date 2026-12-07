# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Registry of supported MCP configuration sources."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from .antigravity import AntigravitySource
from .claude_code import ClaudeCodeSource
from .codex import CodexSource
from .opencode import OpenCodeSource
from .pi import PiSource
from .zcode import ZCodeSource

if TYPE_CHECKING:
    from collections.abc import Sequence

    from .contracts import ImportContext, McpImportSource

logger = logging.getLogger(__name__)
IMPORT_SOURCES: tuple[McpImportSource, ...] = (
    AntigravitySource(),
    CodexSource(),
    ClaudeCodeSource(),
    OpenCodeSource(),
    PiSource(),
    ZCodeSource(),
)


def detected_sources(ctx: ImportContext, sources: Sequence[McpImportSource] | None = None) -> list[McpImportSource]:
    found: list[McpImportSource] = []
    for source in IMPORT_SOURCES if sources is None else sources:
        try:
            if source.detect(ctx):
                found.append(source)
        except Exception:
            logger.exception("Looking for %s's MCP configuration failed", source.display_name)
    return found
