"""Limit the delivery projection only; retain complete records and failure history."""

from .render import (
    append_before_open_loops,
    render_active_brief_with_actions,
)


def delivery_body(
    session,
    budget: int | None,
    *,
    requirement_excerpt_chars: int = 80,
    claim_excerpt_chars: int = 160,
) -> tuple[str, int, tuple[str, ...]]:
    evidence = session.evidence.snapshot()
    body = session.brief_for_request()
    original_chars = len(body)
    if budget is None or original_chars <= budget:
        return body, original_chars, ()

    notice = "Brief compressed; inspect_brief by R/K/C/E ID for full text."
    suffix = "\n\n" + notice
    compact, actions = render_active_brief_with_actions(
        session._current_claims(),
        session.goals.snapshot(),
        evidence,
        repo_path=session._repo_path(),
        brief_budget_chars=budget - len(suffix),
        requirement_excerpt_chars=requirement_excerpt_chars,
        claim_excerpt_chars=claim_excerpt_chars,
        review_only=session.claims.review_only,
    )
    return append_before_open_loops(compact, suffix), original_chars, ("brief_budget_exceeded", *actions)
