# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Token counting for compaction and tool output budgets."""

from __future__ import annotations

import re

TOKEN_UNITS_PER_TOKEN = 100
"""Fixed-point scale for accumulating estimates without per-chunk rounding."""

MIN_UNITS_PER_CHAR = 25
"""Every character contributes at least a quarter token."""

_CJK_IDEOGRAPH_RANGES = (
    (0x4E00, 0x9FFF),  # CJK Unified Ideographs
    (0x3400, 0x4DBF),  # CJK Unified Ideographs Extension A
    (0x20000, 0x2A6DF),  # CJK Unified Ideographs Extension B
    (0xF900, 0xFAFF),  # CJK Compatibility Ideographs
    (0x2F800, 0x2FA1F),  # CJK Compatibility Ideographs Supplement
)
_CJK_IDEOGRAPH_RUN = re.compile(
    "[" + "".join(f"{chr(first)}-{chr(last)}" for first, last in _CJK_IDEOGRAPH_RANGES) + "]+"
)
_SCAN_CHARS = 16_384


def tokens_from_units(units: int) -> int:
    """Round a complete estimate once, charging at least one token even for empty text."""
    return max(1, units // TOKEN_UNITS_PER_TOKEN)


class MixedLanguageTokenizer:
    """Fast character-ratio token estimator for mixed CJK and other text.

    A CJK ideograph counts 0.6 tokens and any other character 0.25.
    """

    def count_tokens(self, text: str) -> int:
        return tokens_from_units(self.count_token_units(text))

    def count_token_units(self, text: str) -> int:
        """Return additive hundredths of a token, with zero for empty text.

        Sum these units across chunks before comparing with a token budget
        multiplied by ``TOKEN_UNITS_PER_TOKEN``. No fractional estimate is
        lost or charged again at a chunk boundary.
        """
        # Counted in C: compaction estimates whole conversations on the event
        # loop, where a per-character Python loop held it for seconds.
        units = len(text) * MIN_UNITS_PER_CHAR
        if text.isascii():
            return units
        if len(text) <= _SCAN_CHARS:
            ideographs = sum(map(len, _CJK_IDEOGRAPH_RUN.findall(text)))
        else:
            # Alternating scripts can yield a match for every other character.
            # Bound the temporary list without copying slices. A run split at a
            # boundary contributes the same total length across the two scans.
            ideographs = 0
            for start in range(0, len(text), _SCAN_CHARS):
                ideographs += sum(map(len, _CJK_IDEOGRAPH_RUN.findall(text, start, start + _SCAN_CHARS)))
        return units + ideographs * 35
