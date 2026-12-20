# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The reasoning fields Chat Completions dialects use, read and replayed.

Compatible endpoints put the model's reasoning in one of three message
fields: ``reasoning_details`` (OpenRouter; structured), ``reasoning_content``
(DeepSeek, GLM, Kimi; plaintext) or vLLM's newer ``reasoning`` (plaintext,
sometimes a mirror of one of the others). Each captured value is stamped
with the field it came from, and replay sends it back under that field only.
Replay depends on the dialect, never on the provider: Kimi runs on the plain
``openai`` provider. ``reasoning_details`` may hold state only the endpoint
that sent it can read, so it is stamped with that endpoint and replays only
there; plaintext replays anywhere. Tool-call ``extra_content`` can carry
the same kind of endpoint-specific state, scoped to an individual call.
"""

from __future__ import annotations

import json
import logging
import math
from collections.abc import Collection, Mapping, Sequence
from typing import TYPE_CHECKING, Any, cast

from chrys.foundation.reasoning_origin import (
    TOOL_CALL_EXTRA_CONTENT_KEY,
    TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY,
    replays_to,
)
from chrys.kernel import Content, Message
from chrys.kernel._content import _ANTHROPIC_REDACTED_THINKING_KEY
from chrys.service.llm.reasoning_display import REASONING_SUMMARY_KEY

if TYPE_CHECKING:
    from chrys.foundation.reasoning_origin import ReasoningOrigin

    from .client import ChatCompletionsVariant

logger = logging.getLogger(__name__)

REASONING_DETAILS_FIELD = "reasoning_details"
REASONING_CONTENT_FIELD = "reasoning_content"
REASONING_FIELD = "reasoning"
REASONING_FORMAT_KEY = "openai_reasoning_format"

REASONING_FIELDS: tuple[str, ...] = (REASONING_DETAILS_FIELD, REASONING_CONTENT_FIELD, REASONING_FIELD)


def _clone_json_value(value: object) -> object:
    """Copy a JSON value without coercing keys or accepting non-finite numbers."""
    if isinstance(value, Mapping):
        cloned: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise ValueError("Non-string JSON object key")
            cloned[key] = _clone_json_value(item)
        return cloned
    if isinstance(value, (list, tuple)):
        return [_clone_json_value(item) for item in value]
    if value is None or isinstance(value, (str, bool, int)) or (isinstance(value, float) and math.isfinite(value)):
        return value
    raise ValueError("Invalid JSON value")


def _clone_extra_content(value: object) -> dict[str, Any] | None:
    """Keep only non-empty JSON objects, both on capture and when reading saved history."""
    if value is None:
        return None
    try:
        if isinstance(value, Mapping):
            return cast("dict[str, Any]", _clone_json_value(value)) or None
    except ValueError, RecursionError:
        pass
    logger.debug("Ignoring invalid Chat Completions tool call extra_content")
    return None


def extract_tool_call_extra_content(call: Any) -> dict[str, Any] | None:
    """Read a whole SDK tool call's or a streamed fragment's provider metadata."""
    extra = getattr(call, "extra_content", None)
    if extra is None and isinstance(model_extra := getattr(call, "model_extra", None), Mapping):
        extra = model_extra.get("extra_content")
    return _clone_extra_content(extra)


def _merge_extra_content(
    existing: dict[str, Any] | None, incoming: dict[str, Any] | None, *, path: tuple[str, ...] = ()
) -> dict[str, Any] | None:
    if existing is None and incoming is None:
        return None
    earlier, later = existing or {}, incoming or {}
    merged: dict[str, Any] = {}
    for key, value in (earlier | later).items():
        before, after = earlier.get(key), later.get(key)
        if isinstance(before, dict) and isinstance(after, dict):
            merged[key] = _merge_extra_content(before, after, path=(*path, key))
        elif (
            path == ("google",)
            and key == "thought_signature"
            and isinstance(before, str)
            and before != ""
            and after in (None, "")
        ):
            merged[key] = before
        else:
            merged[key] = _clone_json_value(value)
    return merged


def merge_tool_call_extra_content(
    existing: dict[str, Any] | None, incoming: dict[str, Any] | None
) -> dict[str, Any] | None:
    """Combine validated fragments of one call, replacing all but nested objects.

    A non-empty ``google.thought_signature`` string is kept when a later
    fragment carries ``None`` or ``""`` as a placeholder.
    """
    return _merge_extra_content(existing, incoming)


def tool_call_extra_content_props(
    extra_content: Mapping[str, Any] | None,
    *,
    origin: ReasoningOrigin | None = None,
    provider: str | None = None,
) -> dict[str, Any] | None:
    """Stamp only calls carrying provider metadata, such as a Gemini thought signature."""
    if (extra := _clone_extra_content(extra_content)) is None:
        return None
    props: dict[str, Any] = {TOOL_CALL_EXTRA_CONTENT_KEY: extra}
    if origin is not None:
        origin.stamp(props)
    if isinstance(provider, str) and provider:
        props[TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY] = provider
    return props


def tool_call_extra_content(
    content: Content,
    *,
    origin: ReasoningOrigin | None = None,
    provider: str | None = None,
) -> dict[str, Any] | None:
    """A fresh wire copy of the metadata this call may replay to *origin* and *provider*."""
    props = content.additional_properties
    if TOOL_CALL_EXTRA_CONTENT_KEY not in props or not replays_to(props, origin):
        return None
    if TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY in props:
        stored_provider = props[TOOL_CALL_EXTRA_CONTENT_PROVIDER_KEY]
        if not (isinstance(stored_provider, str) and bool(stored_provider) and stored_provider == provider):
            return None
    return _clone_extra_content(props[TOOL_CALL_EXTRA_CONTENT_KEY])


def reasoning_fields(source: Any) -> dict[str, Any]:
    """The reasoning fields an SDK message or delta carries, by wire name.

    ``reasoning`` counts only when it is not a mirror: beside
    ``reasoning_details`` it is that structure's plaintext, kept as the
    details content's display text (:func:`details_display`), and equal to
    ``reasoning_content`` it is the same text twice.
    """
    found = {
        name: value
        for name in (REASONING_DETAILS_FIELD, REASONING_CONTENT_FIELD)
        if (value := getattr(source, name, None)) is not None
    }
    plain = getattr(source, REASONING_FIELD, None)
    if plain is not None and REASONING_DETAILS_FIELD not in found and found.get(REASONING_CONTENT_FIELD) != plain:
        found[REASONING_FIELD] = plain
    return found


def details_display(source: Any, details: Any) -> tuple[str | None, bool]:
    """The readable text of a ``reasoning_details`` value, and whether it is only a summary.

    A gateway's plaintext ``reasoning`` beside it is that text; otherwise it
    is the text of the details' ``reasoning.text`` and ``reasoning.summary``
    items. Encrypted and unknown items have none.
    """
    kinds: set[str] = set()
    texts: list[str] = []
    for item in cast("list[Any]", details) if isinstance(details, list) else ():
        if not isinstance(item, Mapping):
            continue
        item = cast("Mapping[str, Any]", item)
        kind = item.get("type")
        text = item.get("text") if kind == "reasoning.text" else item.get("summary")
        if kind in ("reasoning.text", "reasoning.summary") and isinstance(text, str):
            kinds.add(kind)
            texts.append(text)
    plain = getattr(source, REASONING_FIELD, None)
    text = plain if isinstance(plain, str) else "".join(texts)
    return text or None, kinds == {"reasoning.summary"}


# --- capture ----------------------------------------------------------------


def message_reasoning(message: Any, *, origin: ReasoningOrigin | None = None) -> list[Content]:
    """A whole choice message's reasoning, one content per field, shaped as a streamed delta's.

    A plaintext field that is not a string keeps the protected JSON payload
    it replays as.
    """
    return [
        _reasoning_content(name, value, origin=origin, source=message)
        if name == REASONING_DETAILS_FIELD or isinstance(value, str)
        else Content.from_text_reasoning(
            protected_data=json.dumps(value), additional_properties={REASONING_FORMAT_KEY: name}
        )
        for name, value in reasoning_fields(message).items()
    ]


def message_reasoning_props(message: Any, *, origin: ReasoningOrigin | None = None) -> dict[str, Any]:
    """The same fields as message properties, the leading one named as the format.

    They duplicate the contents :func:`message_reasoning` returns; replay
    prefers the contents. A ``reasoning_details`` among them is stamped with
    *origin*.
    """
    props = reasoning_fields(message)
    if props:
        props[REASONING_FORMAT_KEY] = next(iter(props))
    if origin is not None and REASONING_DETAILS_FIELD in props:
        origin.stamp(props)
    return props


def delta_reasoning(
    fields: Mapping[str, Any], *, include_plain: bool, origin: ReasoningOrigin | None = None, source: Any = None
) -> list[Content]:
    """The reasoning contents of one streamed delta's fields.

    A plaintext field is the display text itself, left out when
    *include_plain* is false; *source* is the delta the fields were read from.
    """
    contents: list[Content] = []
    for name, value in fields.items():
        if name == REASONING_DETAILS_FIELD or (include_plain and isinstance(value, str)):
            contents.append(_reasoning_content(name, value, origin=origin, source=source))
        elif include_plain:
            logger.debug("Ignoring non-string Chat Completions reasoning delta of type %s", type(value).__name__)
    return contents


def _reasoning_content(name: str, value: Any, *, origin: ReasoningOrigin | None, source: Any) -> Content:
    """One field's reasoning content: plaintext as its text, ``reasoning_details`` as a protected payload.

    The details are stamped with *origin*, the endpoint that sent them, and
    shown as the text :func:`details_display` reads from *source*.
    """
    properties = _capture_props(name, origin)
    if name != REASONING_DETAILS_FIELD:
        return Content.from_text_reasoning(text=value, additional_properties=properties)
    text, summary = details_display(source, value)
    if summary:
        properties[REASONING_SUMMARY_KEY] = True
    return Content.from_text_reasoning(text=text, protected_data=json.dumps(value), additional_properties=properties)


def _capture_props(field: str, origin: ReasoningOrigin | None) -> dict[str, Any]:
    """A captured content's properties: its field, and for ``reasoning_details`` the endpoint."""
    props: dict[str, Any] = {REASONING_FORMAT_KEY: field}
    if origin is not None and field == REASONING_DETAILS_FIELD:
        origin.stamp(props)
    return props


# --- replay -----------------------------------------------------------------


def replays_reasoning(messages: Sequence[Message], *, variant: ChatCompletionsVariant, request_has_tools: bool) -> bool:
    """Whether this request sends historical reasoning back.

    By default it always does: endpoints with preserved thinking (GLM) need it
    on every multi-turn request, and Kimi needs every assistant message's
    ``reasoning_content``. Scoping replay by provider is impossible (Kimi and
    OpenAI share ``openai``, differing only by base URL) and unnecessary:
    OpenAI's Chat Completions API drops unknown message-level fields before
    tokenization (checked live: no 400, no prompt tokens), so any history
    replays safely. Its strict validation covers top-level request
    parameters only.

    A variant that replays reasoning only with tools (DeepSeek) does so on a
    request that sends tools or follows a tool interaction.
    """
    if not variant.reasoning_with_tools or request_has_tools:
        return True
    return any(
        message.role == "tool"
        or any(content.type in ("function_call", "function_result") for content in message.contents)
        for message in messages
    )


def pad_reasoning_content(wire: list[dict[str, Any]]) -> None:
    """Give every assistant wire message a ``reasoning_content``, empty where it had none.

    Once tools are in play DeepSeek wants one on each assistant message, and
    history another model wrote (or DeepSeek with thinking off) has none.
    Only the wire copy changes.
    """
    for message in wire:
        if message.get("role") == "assistant":
            message.setdefault(REASONING_CONTENT_FIELD, "")


def contribution(content: Content, *, origin: ReasoningOrigin | None = None) -> tuple[str, Any] | None:
    """The field and value one reasoning content replays as to the endpoint *origin*, or ``None``.

    Reasoning another endpoint issued replays as nothing. The format stamp
    names the field. A stamp naming none of these fields belongs to another
    dialect, whose state would be forged by replaying it here. A protected
    payload replays when it decodes as JSON to something other than
    ``null``; anything else is another provider's opaque state (Responses
    encrypted reasoning, Anthropic signatures) and silences the content's
    text as well. Without a payload, a stamped content replays its text. An
    unstamped content, from before the stamp existed, replays only a
    decodable payload, as ``reasoning_details``.
    """
    properties = content.additional_properties
    if properties.get(_ANTHROPIC_REDACTED_THINKING_KEY) or not replays_to(properties, origin):
        return None
    stamp = properties.get(REASONING_FORMAT_KEY)
    field = stamp if stamp in REASONING_FIELDS else None
    if field is None and REASONING_FORMAT_KEY in properties:
        return None
    if content.protected_data is not None:
        payload = _decoded_payload(content.protected_data)
        if payload is None:
            return None
        return field or REASONING_DETAILS_FIELD, payload
    if field is not None and content.text is not None:
        return field, content.text
    return None


def fold(fields: dict[str, Any], field: str, payload: Any) -> None:
    """Add one contribution to a per-field aggregate.

    Plaintext fields concatenate strings and ``reasoning_details`` extends
    lists; any other pairing keeps the later value.
    """
    if field in fields:
        earlier = fields[field]
        if field == REASONING_DETAILS_FIELD:
            if isinstance(earlier, list) and isinstance(payload, list):
                payload = [*cast("list[Any]", earlier), *cast("list[Any]", payload)]
        elif isinstance(earlier, str) and isinstance(payload, str):
            payload = earlier + payload
    fields[field] = payload


def replayable_fields(message: Message, *, origin: ReasoningOrigin | None = None) -> dict[str, Any]:
    """The reasoning fields a message replays to the endpoint *origin*, aggregated in capture order.

    Its contents decide (see :func:`contribution`); the copy kept in the
    message properties fills in only fields no content supplied.
    """
    fields: dict[str, Any] = {}
    for content in message.contents:
        if content.type == "text_reasoning" and (found := contribution(content, origin=origin)) is not None:
            fold(fields, *found)
    fields.update(stored_reasoning(message, skip=fields, origin=origin))
    return fields


def stored_reasoning(
    message: Message, *, skip: Collection[str] = (), origin: ReasoningOrigin | None = None
) -> dict[str, Any]:
    """The reasoning fields kept in the message properties, except those in *skip*.

    A ``reasoning_details`` an endpoint other than *origin* sent is left out.
    """
    properties = message.additional_properties
    if not replays_to(properties, origin):
        skip = {*skip, REASONING_DETAILS_FIELD}
    return {
        name: properties[name] for name in REASONING_FIELDS if name not in skip and properties.get(name) is not None
    }


def _decoded_payload(protected_data: str) -> Any | None:
    """A Chat Completions client's own JSON payload; ``None`` for anything else."""
    try:
        return json.loads(protected_data)
    except ValueError:
        return None
