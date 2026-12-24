# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for shared tool-output cleaning and truncation."""

from __future__ import annotations

import pytest

from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.foundation.text.tool_output import (
    process_carriage_returns,
    strip_ansi,
    truncate_content_texts,
    truncate_output,
)

_tokenizer = MixedLanguageTokenizer()


@pytest.mark.parametrize(
    ("text", "budget"),
    [
        ("\n".join(f"line {index}" for index in range(500)), 100),
        ("{" + '"value":"' + "x" * 20_000 + '"}', 100),
        ("中" * 10_000, 100),
        (("中abc" * 5_000), 100),
    ],
    # Explicit ids: the raw values would become 20k-120k char test IDs, and
    # pytest exports the ID via PYTEST_CURRENT_TEST, which Windows caps at
    # 32767 chars.
    ids=["many-lines", "long-json-line", "cjk", "mixed-cjk-ascii"],
)
@pytest.mark.parametrize("suffix", ["", "[Full output saved to: /tmp/result.txt]"])
def test_truncate_output_is_a_hard_bound(text: str, budget: int, suffix: str) -> None:
    result = truncate_output(text, budget, truncation_suffix=suffix)

    assert _tokenizer.count_tokens(result) <= budget
    assert "truncated" in result


@pytest.mark.parametrize("budget", [1, 10, 50])
def test_truncate_output_is_total_for_positive_tiny_budgets(budget: int) -> None:
    result = truncate_output("x" * 10_000, budget, truncation_suffix="[suffix-too-large-for-tiny-budget]")

    assert _tokenizer.count_tokens(result) <= budget


def test_truncate_output_rejects_zero_budget() -> None:
    with pytest.raises(ValueError, match="at least 1"):
        truncate_output("large", 0)


def test_suffix_is_only_added_when_truncation_occurs() -> None:
    assert truncate_output("short", 100, truncation_suffix="[suffix]") == "short"


def test_in_budget_text_is_unchanged_when_suffix_would_not_fit() -> None:
    text = "中" * 132

    result = truncate_output(text, 100, truncation_suffix="[path notice]" * 100)

    assert _tokenizer.count_tokens(text) <= 100
    assert result == text


def test_single_giant_line_preserves_head_and_tail_payload() -> None:
    text = "HEAD" + "x" * 10_000 + "TAIL"
    result = truncate_output(text, 100)

    assert result.startswith("HEAD")
    assert result.endswith("TAIL")
    assert "truncated" in result
    assert _tokenizer.count_tokens(result) <= 100


@pytest.mark.parametrize("blank", [1, 2])
def test_empty_boundary_lines_do_not_hide_a_giant_payload(blank: int) -> None:
    text = "\n" * blank + "a" * 200 + "\n" * (blank + 1)
    result = truncate_output(text, 24, truncation_suffix="[saved]")
    assert result.startswith("\n" * blank + "a") and result.endswith("a" + "\n" * (blank + 1))
    assert "[saved]" in result
    assert _tokenizer.count_tokens(result) <= 24


@pytest.mark.parametrize(
    ("body", "ratio"),
    [("", 1 / 3), ("ERROR\n", 1 / 3), ("ERROR\n", 1.0)],
)
def test_unreachable_text_does_not_expand_blank_lines_to_fill_the_budget(body: str, ratio: float) -> None:
    text = "\n" * 50_000 + body + ("\n" * 50_000 if ratio < 1 else "")
    result = truncate_output(text, 200, head_ratio=ratio, truncation_suffix="[saved]")
    assert " lines " in result and "[saved]" in result
    assert _tokenizer.count_tokens(result) < 50


def test_character_search_bounds_candidates_before_assembling_them(monkeypatch: pytest.MonkeyPatch) -> None:
    lengths: list[int] = []
    count = MixedLanguageTokenizer.count_token_units

    def measure(self: MixedLanguageTokenizer, text: str) -> int:
        lengths.append(len(text))
        return count(self, text)

    monkeypatch.setattr(MixedLanguageTokenizer, "count_token_units", measure)
    result = truncate_output("x" * 100_000, 100)
    # Even 403 ASCII characters fit after rounding. Only the original
    # estimate needs the entire line, the search also includes its marker.
    assert len(result) == 403
    assert lengths[0] == 100_000 and max(lengths[1:]) < 500


def test_content_truncation_counts_giant_block_once(monkeypatch: pytest.MonkeyPatch) -> None:
    line = "中x" * 25_000
    text = f"{line}\n{line}"
    scanned: list[int] = []
    count = MixedLanguageTokenizer.count_token_units

    def measure(self: MixedLanguageTokenizer, value: str) -> int:
        if len(value) >= len(line):
            scanned.append(len(value))
        return count(self, value)

    monkeypatch.setattr(MixedLanguageTokenizer, "count_token_units", measure)
    result = truncate_content_texts(["abc", "1234", text, "tail"], 100)
    assert result is not None and result[:2] == ["abc", "1234"] and result[3] is None
    assert result[2] and "estimated 42500 tokens total" in result[2]
    assert _tokenizer.count_tokens("\n".join(value for value in result if value is not None)) <= 100
    assert scanned == [len(text)]


def test_line_truncation_preserves_complete_lines_and_ratio() -> None:
    lines = [f"line {index}" for index in range(500)]
    result = truncate_output("\n".join(lines), 100)
    payload_lines = [line for line in result.splitlines() if "truncated" not in line]

    assert all(line in lines for line in payload_lines)
    marker_index = next(index for index, line in enumerate(result.splitlines()) if "truncated" in line)
    assert len(result.splitlines()[marker_index + 1 :]) > marker_index


@pytest.mark.parametrize("ending", ["", "\n"])
def test_large_lf_log_only_splits_complete_boundary_lines(ending: str) -> None:
    class LargeLog(str):
        def splitlines(self, keepends: bool = False) -> list[str]:
            raise AssertionError("the entire log was split")

    text = LargeLog("HEAD\n" + "x\n" * 20_000 + "TAIL" + ending)
    result = truncate_output(text, 40, truncation_suffix="[saved]")
    head, tail = result.split("\n[saved]\n")
    payload, marker = head.rsplit("\n", 1)
    omitted = 20_002 - len(payload.splitlines()) - len(tail.splitlines())
    assert marker == f"[...truncated {omitted} lines (estimated 10002 tokens total)...]"
    assert payload.startswith("HEAD\n") and tail.endswith("\nTAIL")
    assert _tokenizer.count_tokens(result) <= 40


@pytest.mark.parametrize("separator", ["\n", "\r\n", "\v", "\x1c", "\x85", "\u2028"])
def test_large_midline_is_never_partially_included(separator: str) -> None:
    text = separator.join(("HEAD", "x" * 40_000, "TAIL"))
    estimate = _tokenizer.count_tokens(text)
    assert truncate_output(text, 40) == f"HEAD\n[...truncated 1 lines (estimated {estimate} tokens total)...]\nTAIL"


def test_shrinking_many_fractional_lines_does_not_rescan_the_result(monkeypatch: pytest.MonkeyPatch) -> None:
    text = "\n".join(["中中aaa"] * 2000)
    count = MixedLanguageTokenizer.count_token_units
    scanned = 0

    def measure(self: MixedLanguageTokenizer, value: str) -> int:
        nonlocal scanned
        scanned += len(value)
        return count(self, value)

    monkeypatch.setattr(MixedLanguageTokenizer, "count_token_units", measure)
    result = truncate_output(text, 2000)
    assert "[...truncated 1098 lines (estimated 4399 tokens total)...]" in result
    assert _tokenizer.count_tokens(result) <= 2000
    assert scanned < 4 * len(text)


def test_crlf_normalization_does_not_claim_zero_lines_were_truncated() -> None:
    lines = ["aaaaaaa"] * 100
    text = "\r\n".join(lines)
    assert truncate_output(text, 220) == "\n".join(lines)
    assert truncate_output(text, 220, truncation_suffix="[saved]") == "\n".join([*lines, "[saved]"])


def test_normalized_lines_need_no_room_for_an_unused_marker() -> None:
    lines = ["中中中"] * 100
    text = "\r\n".join(lines)
    assert truncate_output(text, 214) == "\n".join(lines)
    assert "truncated" in truncate_output(text, 214, force_truncation=True)


def test_crlf_normalization_checks_the_full_budget_before_reserving_a_marker() -> None:
    lines = ["aaaaaaa"] * 1000
    text = "\r\n".join(lines)
    normalized = "\n".join(lines)
    assert _tokenizer.count_tokens(normalized) == 1999
    assert truncate_output(text, 2000) == normalized
    assert truncate_content_texts([text], 2000) == [normalized]
    assert truncate_output(text, 2002, truncation_suffix="[saved]") == normalized + "\n[saved]"
    bounded = truncate_output(text, 2000, truncation_suffix="[saved]")
    assert "[saved]" in bounded and "truncated" in bounded
    assert _tokenizer.count_tokens(bounded) <= 2000


def test_single_line_fits_after_crlf_normalization() -> None:
    body = "x" * 8002
    assert truncate_output(body + "\r\n", 2000) == body


def test_non_additive_join_is_recounted() -> None:
    text = "\n".join(["中" * 10 for _ in range(100)])
    result = truncate_output(text, 50, truncation_suffix="中" * 10)

    assert _tokenizer.count_tokens(result) <= 50


def test_truncate_content_texts_returns_none_when_aggregate_fits() -> None:
    assert truncate_content_texts(["one", "two"], 100) is None


def test_large_aggregate_fits_without_widening_an_ascii_block(monkeypatch: pytest.MonkeyPatch) -> None:
    ascii_text = "a" * 100_000
    count = MixedLanguageTokenizer.count_token_units

    def measure(self: MixedLanguageTokenizer, value: str) -> int:
        assert value.isascii() or len(value) <= len(ascii_text)
        return count(self, value)

    monkeypatch.setattr(MixedLanguageTokenizer, "count_token_units", measure)
    assert truncate_content_texts([ascii_text, "🙂"], 25_000) is None
    assert truncate_content_texts([ascii_text, "中中"], 25_000) is not None


def test_large_aggregate_stops_measuring_at_certain_overflow(monkeypatch: pytest.MonkeyPatch) -> None:
    unused = "中" * 40_000
    count = MixedLanguageTokenizer.count_token_units

    def measure(self: MixedLanguageTokenizer, value: str) -> int:
        assert value is not unused
        return count(self, value)

    monkeypatch.setattr(MixedLanguageTokenizer, "count_token_units", measure)
    result = truncate_content_texts(["字" * 40_000, unused], 20_000)
    assert result is not None and result[1] is None


def test_truncation_counts_empty_blocks_and_fractional_prefixes() -> None:
    texts = ["", "中", "a" * 300]
    assert truncate_content_texts(texts, 22, truncation_suffix="注") == [
        "",
        "[...truncated ~1 chars (estimated 1 tokens total)...]",
        None,
    ]
    assert truncate_content_texts(texts, 23, truncation_suffix="注") == [
        "",
        "中",
        "a" * 10 + "\n[...truncated ~270 chars (estimated 75 tokens total)...]\n注\n" + "a" * 20,
    ]


def test_truncation_includes_separators_before_rounding_the_lower_bound() -> None:
    assert truncate_content_texts(["", "", " " * 81], 20) is None
    assert truncate_content_texts(["", "", " " * 82], 20) is not None
    assert truncate_content_texts(["", "", "中" * 81], 20) is not None


def test_truncation_does_not_recount_every_retained_prefix(monkeypatch: pytest.MonkeyPatch) -> None:
    measured_chars = 0
    count = MixedLanguageTokenizer.count_token_units

    def measure(self: MixedLanguageTokenizer, text: str) -> int:
        nonlocal measured_chars
        measured_chars += len(text)
        return count(self, text)

    texts = ["编译完成 " + "a" * 26] * 1200
    monkeypatch.setattr(MixedLanguageTokenizer, "count_token_units", measure)
    result = truncate_content_texts(texts, 8000)
    assert result is not None
    assert result[:848] == texts[:848]
    assert result[848] and "truncated" in result[848]
    assert result[849:] == [None] * (len(texts) - 849)
    # Includes the per-item markers and final verification.
    assert measured_chars < 10 * sum(map(len, texts))

    measured_chars = 0
    result = truncate_content_texts(["x" * 4000, "🙂" * 100_000], 100)
    assert result is not None and result[1] is None
    assert measured_chars < 100_000


def test_truncate_content_texts_preserves_shape_and_one_marker() -> None:
    texts = ["x" * 31_960, "second item" * 10, "third item" * 10]
    result = truncate_content_texts(texts, 8_000, truncation_suffix="[spill notice]")

    assert result is not None
    assert len(result) == len(texts)
    assert result[0] is not None
    assert result[1:] == [None, None]
    joined = "\n".join(value for value in result if value is not None)
    assert joined.count("truncated") == 1
    assert "[2 further text items omitted.]" in joined
    assert _tokenizer.count_tokens(joined) <= 8_000


def test_first_truncation_slot_has_no_phantom_prefix_cost() -> None:
    result = truncate_content_texts(["中" * 1_000, "tail"], 100)

    assert result is not None
    assert result[0] is not None
    assert _tokenizer.count_tokens(result[0]) > 90
    assert _tokenizer.count_tokens(result[0]) <= 100


def test_multi_item_truncation_forces_omission_footer_when_current_item_fits() -> None:
    first = "中" * 132

    result = truncate_content_texts([first, "x" * 10_000], 100)

    assert result is not None
    assert result[0] is not None
    assert result[0] != first
    assert "truncated" in result[0]
    assert "[1 further text items omitted.]" in result[0]
    assert result[1] is None
    assert _tokenizer.count_tokens(result[0]) <= 100


def test_keep_whole_r9_literal_counterexample_uses_complete_join_count() -> None:
    # Each part rounds down by most of a token, so the joined text counts one more than its parts.
    first = "中" * 23
    suffix = "x" * 255 + "中" * 2
    marker = f"[...truncated ~{len(first)} chars (estimated {_tokenizer.count_tokens(first)} tokens total)...]"
    fixed_footer = "\n".join((marker, "[1 further text items omitted.]", suffix))

    assert _tokenizer.count_tokens(first) == 13
    assert _tokenizer.count_tokens(fixed_footer) == 86
    assert _tokenizer.count_tokens(first) + _tokenizer.count_tokens("\n") + _tokenizer.count_tokens(fixed_footer) == 100
    assert _tokenizer.count_tokens(f"{first}\n{fixed_footer}") == 101

    result = truncate_content_texts([first, "tail" * 1_000], 100, truncation_suffix=suffix)

    assert result is not None
    assert result[0] is not None
    assert result[0] != first
    assert suffix in result[0]
    assert result[1] is None
    assert _tokenizer.count_tokens(result[0]) <= 100


def test_cleaning_helpers_match_shell_semantics() -> None:
    plain = "stdout\n" * 1000
    assert process_carriage_returns(plain) is plain
    assert strip_ansi("\x1b[31mred\x1b[0m") == "red"
    assert strip_ansi("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\") == "link"
    # The end of a sequence whose start is in other output.
    assert strip_ansi("title\x1b\\rest") == "titlerest"
    assert process_carriage_returns("10%\r50%\r100%\r\ndone") == "100%\ndone"


def test_long_carriage_return_runs_preserve_completed_and_overwritten_lines() -> None:
    # Performance sentinel: this size makes quadratic scanning visible in
    # duration reports, without an assertion tied to the test host's speed.
    carriage_returns = "\r" * 100_000
    assert process_carriage_returns(f"line{carriage_returns}\nnext{carriage_returns}") == "line\n"
    assert process_carriage_returns(f"old{carriage_returns}new") == "new"


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        pytest.param("line1\r\r\nline2\r\r\n", "line1\nline2\n", id="pty-crlf"),
        pytest.param("line\r\r\r\n", "line\n", id="multiple-crs-before-newline"),
        pytest.param("title\r\r\n\r\r\nbody\r\r\n", "title\n\nbody\n", id="blank-lines"),
        pytest.param("pty\r\r\nlf\ncrlf\r\n", "pty\nlf\ncrlf\n", id="mixed-line-endings"),
        pytest.param("first\r\r\nlast", "first\nlast", id="unterminated-last-line"),
        pytest.param("10%\r50%\r100%\r\r\ndone", "100%\ndone", id="progress-before-newline"),
        pytest.param("line\r\r\nsomething\r", "line\n", id="bare-trailing-cr-still-overwrites"),
    ],
)
def test_process_carriage_returns_preserves_completed_lines(text: str, expected: str) -> None:
    assert process_carriage_returns(text) == expected
