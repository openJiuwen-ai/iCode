# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""File mentions in user-authored prose."""

from __future__ import annotations

import pytest

from chrys.foundation.text.mentions import format_file_mention, is_mention_boundary, iter_mention_tokens


def test_file_mentions_in_chinese_prose_and_after_whitespace() -> None:
    text = "看看@图.png 或 @a.jpg 你好\uff0c@b.png 好。@c.png 图\uff1a@d.png letter@notes.txt a@b.com josé@x.com"
    assert [token.value for token in iter_mention_tokens(text)] == ["图.png", "a.jpg", "b.png", "c.png", "d.png"]


def test_only_cjk_whitespace_and_non_ascii_punctuation_open_mentions() -> None:
    for prefix in ("josé", "jose\u0301", "📎", "\u200b"):
        assert not iter_mention_tokens(prefix + "@image.png")
    for prefix in ("\uff0c", "「", "\uff08"):
        assert [token.value for token in iter_mention_tokens(prefix + "@image.png")] == ["image.png"]


def test_unquoted_mentions_leave_trailing_punctuation_in_the_prose() -> None:
    text = "看看@截图.png。 \uff08见@图.png\uff09!"
    tokens = iter_mention_tokens(text)
    assert [(t.value, text[t.start : t.end]) for t in tokens] == [("截图.png", "@截图.png"), ("图.png", "@图.png")]


def test_fullwidth_punctuation_ends_an_unquoted_mention_and_narrow_punctuation_stays_in_it() -> None:
    text = (
        "看看@截图.png\uff0c帮我改 对比@a.png\uff0c@b.png\u3002 "
        "看看“@c.png”这个图 对比“@d.png”和“@e.png” @f.png……继续 @g.png——继续 "
        "@设计\u00b7v2.md @2024\u20132025.xlsx"
    )
    assert [t.value for t in iter_mention_tokens(text)] == [
        "截图.png",
        "a.png",
        "b.png",
        "c.png",
        "d.png",
        "e.png",
        "f.png",
        "g.png",
        "设计\u00b7v2.md",
        "2024\u20132025.xlsx",
    ]
    assert format_file_mention("文件\uff081\uff09.png", always_quote=False) == '@"文件\uff081\uff09.png"'
    assert format_file_mention("“报价”.png", always_quote=False) == '@"“报价”.png"'
    # Typing an unquoted name that holds fullwidth punctuation stops at that punctuation;
    # picking from the list or quoting it preserves the whole name.
    assert [t.value for t in iter_mention_tokens("看 @截图\uff081\uff09.png")] == ["截图"]
    # Ambiguous punctuation such as U+00B7 opens a mention on the left without splitting an
    # unquoted token on the right.
    assert [t.value for t in iter_mention_tokens("见\u00b7@a.png 看@a.png\u00b7@b.png")] == [
        "a.png",
        "a.png\u00b7@b.png",
    ]


@pytest.mark.parametrize(
    ("text", "opens"),
    [
        *((text, True) for text in ("@", "some text\t@", "some text \uff20", "你好\uff20", "こんにちは@", "한글@")),
        *((text, False) for text in ("some text@", "user\uff20", "path/to@", "abc_@")),
    ],
)
def test_a_mark_at_the_end_opens_a_mention_only_at_a_boundary(text: str, opens: bool) -> None:
    assert is_mention_boundary(text, len(text) - 1) is opens
