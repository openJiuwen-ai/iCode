# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Verify Pre-Judge source coverage with the pinned Bash grammar."""

from __future__ import annotations

import pytest

from chrys.service.approval.prejudge_v2 import SourceCoverage, analyze
from tests.support.prejudge import require_grammars

require_grammars("tree_sitter", "tree_sitter_bash")


@pytest.mark.parametrize(
    ("source", "coverage", "argv_covered"),
    [
        ("printf fixture", SourceCoverage.COMPLETE, True),
        ("bash ./fixture.sh", SourceCoverage.COMPLETE, False),
        ('printf fixture; echo "$FIXTURE"', SourceCoverage.PARTIAL, False),
        ("printf café", SourceCoverage.UNPARSED, False),
        ("printf fixture &&", SourceCoverage.UNPARSED, False),
    ],
)
def test_source_coverage_and_rule_eligibility(source, coverage, argv_covered):
    analysis = analyze(source)
    assert analysis.coverage is coverage
    assert analysis.coverage_complete is argv_covered


def test_non_ascii_prefix_prevents_using_heredoc_byte_offsets_as_string_indices():
    analysis = analyze("printf café; cat <<'TAG'\nfixture\nTAG\nprintf last")
    assert analysis.coverage is SourceCoverage.UNPARSED
    assert not analysis.literal_heredocs


@pytest.mark.parametrize(
    ("tail", "argv"),
    [
        ("0<&-", ("cat",)),
        ("0>&-", ("cat",)),
        ("0</dev/null", ("cat",)),
        ("0<&- 0>&-", ("cat",)),
        ("2>log 0</dev/null", ("cat",)),
        ("0 <&-", ("cat", "0")),
        ("'0'<&-", ("cat", "0")),
        ("0 </dev/null", ("cat", "0")),
        (r"\0</dev/null", ("cat", "0")),
        ("0&>log", ("cat", "0")),
    ],
)
def test_only_attached_unquoted_zero_is_a_file_descriptor(tail, argv):
    command = f"cat {tail}"
    analysis = analyze(command)
    (node,) = analysis.executable_nodes
    assert node.argv == argv
    assert analysis.command_suffixes == ((node.source_span[1], len(command)),)


@pytest.mark.parametrize(("command", "argument"), [("cat", "file"), ("bash", "./script.sh")])
def test_heredoc_argument_after_opener_is_part_of_the_command(command, argument):
    header = f"{command} <<'TAG' {argument}"
    analysis = analyze(f"{header}\nfixture\nTAG\n")
    assert analysis.coverage is SourceCoverage.PARTIAL
    (node,) = analysis.executable_nodes
    assert node.argv == (command, argument)
    assert node.source_span == (0, len(header))


def test_partial_ast_keeps_verified_heredoc_boundaries():
    source = "printf first; cat 3<<-'ONE' | wc\n\tfixture one\n\tONE\ncat <<\"TWO\"\nfixture two\nTWO\nprintf last"
    analysis = analyze(source)
    assert analysis.coverage is SourceCoverage.PARTIAL
    assert analysis.executable_nodes[-1].argv == ("printf", "last")
    assert [
        (source[slice(*heredoc.redirect_span)], source[slice(*heredoc.body_span)])
        for heredoc in analysis.literal_heredocs
    ] == [("3<<-'ONE'", "\tfixture one\n\tONE"), ('<<"TWO"', "fixture two\nTWO")]


def test_dotted_heredoc_preserves_descriptor_and_matches_the_exact_closing_line():
    source = 'cat 3<<-"file.txt"\n\tfileXtxt\n\tfile.txt\nprintf last'
    analysis = analyze(source)
    assert analysis.coverage is SourceCoverage.PARTIAL
    (heredoc,) = analysis.literal_heredocs
    assert source[slice(*heredoc.redirect_span)] == '3<<-"file.txt"'
    assert source[slice(*heredoc.body_span)] == "\tfileXtxt\n\tfile.txt"
    assert analysis.executable_nodes[-1].argv == ("printf", "last")


def test_escaped_heredoc_delimiter_stops_at_the_next_word():
    source = "cat <<\\END OF TEXT\nfixture\nEND"
    analysis = analyze(source)
    (heredoc,) = analysis.literal_heredocs
    assert source[slice(*heredoc.redirect_span)] == "<<\\END"
    assert analysis.executable_nodes[0].argv == ("cat", "OF", "TEXT")


def test_multiline_heredoc_header_excludes_quoted_newlines_from_the_body():
    source = "cat <<'EOF' | awk '\n{ print $1 }\n' # comment\nfixture data\nEOF\nprintf last"
    analysis = analyze(source)
    (heredoc,) = analysis.literal_heredocs
    assert source[slice(*heredoc.body_span)] == "fixture data\nEOF"
    assert analysis.executable_nodes[-1].argv == ("printf", "last")


@pytest.mark.parametrize(
    "source",
    ["cat <<TAG\nfixture\nTAG\n", "cat <<'TAG'\nfixture\nTAG # trailing text\n"],
    ids=["expanding-body", "terminator-is-not-an-entire-line"],
)
def test_partial_ast_leaves_unverified_heredoc_source_visible(source):
    analysis = analyze(source)
    assert analysis.coverage is SourceCoverage.PARTIAL
    assert analysis.executable_nodes
    assert not analysis.literal_heredocs
