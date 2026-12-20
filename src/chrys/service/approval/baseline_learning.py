# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Select eligible evidence and validate model suggestions against local approval policy."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import replace
from functools import cache
from pathlib import Path

from chrys.service.approval.baseline_evidence import SESSION_SCOPE, Example
from chrys.service.approval.baseline_model import extract_batch
from chrys.service.approval.baseline_rules import Evidence, Rule, path_pattern, same_target
from chrys.service.tools.approval_targets import baseline_file_exists

_PREFERENCE = re.compile(
    r"以后|今后|每次|总是|只限|这次|允许|不要|免审|无需|不用|直接|always|never|only|allow|without asking|from now on|this time",
    re.IGNORECASE,
)
_ONE_TIME = re.compile(
    r"(?:仅限|只限|就|仅|只)(?:这一次|这次|本次)(?!会话|对话)|仅此一次|\b(?:just this once|only this (?:once|time)|this time only|only for this (?:change|call|task)|just for this (?:change|call|task))\b",
    re.IGNORECASE,
)


def slices(examples: Iterable[Example], anchors: str) -> Iterable[list[Example]]:
    if anchors not in {"query", "call", "both"}:
        raise ValueError("Unknown anchor mode")
    groups: dict[tuple[int | str, str, str, str, tuple[str, ...]], list[Example]] = {}
    for item in examples:
        if not item.can_suggest:
            continue
        by_query = bool(_PREFERENCE.search(item.query)) or item.session_only
        by_call = item.kind == "approval"
        if (anchors != "call" and by_query) or (anchors != "query" and by_call):
            groups.setdefault((item.turn, item.root, item.workspace, item.query, item.user_message_refs), []).append(
                item
            )
    return groups.values()


# Recognize an unconditional standing grant for this operation and literal selector.
# Full-message matching prevents a quoted phrase or a trailing exception from widening a rule.
_ACTION_WORDS = {
    "file.edit": ("编辑|修改", "edit(?:ing)?|modify(?:ing)?"),
    "file.overwrite": ("覆盖|覆写", "overwrit(?:e|ing)"),
    "file.create": ("创建|新建", "creat(?:e|ing)"),
}


def _standing_grant(item: Example, selector: str, quote: str) -> bool:
    if not quote or selector not in quote or quote.strip() != item.query.strip():
        return False
    zh, en = _ACTION_WORDS[item.operation]
    target = r"`?" + re.escape(selector) + r"`?"
    zh_grant = rf"(?:以后|今后|每次|总是)(?:都)?(?:允许|可以)(?:直接)?(?:{zh})\s*{target}"
    en_grant = rf"(?:always allow|from now on[,]? (?:allow|you (?:may|can))) (?:{en}) {target}"
    return re.fullmatch(rf"(?:{zh_grant}|{en_grant})[。.!\uff01]?", quote.strip(), re.IGNORECASE) is not None


def _recommended_selector(
    exact: Rule, selector: str, manual: Iterable[Evidence], file_exists: Callable[[str], bool | None]
) -> Rule:
    if "*" not in selector:
        return exact
    wide = replace(exact, selector=selector, pattern=path_pattern(selector))
    if exact.details[0].generalization == "explicit_selector":
        return wide
    witnesses: dict[str, Evidence] = {}
    for e in manual:
        if not wide.covers(exact.root, exact.workspace, exact.operation, e.path, withdrawal=False):
            continue
        # Multiple names of one file cannot justify a wider grant. A missing
        # name is normal for create evidence and still needs the alias check.
        # Normalize the selector's POSIX separators for the native spelling check.
        # Keep a string cache key so Windows paths differing in case stay distinct.
        if file_exists(str(Path(exact.root, e.path))) is None:
            continue
        if not any(same_target(exact.root, path, e.path) is not False for path in witnesses):
            witnesses.setdefault(e.path, e)
        if len(witnesses) == 2:
            details = {e.id: e for e in exact.details}
            for witness in witnesses.values():
                details[witness.id] = replace(witness, generalization="independent_user_approvals")
            return replace(wide, evidence=tuple(details), details=tuple(details.values()))
    return exact


def batches(examples: Iterable[Example], anchors: str) -> Iterable[list[Example]]:
    for group in slices(examples, anchors):
        if len(group[0].query) > 8000 or _ONE_TIME.search(SESSION_SCOPE.sub(" ", group[0].query)):
            continue
        for start in range(0, len(group), 20):
            yield group[start : start + 20]


def _proposal(row: dict, by_id: dict[str, Example]) -> tuple[Rule, str] | None:
    item = by_id.get(row["call"])
    if item is None or row["duration"] == "once":
        return None
    quote = row.get("quote") or ""
    if not isinstance(quote, str) or quote not in item.query:
        return None
    selector = row["selector"]
    try:
        pattern = path_pattern(selector)
    except ValueError:
        return None
    if not re.fullmatch(pattern, item.path):
        return None
    explicit = row["duration"] == "ongoing" and _standing_grant(item, selector, quote)
    if not quote and row["duration"] in {"ongoing", "session"}:
        return None
    if item.kind != "approval" and not explicit:
        return None
    local = item.session_only or row["duration"] == "session"
    if local and not item.session_id:
        return None
    evidence = Evidence(
        item.id,
        item.decision_source,
        "ongoing" if explicit else "inferred",
        item.user_message_refs,
        item.path,
        "explicit_selector" if explicit and "*" in selector else "none",
        item.context,
        quote if explicit else "",
        origin_session_id=item.session_id,
        turn_id=item.turn if isinstance(item.turn, str) else None,
        workspace=item.workspace,
        session_scope=item.session_id if local else None,
    )
    exact = Rule(
        item.root,
        item.workspace,
        item.operation,
        item.path,
        path_pattern(item.path),
        "candidate",
        (item.id,),
        item.session_id if local else None,
        (evidence,),
    )
    return exact, selector


async def learn(
    examples: list[Example], anchors: str, extract: Callable[[str], Awaitable[str]], *, previous: Iterable[Rule] = ()
) -> list[Rule]:
    negatives = [item for item in examples if item.can_withdraw]
    return await learn_batches(batches(examples, anchors), negatives, extract, previous=previous)


async def learn_batches(
    groups: Iterable[list[Example]],
    negatives: list[Example],
    extract: Callable[[str], Awaitable[str]],
    *,
    previous: Iterable[Rule],
) -> list[Rule]:
    """Validate the selected batches together so independent approvals can support one rule."""
    suggestions: list[tuple[Rule, str]] = []
    for batch in groups:
        by_id = {x.id: x for x in batch}
        for row in await extract_batch(batch, extract):
            proposal = _proposal(row, by_id)
            if proposal is not None:
                suggestions.append(proposal)

    # Identity comparisons may need filesystem access on case-insensitive volumes.
    return await asyncio.to_thread(_validate_scope, suggestions, negatives, previous)


def _validate_scope(
    suggestions: list[tuple[Rule, str]], negatives: list[Example], previous: Iterable[Rule]
) -> list[Rule]:
    suggestions = [
        (rule, selector) for rule, selector in suggestions if not any(item.blocks(rule) for item in negatives)
    ]
    # Only human decisions from the same scope with a recorded context and original
    # identity count. A legacy call, duplicate anchor or copied transcript cannot add a vote.
    manual: dict[tuple[str, str, str, str | None], dict[str, Evidence]] = {}
    for rule in [*previous, *(rule for rule, _ in suggestions)]:
        if rule.state == "revoked":
            continue
        scope = rule.root, rule.workspace, rule.operation, rule.session_id
        for e in rule.details:
            if (
                e.decision_source == "user"
                and e.context == "recorded"
                and e.path
                and e.workspace == rule.workspace
                and e.session_scope == rule.session_id
            ):
                manual.setdefault(scope, {})[e.id] = e

    # A witness can support several suggestions. Reuse its check only within this validation pass.
    file_exists = cache(baseline_file_exists)
    rules: dict[str, Rule] = {}
    for exact, selector in suggestions:
        scope = exact.root, exact.workspace, exact.operation, exact.session_id
        rule = _recommended_selector(exact, selector, manual.get(scope, {}).values(), file_exists)
        if any(item.blocks(rule) for item in negatives):
            continue
        rules[rule.id] = rule.merge(rules[rule.id]) if rule.id in rules else rule
    return list(rules.values())
