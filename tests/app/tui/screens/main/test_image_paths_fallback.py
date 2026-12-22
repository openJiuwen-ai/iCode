# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A draft for a model without vision: every image it would send becomes a plain path, a folded paste's mentions too."""

from __future__ import annotations

from pathlib import Path

from chrys.app.tui.screens.main.event_handlers import _with_image_paths
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft, ShortcutIntent
from chrys.foundation.text.draft_references import (
    EMPTY_REFERENCES,
    DraftReferences,
    ReferenceLabel,
    iter_reference_labels,
)
from tests.support.tui_helpers import png_bytes


def _positional(text: str, references: DraftReferences) -> DraftReferences:
    """Bind the occurrences a non-SSH composer holds for *text*."""
    if references.bound is None:
        return references.at(tuple(iter_reference_labels(text, references)))
    return references


def test_every_image_a_draft_sends_becomes_a_plain_path(tmp_path: Path) -> None:
    for name in ("label.png", "typed.png", "pasted.png"):
        (tmp_path / name).write_bytes(png_bytes((1, 2, 3)))
    references, _ = EMPTY_REFERENCES.with_new("image", str(tmp_path / "label.png"))
    references, quote = references.with_new("quote", "see @pasted.png")
    references = references.with_following_text(quote, "a comment")
    references, _ = references.with_new("paste", "look at @pasted.png\nand [Image #1]\n.\n.")
    owner = ShortcutIntent("look", "", "")
    text = "[Image #1] @typed.png [Quote #1] [Pasted text #1 +3 lines]"
    draft = ChatDraft(text, owner=owner, references=_positional(text, references))

    converted = _with_image_paths(draft, tmp_path)

    assert converted.text == f"{tmp_path / 'label.png'} {tmp_path / 'typed.png'} [Quote #1] [Pasted text #1 +3 lines]"
    paste = converted.references.get("paste", 1)
    assert paste is not None
    # Label text in a paste is just text (one level); its typed image mention attaches, so it becomes a path.
    assert paste.content == f"look at {tmp_path / 'pasted.png'}\nand [Image #1]\n.\n."
    # A quote attaches nothing, so it is left as it was; the owner stays.
    assert converted.references.get("quote", 1) is quote
    # The comment written after the quote's label stays with that same quote.
    assert converted.references.following_text(quote) == "a comment"
    assert converted.owner == owner
    sent = converted.sent_text()
    assert "@" not in sent.replace("\\@", "")
    assert "[Quote #1]" not in sent
    assert "[Pasted text #1 +3 lines]" not in sent
    assert "> see " in sent
    assert "look at " in sent
    assert converted.references.get("paste", 1).label == references.get("paste", 1).label  # type: ignore[union-attr]


def test_a_draft_without_images_is_left_as_it_is(tmp_path: Path) -> None:
    references, _ = EMPTY_REFERENCES.with_new("paste", "plain\ntext\nonly\nhere")
    text = "hello [Pasted text #1 +3 lines]"
    draft = ChatDraft(text, references=_positional(text, references))
    converted = _with_image_paths(draft, tmp_path)
    assert converted == draft
    assert converted.references.get("paste", 1) is references.get("paste", 1)


def test_image_path_fallback_keeps_whitespace_and_ellipsis_around_mentions(tmp_path: Path) -> None:
    pasted = "a" * 801
    references, _ = EMPTY_REFERENCES.with_new("paste", pasted)
    text = "  @real.png…  [Pasted text #1]@example.png  …@after.png  "
    draft = ChatDraft(text, references=_positional(text, references))

    converted = _with_image_paths(draft, tmp_path)

    assert converted.text == (f"  {tmp_path / 'real.png'}…  [Pasted text #1]@example.png  …{tmp_path / 'after.png'}  ")
    assert converted.sent_text() == (f"{tmp_path / 'real.png'}…  {pasted}@example.png  …{tmp_path / 'after.png'}")


def test_a_mention_spanning_a_folded_paste_label_keeps_its_content(tmp_path: Path) -> None:
    pasted = "d" * 801
    references, _ = EMPTY_REFERENCES.with_new("paste", pasted)
    text = '@real.png @"[Pasted text #1]file.png"'
    draft = ChatDraft(text, references=_positional(text, references))

    converted = _with_image_paths(draft, tmp_path)

    assert converted.text == f"{tmp_path / 'real.png'} {tmp_path / '[Pasted text #1]file.png'}"
    assert converted.sent_text() == f"{tmp_path / 'real.png'} {tmp_path / (pasted + 'file.png')}"


def test_a_same_named_directory_is_not_bound_instead_of_a_mention_label(tmp_path: Path) -> None:
    pasted = "d" * 801
    references, _ = EMPTY_REFERENCES.with_new("paste", pasted)
    directory = tmp_path / "[Pasted text #1]"
    text = '@"[Pasted text #1]file.png"'
    draft = ChatDraft(text, references=_positional(text, references))

    converted = _with_image_paths(draft, directory)

    embedded = directory / "[Pasted text #1]file.png"
    assert converted.text == str(embedded)
    assert converted.sent_text() == str(directory / (pasted + "file.png"))


def test_a_normalized_mention_path_keeps_a_folded_paste_label(tmp_path: Path) -> None:
    pasted = "directory/" * 81 + "sub"
    references, _ = EMPTY_REFERENCES.with_new("paste", pasted)
    text = '@real.png @"[Pasted text #1]/./file.png"'
    draft = ChatDraft(text, references=_positional(text, references))

    converted = _with_image_paths(draft, tmp_path)

    # The host path shell follows the platform, while the folded paste content sends verbatim.
    mention_path = tmp_path / "[Pasted text #1]" / "file.png"
    assert converted.text == f"{tmp_path / 'real.png'} {mention_path}"
    assert converted.sent_text() == f"{tmp_path / 'real.png'} {str(mention_path).replace('[Pasted text #1]', pasted)}"


def test_an_unbound_table_keeps_matching_registered_labels_by_name_when_paths_replace(tmp_path: Path) -> None:
    pasted = "d" * 801
    references, entry = EMPTY_REFERENCES.with_new("paste", pasted)
    text = f"{entry.label} @real.png {entry.label}"
    draft = ChatDraft(text, references=references)
    assert draft.references.bound is None

    converted = _with_image_paths(draft, tmp_path)

    assert converted.references.bound is None
    assert converted.text == f"{entry.label} {tmp_path / 'real.png'} {entry.label}"
    assert converted.sent_text() == f"{pasted} {tmp_path / 'real.png'} {pasted}"


def test_a_mention_maps_labels_with_literals_and_broken_brackets(tmp_path: Path) -> None:
    pasted = "d" * 801
    references, entry = EMPTY_REFERENCES.with_new("paste", pasted)
    text = '@"[broken [Pasted text #1]stray/./[Pasted text #1]file.png"'
    active_at = text.rindex(entry.label)
    references = references.at((ReferenceLabel(entry, active_at, active_at + len(entry.label)),))
    draft = ChatDraft(text, references=references)

    converted = _with_image_paths(draft, tmp_path)

    directory = tmp_path / "[broken [Pasted text #1]stray"
    assert converted.text == str(directory / "[Pasted text #1]file.png")
    assert converted.sent_text() == str(directory / (pasted + "file.png"))


def test_an_escaped_mention_maps_a_folded_paste_label_at_its_path_position(tmp_path: Path) -> None:
    pasted = "d" * 801
    references, entry = EMPTY_REFERENCES.with_new("paste", pasted)
    label = entry.label
    text = f'@"dir\\\\{label}/file.png"'
    active_at = text.index(label)
    references = references.at((ReferenceLabel(entry, active_at, active_at + len(label)),))
    draft = ChatDraft(text, references=references)

    converted = _with_image_paths(draft, tmp_path)

    path = tmp_path / f"dir\\{label}/file.png"
    assert converted.text == str(path)
    assert converted.sent_text() == str(path).replace(label, pasted)


def test_multiple_folded_paste_labels_in_one_mention_keep_their_positions(tmp_path: Path) -> None:
    first = "a" * 801
    second = "b" * 801
    references, first_entry = EMPTY_REFERENCES.with_new("paste", first)
    references, second_entry = references.with_new("paste", second)
    text = f'@"{first_entry.label}/{second_entry.label}/file.png"'
    references = _positional(text, references)
    draft = ChatDraft(text, references=references)

    converted = _with_image_paths(draft, tmp_path)

    path = tmp_path / first_entry.label / second_entry.label / "file.png"
    assert converted.text == str(path)
    assert converted.sent_text() == str(path).replace(first_entry.label, first).replace(second_entry.label, second)


def test_a_folded_label_before_parent_and_dot_segments_stays_bound(tmp_path: Path) -> None:
    pasted = "d" * 801
    references, entry = EMPTY_REFERENCES.with_new("paste", pasted)
    label = entry.label
    text = f'@"{label}/.././file.png"'
    active_at = text.index(label)
    references = references.at((ReferenceLabel(entry, active_at, active_at + len(label)),))
    draft = ChatDraft(text, references=references)

    converted = _with_image_paths(draft, tmp_path)

    path = tmp_path / label / ".." / "file.png"
    mapped_at = converted.text.index(label)
    assert converted.text == str(path)
    assert converted.references.bound == (ReferenceLabel(entry, mapped_at, mapped_at + len(label)),)
    assert converted.sent_text() == str(path).replace(label, pasted)


def test_a_folded_label_followed_by_dot_segments_stays_bound(tmp_path: Path) -> None:
    pasted = "d" * 801
    references, entry = EMPTY_REFERENCES.with_new("paste", pasted)
    label = entry.label
    text = f'@"{label}././a.png"'
    active_at = text.index(label)
    references = references.at((ReferenceLabel(entry, active_at, active_at + len(label)),))
    draft = ChatDraft(text, references=references)

    converted = _with_image_paths(draft, tmp_path)

    path = tmp_path / f"{label}." / "a.png"
    mapped_at = converted.text.index(label)
    assert converted.text == str(path)
    assert converted.references.bound == (ReferenceLabel(entry, mapped_at, mapped_at + len(label)),)
    assert converted.sent_text() == str(path).replace(label, pasted)
