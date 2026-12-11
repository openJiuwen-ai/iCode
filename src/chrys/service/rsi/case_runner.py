# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Case runners: stub fixtures and profile-aware stub for gated optimize.

Live headless runs live in ``chrys.app.cli.rsi_headless`` so the service tier
does not import orchestration.
"""

from __future__ import annotations

import itertools
import re
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Protocol

from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.rsi.dataset import RsiCase, ScriptExpect
from chrys.service.rsi.mutations import case_marker
from chrys.service.rsi.paths import safe_relpath_under
from chrys.service.rsi.script_judge import response_findings

CaseErrorCause = Literal["environment", "timeout", "agent"]
"""What ended a case run with an error.

``environment``: something the agent does not control (the model service, the
network, the case setup). ``timeout``: the case's time limit, which a slow
environment and a stuck agent both reach. ``agent``: the agent's own run, e.g.
its conversation outgrew the model's context window.
"""


@dataclass(slots=True, frozen=True)
class CaseRunResult:
    """Outcome of executing one case prompt in an isolated workdir."""

    case_id: str
    response_text: str
    workdir: Path
    error: str | None = None
    session_id: str | None = None
    error_cause: CaseErrorCause = "environment"
    """Meaningful only when ``error`` is set."""

    @property
    def ok(self) -> bool:
        return self.error is None


class CaseRunner(Protocol):
    """Runs one case prompt against a subject under test."""

    async def run_case(self, case: RsiCase, workdir: Path) -> CaseRunResult: ...


def case_sessions_dir(workdir: Path) -> Path:
    """Session store for a live case run: beside *workdir*, outside the agent's cwd.

    Case ids start with a letter or digit, so the leading dot never names another case.
    """
    return workdir.parent / f".{workdir.name}.sessions"


class StubCaseRunner:
    """Materialize optional ``fixture`` data without calling a model."""

    async def run_case(self, case: RsiCase, workdir: Path) -> CaseRunResult:
        workdir.mkdir(parents=True, exist_ok=True)
        fixture = case.fixture
        if fixture is None:
            return CaseRunResult(
                case_id=case.case_id,
                response_text="",
                workdir=workdir,
                error="stub runner requires case.fixture (use headless runner for live agents)",
            )
        for rel, content in fixture.files.items():
            try:
                target = safe_relpath_under(workdir, rel, field="fixture.files")
            except ValueError as exc:
                return CaseRunResult(
                    case_id=case.case_id,
                    response_text="",
                    workdir=workdir,
                    error=f"fixture path escapes workdir: {exc}",
                )
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        return CaseRunResult(
            case_id=case.case_id,
            response_text=fixture.response,
            workdir=workdir,
        )


class ProfileAwareStubRunner:
    """Stub runner that passes a case when the profile carries ``rsi:case:<id>``.

    Used by Phase 3 optimize tests so mutation markers improve the gate score
    without calling a model. Without a marker, falls back to the case fixture,
    or answers nothing (a judged failure, not a run error) when there is none.
    """

    def __init__(self, profile: AgentProfile) -> None:
        self.profile = profile
        self._fallback = StubCaseRunner()

    async def run_case(self, case: RsiCase, workdir: Path) -> CaseRunResult:
        workdir.mkdir(parents=True, exist_ok=True)
        instructions = self.profile.instructions or ""
        skill_blob = _inline_skill_text(self.profile)
        if case_marker(case.case_id) in instructions or case_marker(case.case_id) in skill_blob:
            return _synthesize_passing_case(case, workdir)
        if case.fixture is None:
            return CaseRunResult(case_id=case.case_id, response_text="", workdir=workdir)
        return await self._fallback.run_case(case, workdir)


def _inline_skill_text(profile: AgentProfile) -> str:
    skills = profile.skills
    if skills is None:
        return ""
    parts: list[str] = []
    for skill in skills.inline:
        parts.append(skill.instructions or "")
        parts.append(skill.description or "")
    return "\n".join(parts)


def _synthesize_passing_case(case: RsiCase, workdir: Path) -> CaseRunResult:
    """Write files / response that satisfy declarative expect checks.

    The response is chosen by ``_synthesize_response``: the legacy construction
    (``response_contains``, else ``ok``, plus every regex literal that does not
    match yet) is preferred, so a case that already passed keeps byte-identical
    text.  When that text trips ``response_not_contains`` or a later append
    invalidates an earlier match, orderings of the contains/regex segments are
    validated against the full response checks; if none passes, the legacy text
    is returned unchanged.
    """
    expect = case.expect
    try:
        for rel, content in expect.file_equals.items():
            target = safe_relpath_under(workdir, rel, field="file_equals")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        for rel, needles in expect.file_contains.items():
            if rel in expect.file_equals:
                continue
            target = safe_relpath_under(workdir, rel, field="file_contains")
            target.parent.mkdir(parents=True, exist_ok=True)
            body = "\n".join(needles) if needles else ""
            target.write_text(body + ("\n" if body and not body.endswith("\n") else ""), encoding="utf-8")
        for rel in expect.files_exist:
            target = safe_relpath_under(workdir, rel, field="files_exist")
            if target.is_file():
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("", encoding="utf-8")
    except ValueError as exc:
        return CaseRunResult(
            case_id=case.case_id,
            response_text="",
            workdir=workdir,
            error=f"expect path escapes workdir: {exc}",
        )
    response_text = _synthesize_response(expect)
    return CaseRunResult(
        case_id=case.case_id,
        response_text=response_text,
        workdir=workdir,
    )


def _response_satisfies(expect: ScriptExpect, text: str) -> bool:
    """True when ``text`` passes every declarative response check."""
    return not response_findings(expect, response_text=text)


_MAX_PERMUTED_SEGMENTS = 6
"""Longer segment lists fall back to two heuristics instead of every ordering."""


_Segment = tuple[Literal["contains", "regex"], str]


def _compose_segments(segments: tuple[_Segment, ...] | list[_Segment], *, fallback: str = "ok") -> str:
    """Join literals in order, skipping a regex literal that already matches.

    This is the legacy construction generalized to any ordering: contain texts
    form the base (``fallback`` when there are none), while a regex literal is
    only appended when the base built so far does not satisfy it.  Skipping
    matters because a literal such as ``done|error`` would otherwise reintroduce
    a word that ``response_not_contains`` forbids.  An ordering is not a
    guarantee: text appended later can still invalidate a match taken earlier,
    so callers must re-validate the result.
    """
    text = " ".join(value for kind, value in segments if kind == "contains") or fallback
    for kind, value in segments:
        if kind != "regex" or re.search(value, text) is not None:
            continue
        text = f"{text} {value}" if text else value
    return text


def _compose_ordered(segments: tuple[_Segment, ...] | list[_Segment], *, fallback: str = "ok") -> str:
    """Compose segments in the exact order given, skipping satisfied literals.

    ``_compose_segments`` keeps contain texts as a fixed base so duplicate
    literals survive in the preferred text; this variant honors the segment
    order, so a regex literal may land before a contain text (e.g. an anchored
    ``^foo`` before ``bar``).  A contain literal is appended only when it is not
    already a substring, and a regex literal only when the text built so far
    does not match it.  Callers re-validate the result against the full response
    checks.
    """
    text = ""
    for kind, value in segments:
        if kind == "contains":
            if value in text:
                continue
        elif re.search(value, text) is not None:
            continue
        text = f"{text} {value}" if text else value
    return text or fallback


def _segments(contains: list[str], patterns: list[str], *, dedup: bool = True) -> list[_Segment]:
    """Build the segment list; ``dedup`` drops repeated literals for orderings."""
    if dedup:
        contains = list(dict.fromkeys(contains))
        patterns = list(dict.fromkeys(patterns))
    segments: list[_Segment] = [("contains", value) for value in contains]
    segments.extend(("regex", value) for value in patterns)
    return segments


def _synthesize_response(expect: ScriptExpect) -> str:
    """Pick a response text that satisfies the declarative response checks.

    The legacy construction is validated first and returned as-is when it
    passes, so previously passing cases keep their exact output and no
    alternate orderings are built.  Only when it fails are orderings tried, one
    at a time: the ``ok`` fallback can itself contain a forbidden substring, and
    appending a literal can invalidate a regex that matched earlier text.
    """
    contains = list(expect.response_contains)
    patterns = list(expect.response_regex)

    # Preserve duplicate literals so a previously passing case keeps its exact
    # text (e.g. response_contains=["done", "done"] with regex "^done done$").
    legacy = _compose_segments(_segments(contains, patterns, dedup=False))
    if _response_satisfies(expect, legacy):
        return legacy

    for candidate in _candidate_orderings(contains, patterns):
        if _response_satisfies(expect, candidate):
            return candidate
    return legacy


def _candidate_orderings(contains: list[str], patterns: list[str]) -> Iterator[str]:
    """Yield alternate compositions lazily, validating one candidate at a time.

    Order matters because a literal appended for one regex can invalidate
    another: a negative lookahead followed by a digit literal only passes when
    the digit comes first.  The caller re-validates every candidate, so orders
    that do not satisfy the case are simply never returned.
    """
    segments = _segments(contains, patterns)
    # Without contain texts the legacy ``ok`` fallback is optional: a literal
    # that answers every regex may be the only text avoiding a forbidden "ok".
    fallbacks = ("ok",) if contains else ("", "ok")
    if not contains:
        yield ""
    if not segments:
        return
    if len(segments) <= _MAX_PERMUTED_SEGMENTS:
        for order in itertools.permutations(segments):
            for fallback in fallbacks:
                yield _compose_segments(order, fallback=fallback)
        # The fixed-base construction always puts contain texts first, which
        # cannot satisfy an anchored regex when a contain text must follow it.
        # Fall back to order-respecting compositions (regex may precede text).
        # Without contain texts the order-respecting pass reproduces the
        # fixed-base pass exactly, so it is skipped for pure-regex cases.
        if contains:
            for order in itertools.permutations(segments):
                for fallback in fallbacks:
                    yield _compose_ordered(order, fallback=fallback)
        return
    # Too many segments for every permutation.  Yield the declaration order and
    # its reversals (regex and contain text independently): contain order rarely
    # matters, but reversing it can dodge a ``response_not_contains`` that only
    # matches the declaration order, while one regex literal can invalidate
    # another.
    contains_segments = [segment for segment in segments if segment[0] == "contains"]
    regex_segments = [segment for segment in segments if segment[0] == "regex"]
    for fallback in fallbacks:
        yield _compose_segments([*contains_segments, *regex_segments], fallback=fallback)
        yield _compose_segments([*contains_segments, *reversed(regex_segments)], fallback=fallback)
        yield _compose_segments([*reversed(contains_segments), *regex_segments], fallback=fallback)
        yield _compose_segments([*reversed(contains_segments), *reversed(regex_segments)], fallback=fallback)
        # An anchored regex can only pass when its literal precedes the contains
        # text; emit one regex-first composition per fallback. The declaration
        # order suffices when the unanchored literal comes first, but the
        # mirrored declaration (e.g. ("^foo", "foo")) needs the reversal so the
        # anchored pattern does not swallow its plain counterpart as a substring.
        yield _compose_ordered([*regex_segments, *contains_segments], fallback=fallback)
        yield _compose_ordered([*reversed(regex_segments), *contains_segments], fallback=fallback)
