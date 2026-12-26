# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One normalized reading of a draft as a slash command: leading blanks, arguments and folded pastes."""

from __future__ import annotations

import pytest

from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft, CommandSource, expand_draft
from chrys.foundation.text.draft_references import EMPTY_REFERENCES


def _source(text: str, references=EMPTY_REFERENCES) -> CommandSource:
    return ChatDraft(text, references=references).command_source()


def test_leading_whitespace_is_trimmed_from_the_source_but_normal_trailing_space_stays() -> None:
    draft = ChatDraft("  \n/zzfresh  first line\nsecond  ")
    source = draft.command_source()

    assert source.source_start == 3
    assert source.text == "/zzfresh  first line\nsecond  "
    assert source.slash is not None
    assert (source.slash.name, source.slash.arguments, source.slash.bare) == (
        "zzfresh",
        "first line\nsecond  ",
        False,
    )
    assert source.text[source.slash.arguments_start :] == "first line\nsecond  "
    assert draft.text[source.source_start + source.slash.arguments_start :] == "first line\nsecond  "


def test_trailing_whitespace_still_closes_a_bare_token_while_command_text_trims_it() -> None:
    bare = ChatDraft("  /zzfresh").command_source()
    spaced = ChatDraft("  /zzfresh ").command_source()

    assert bare.slash is not None and bare.slash.bare is True
    assert spaced.slash is not None and spaced.slash.bare is False
    assert spaced.slash.arguments == "" and spaced.slash.arguments_start == len(spaced.text)
    assert ChatDraft("  /zzfresh ").command_text() == "/zzfresh"


def test_fullwidth_slash_and_leading_whitespace_share_the_same_reading() -> None:
    draft = ChatDraft("  \uff0fzzfresh  x y")
    source = draft.command_source()

    assert source.source_start == 2
    assert source.slash is not None
    assert (source.slash.name, source.slash.arguments) == ("zzfresh", "x y")
    assert draft.command_text() == "\uff0fzzfresh  x y"


def test_argument_offsets_stay_in_the_original_draft_and_references_are_not_expanded_first() -> None:
    references, entry = EMPTY_REFERENCES.with_new("paste", "alpha\nbeta\n")
    text = f"  /zzfresh  {entry.label} tail"
    draft = ChatDraft(text, references=references)
    source = draft.command_source()

    assert source.source_start == 2
    assert source.slash is not None
    assert source.slash.arguments == f"{entry.label} tail"
    start = source.source_start + source.slash.arguments_start
    assert draft.text[start:] == f"{entry.label} tail"
    assert draft.text[start:].startswith(entry.label)
    expanded = draft.sent_text()
    assert "alpha\nbeta" in expanded and entry.label not in expanded
    assert start + len(entry.label) <= len(draft.text)


def test_a_whole_folded_paste_reads_its_materialized_stripped_text_without_a_source_span() -> None:
    references, entry = EMPTY_REFERENCES.with_new("paste", "   /zzfresh  alpha  beta  \n")
    draft = ChatDraft(entry.label, references=references)
    source = draft.command_source()

    assert source.source_start is None
    assert source.text == "/zzfresh  alpha  beta"
    assert source.slash is not None
    assert (source.slash.name, source.slash.arguments) == ("zzfresh", "alpha  beta")
    assert draft.command_text() == "/zzfresh  alpha  beta"
    assert expand_draft(draft, 0).text == "   /zzfresh  alpha  beta  \n"


@pytest.mark.parametrize(
    ("text", "name", "arguments"),
    [
        ("/zzfresh", "zzfresh", ""),
        ("  /zzfresh   ", "zzfresh", ""),
        ("/zzfresh a", "zzfresh", "a"),
        ("/zzfresh\na\nb", "zzfresh", "a\nb"),
        ("plain /zzfresh", "", ""),
    ],
)
def test_non_slash_or_multiline_readings_keep_their_exact_arguments(text: str, name: str, arguments: str) -> None:
    source = _source(text)
    if not name:
        assert source.slash is None
        return
    assert source.slash is not None
    assert (source.slash.name, source.slash.arguments) == (name, arguments)
