# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Idempotent kernel backstop for oversized local tool results."""

from __future__ import annotations

from collections.abc import Sequence
from copy import copy
from typing import Any

from chrys.foundation.text.model_json import model_json
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.foundation.text.tool_output import truncate_content_texts, truncate_output
from chrys.foundation.tool_result_metadata import record_payload_truncation, tool_payload_observation

from ._content import Content

_EXCEPTION_OMITTED = "[exception omitted]"

_tokenizer = MixedLanguageTokenizer()


_CONTENT_TEXT_FIELDS = ("text", "result", "output", "message", "stdout", "stderr", "exception")
"""Every string field of a plain content the ceiling bounds."""


def _canonical_result_text(result: Any) -> str:
    try:
        return model_json(result, default=str)
    except TypeError, ValueError:
        return str(result)


def _fit_texts_before_exception(texts: list[str], ceiling: int) -> tuple[list[str | None], str]:
    """Leave room for a non-empty exception sentinel under the same ceiling."""
    exception = truncate_output(_EXCEPTION_OMITTED, ceiling)
    item_budget = max(1, ceiling - _tokenizer.count_tokens(exception))

    while item_budget >= 1:
        bounded = truncate_content_texts(texts, item_budget)
        values: list[str | None] = list(texts) if bounded is None else bounded
        joined = "\n".join([*(value for value in values if value is not None), exception])
        total = _tokenizer.count_tokens(joined)
        if total <= ceiling:
            return values, exception
        if item_budget == 1:
            break
        item_budget = max(1, item_budget - max(1, total - ceiling))

    return [None] * len(texts), exception


def _bound_items(
    items: Sequence[Content], ceiling: int, exception: str | None = None
) -> tuple[list[Content], str | None] | None:
    """Bound text items and an optional exception in the same order they are measured."""
    fields = [item.text for item in items if item.type == "text" and isinstance(item.text, str)]
    if isinstance(exception, str):
        fields.append(exception)
    if not fields:
        return None
    bounded = truncate_content_texts(fields, ceiling)
    if bounded is None:
        return None
    if isinstance(exception, str):
        exception = bounded.pop()
        if exception is None:
            bounded, exception = _fit_texts_before_exception(fields[:-1], ceiling)

    output: list[Content] = []
    replacements = iter(bounded)
    for item in items:
        if item.type == "text" and isinstance(item.text, str):
            replacement = next(replacements)
            if replacement is None:
                continue
            if replacement != item.text:
                item = copy(item)
                item.text = replacement
        output.append(item)
    record_payload_truncation(fields)
    return output, exception


def _bound_content(content: Content, ceiling: int) -> Content:
    if content.type == "function_result":
        parts = _bound_items(content.items or (), ceiling, content.exception)
        if parts is None:
            return content
        copied = copy(content)
        copied.items, copied.exception = parts
        copied.result = "\n".join(
            item.text for item in copied.items if item.type == "text" and isinstance(item.text, str) and item.text
        )
        return copied

    fields = {name: value for name in _CONTENT_TEXT_FIELDS if isinstance(value := getattr(content, name, None), str)}
    if not fields:
        return content
    texts = list(fields.values())
    bounded = truncate_content_texts(texts, ceiling)
    if bounded is None:
        return content
    copied = copy(content)
    for name, value in zip(fields, bounded, strict=True):
        setattr(copied, name, value)
    record_payload_truncation(texts)
    return copied


def apply_result_ceiling(result: Any, ceiling: int | None) -> Any:
    """Return *result* bounded to *ceiling*, copying only when it changes."""
    if ceiling is None or ceiling <= 0:
        return result

    if isinstance(result, Content):
        return _bound_content(result, ceiling)
    if isinstance(result, list) and all(isinstance(item, Content) for item in result):
        parts = _bound_items(result, ceiling)
        return result if parts is None else parts[0]

    # Measure the same serialization that was actually truncated.
    text = result if isinstance(result, str) else _canonical_result_text(result)
    bounded_text = truncate_output(text, ceiling)
    if bounded_text is text:
        return result
    record_payload_truncation(text)
    return bounded_text


def preview_result_ceiling(result: Any, ceiling: int | None, *, observation: dict[str, object]) -> Any:
    """Return what the ceiling will leave of *result*, recording the cut in *observation*.

    The middleware that reports the payload runs before this backstop and with
    the call's observation window already closed, so it reopens the window for
    this pass alone: without it the record measures text the model never sees
    and calls it untruncated.
    """
    token = tool_payload_observation.set(observation)
    try:
        return apply_result_ceiling(result, ceiling)
    finally:
        tool_payload_observation.reset(token)
