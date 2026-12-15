# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Parser-independent representation for the shared shell policy matcher."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from tree_sitter import Node


def covered(node: Node, data: bytes, blanks: bytes) -> bool:
    """Require ordered child spans and account for every gap in the parent."""
    offset = node.start_byte
    for child in node.children:
        if (
            child.is_missing
            or not offset <= child.start_byte < child.end_byte <= node.end_byte
            or data[offset : child.start_byte].strip(blanks)
        ):
            return False
        offset = child.end_byte
    return not data[offset : node.end_byte].strip(blanks)


@dataclass(frozen=True, slots=True)
class CommandNode:
    source_span: tuple[int, int]
    argv: tuple[str, ...] | None
    prefix: tuple[str, ...]
    text: str
    trailing_literals: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class LiteralHeredoc:
    """Byte ranges for a verified quoted redirect and its body through the closing delimiter."""

    redirect_span: tuple[int, int]
    body_span: tuple[int, int]


class SourceCoverage(StrEnum):
    """How much source the parser accounts for with supported syntax and static argv."""

    UNPARSED = "unparsed"
    PARTIAL = "partial"
    COMPLETE = "complete"


@dataclass(frozen=True, slots=True)
class Analysis:
    coverage: SourceCoverage
    executable_nodes: tuple[CommandNode, ...]
    unsupported: tuple[str, ...]
    literal_heredocs: tuple[LiteralHeredoc, ...] = ()
    subshell_suffixes: tuple[tuple[int, int], ...] = ()
    arithmetic_shift_spans: tuple[tuple[int, int], ...] = ()

    @property
    def syntax_valid(self) -> bool:
        return self.coverage is not SourceCoverage.UNPARSED

    @property
    def source_complete(self) -> bool:
        return self.coverage is SourceCoverage.COMPLETE

    @property
    def coverage_complete(self) -> bool:
        return self.source_complete and not self.unsupported
