# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Side-question drafts keep only references still live by object identity."""

from __future__ import annotations

from chrys.app.tui.widgets.btw import _prune_unused_references
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft, ShortcutIntent
from chrys.foundation.text.draft_references import (
    EMPTY_REFERENCES,
    DraftReference,
    DraftReferences,
    ReferenceLabel,
)


def test_prune_unused_references_keeps_live_objects_order_spans_and_following() -> None:
    live_a = DraftReference("quote", 1, "same")
    twin = DraftReference("quote", 1, "same")
    dormant = DraftReference("quote", 2, "same")
    live_b = DraftReference("quote", 3, "later")
    assert live_a == twin and live_a is not twin
    text = f"{dormant.label} {live_a.label} {live_b.label} {twin.label}"

    def span(entry: DraftReference, start: int) -> ReferenceLabel:
        return ReferenceLabel(entry, start, start + len(entry.label))

    span_a = span(live_a, text.index(live_a.label))
    span_b = span(live_b, text.index(live_b.label))
    span_duplicate = span(live_a, text.rindex(live_a.label))
    references = DraftReferences(
        entries=(dormant, twin, live_b, live_a),
        following=((dormant, "drop"), (live_b, "keep-b"), (twin, "drop-twin"), (live_a, "keep-a")),
        bound=(span_a, span_b, span_duplicate),
    )
    draft = ChatDraft(text, references=references)

    pruned = _prune_unused_references(draft)
    assert pruned.text == text
    assert pruned.references.entries == (live_b, live_a)
    assert [id(entry) for entry in pruned.references.entries] == [id(live_b), id(live_a)]
    assert pruned.references.bound is not None
    assert [id(item) for item in pruned.references.bound] == [id(span_a), id(span_b), id(span_duplicate)]
    assert [id(owner) for owner, _text in pruned.references.following] == [id(live_b), id(live_a)]
    assert pruned.references.following == ((live_b, "keep-b"), (live_a, "keep-a"))

    full_text = f"{live_b.label} {live_a.label}"
    full_spans = (
        ReferenceLabel(live_b, 0, len(live_b.label)),
        ReferenceLabel(live_a, len(live_b.label) + 1, len(live_b.label) + 1 + len(live_a.label)),
    )
    full_refs = DraftReferences(entries=(live_b, live_a), following=((live_a, "keep"),), bound=full_spans)
    full = ChatDraft(full_text, references=full_refs)
    assert _prune_unused_references(full) is full

    by_name_refs = DraftReferences(entries=(dormant, twin), following=((dormant, "keep"), (twin, "drop")))
    by_name = _prune_unused_references(ChatDraft(dormant.label, references=by_name_refs))
    assert by_name.references == DraftReferences(entries=(dormant,), following=((dormant, "keep"),))


def test_prune_empty_bound_table_uses_canonical_empty_and_keeps_literal_text() -> None:
    entry = DraftReference("paste", 1, "payload")
    text = f"keep {entry.label} literal"
    fields = ((0, 4),)
    owner = ShortcutIntent("s", "Code", "model")
    draft = ChatDraft(
        text,
        fields,
        owner,
        DraftReferences(entries=(entry,), following=((entry, "tail"),), bound=()),
    )

    pruned = _prune_unused_references(draft)

    assert pruned.text == text
    assert pruned.fields == fields
    assert pruned.owner == owner
    assert pruned.references is EMPTY_REFERENCES
    assert pruned.references.following == ()
    assert pruned.sent_text() == text
    assert _prune_unused_references(pruned) is pruned

    explicit_empty = ChatDraft(text, fields, owner, DraftReferences(entries=(), bound=()))
    normalized = _prune_unused_references(explicit_empty)
    assert normalized.text == text
    assert normalized.fields == fields
    assert normalized.owner == owner
    assert normalized.references is EMPTY_REFERENCES

    by_name = _prune_unused_references(ChatDraft(text, references=DraftReferences((entry,))))
    assert by_name.references.bound is None
    assert by_name.references.entries == (entry,)
    assert by_name.sent_text() == f"keep {entry.content} literal"
