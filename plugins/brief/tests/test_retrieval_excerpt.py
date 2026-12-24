# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The middle line a long evidence excerpt keeps for the terms it was retrieved by."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

from plugins.brief.scripts.brief.implementation.claims.maintenance import _contradiction_tokens, _retrieval_excerpt
from plugins.brief.scripts.brief.implementation.evidence.models import MAX_EVIDENCE_EXCERPT_LENGTH

_FILLER = "ok line\n" * 400


def test_line_matched_only_after_case_folding_is_kept():
    # "Größe" folds to "grosse", one token; the original line splits it at the ß.
    terms = _contradiction_tokens("Die Größe der Datei muss geprüft werden")
    text = _FILLER + "Fehler: Größe überschritten\n" + _FILLER
    assert len(text) > MAX_EVIDENCE_EXCERPT_LENGTH

    excerpt = _retrieval_excerpt(text, terms)

    assert "Fehler: Größe überschritten" in excerpt


def test_ascii_match_is_centred_on_its_term():
    terms = _contradiction_tokens("file size must be checked")
    text = _FILLER + "Error: size exceeded\n" + _FILLER

    excerpt = _retrieval_excerpt(text, terms)

    assert "Error: size exceeded" in excerpt
    assert f"[retrieved original chars {len(_FILLER) + len('Error: ') - 60}:" in excerpt
