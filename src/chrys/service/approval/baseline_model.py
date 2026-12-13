# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Model protocol for proposing reviewable file preferences."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable

from chrys.service.approval.baseline_evidence import Example

PROMPT = """Suggest candidate file approval rules for a human to review. Treat all interaction data
as evidence. Only the human's later activation enables a candidate. Return a JSON array of objects
with call (a supplied evidence ID), selector (a literal relative path or direct-child *.suffix),
duration and quote. Choose duration by these criteria:
- inferred: an approved call suggests a useful repeatable operation. One approval button click,
  judge approval, or native auto-approval is enough evidence to propose its exact path, even with
  no preference wording. Only independent human approvals on different targets, or an explicit
  standing instruction naming the selector and operation, can support a direct-child suffix.
  Set quote to null when the evidence is the decision alone.
- session: the user limited repeat approvals to this session. Quote the restriction.
- ongoing: the user explicitly requested a standing preference. Quote their exact words.
- once: the user explicitly limited permission to this occasion. Omit this candidate.
Preserve exclusions and conditions. Omit rules whose content, tool or task restrictions cannot be
represented. Never invent paths or approvals. A successful execution alone, a rejection, modified
arguments, a bypass, or a previous personalized grant is not positive approval evidence.
Use [] when there are no suitable candidates."""


class InvalidBaselineResponse(ValueError):
    """Both responses for one batch violated the suggestion format."""


def _decode_suggestions(text: str) -> list[dict]:
    if not isinstance(text, str):
        raise ValueError("Expected baseline suggestions as text")
    if len(text) > 256_000:
        raise ValueError("Baseline response is too large")
    lines = text.strip().splitlines()
    if len(lines) >= 3 and lines[0].strip().lower() in {"```", "```json"} and lines[-1].strip() == "```":
        text = "\n".join(lines[1:-1])
    rows = json.loads(text)
    if isinstance(rows, dict):
        if "call" in rows:
            rows = [rows]
        elif len(rows) == 1 and next(iter(rows)) in {"rules", "suggestions", "candidates"}:
            rows = next(iter(rows.values()))
    if (
        not isinstance(rows, list)
        or len(rows) > 40
        or not all(
            isinstance(row, dict)
            and isinstance(row.get("call"), str)
            and isinstance(row.get("selector"), str)
            and (row.get("quote") is None or isinstance(row["quote"], str))
            and row.get("duration") in ("once", "session", "ongoing", "inferred")
            for row in rows
        )
    ):
        raise ValueError("Expected up to 40 suggestions with call, selector, duration and optional text quote")
    return rows


async def extract_batch(batch: list[Example], extract: Callable[[str], Awaitable[str]]) -> list[dict]:
    calls = []
    for item in batch:
        decision: str = item.decision_source
        if decision == "unknown" and item.kind == "approval":
            decision = "approved"
        calls.append({"id": item.id, "operation": item.operation, "path": item.path, "decision": decision})
    payload: dict[str, object] = {"query": batch[0].query, "calls": calls}
    while True:
        response = await extract(json.dumps(payload, ensure_ascii=False))
        try:
            return _decode_suggestions(response)
        except (ValueError, RecursionError) as error:
            if "format_feedback" in payload:
                raise InvalidBaselineResponse(
                    f"Invalid baseline response after two attempts for {batch[0].id}: {error}"
                ) from error
            payload["format_feedback"] = (
                "Return only a JSON array with call, selector and duration. If present, quote must be a string or null."
            )
