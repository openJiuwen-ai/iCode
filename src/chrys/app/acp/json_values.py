# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Turn free-form Python values into plain JSON data for the ACP wire.

The ACP SDK encodes every outgoing message with ``json.dumps`` (a model's
fields are dumped in Python mode first), so one value JSON cannot encode fails
the send, and a failed send inside a prompt fails the whole turn. Even a
typed string can contain surrogates. Project it with :func:`json_text` before
applying display limits. Fields typed ``Any`` need more work: tool arguments
come back from validation as whatever the tool's parameter types are (a
``datetime``, a ``Path``), sub-agent tool-result metadata carries the mutation
tracker's dataclasses with enum members and the raw paths of failed tool
calls, and profile metadata keeps the dates and sets YAML parsed. Every such
field passes through :func:`to_json_value` on its way into a payload.
In-process events keep the original objects, which the TUI reads by type.
"""

from __future__ import annotations

import base64
import json
import math
import os
from collections.abc import Mapping
from dataclasses import fields, is_dataclass
from datetime import date, time
from enum import Enum
from typing import Any

from pydantic import BaseModel

from chrys.foundation.platform.files import surrogate_safe_text

type JsonValue = bool | int | float | str | list[JsonValue] | dict[str, JsonValue] | None


def to_json_value(value: object) -> JsonValue:
    """Return *value* as plain JSON data.

    Enum members become their ``value``; dataclasses objects keyed by field
    name, and pydantic models objects as they serialize (by alias where one is
    declared, the keys a tool's argument schema shows); dates and times ISO 8601
    text; paths their ``os.fspath`` text; bytes UTF-8 text with replacement
    characters; tuples and sets arrays (sets in a stable order); mapping keys
    strings; non-finite floats ``null`` (``json.dumps`` would write ``NaN``,
    which JSON parsers reject). In strings, keys included, a surrogate pair
    (YAML reads the escape ``\\ud83d\\ude00`` as one) becomes the character it
    encodes, and an unpaired surrogate (an undecodable byte in a path) the
    ``\\udcXX`` text that :func:`surrogate_safe_text` writes, since strict
    parsers refuse the escape ``json.dumps`` would write for it. Any other
    object becomes ``str(value)``. The
    conversion itself raises only on a cyclic value, but an object's own
    ``__str__`` or ``model_dump`` can.
    """
    if isinstance(value, Enum):
        return to_json_value(value.value)
    if value is None or isinstance(value, bool | int):
        return value
    if isinstance(value, str):
        return json_text(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, Mapping):
        return to_json_object(value)
    if isinstance(value, list | tuple):
        return [to_json_value(member) for member in value]
    if isinstance(value, set | frozenset):
        return sorted((to_json_value(member) for member in value), key=repr)
    if is_dataclass(value) and not isinstance(value, type):
        return {field.name: to_json_value(getattr(value, field.name)) for field in fields(value)}
    if isinstance(value, BaseModel):
        return to_json_value(value.model_dump(by_alias=True))
    if isinstance(value, date | time):
        return value.isoformat()
    if isinstance(value, os.PathLike):
        return to_json_value(os.fspath(value))
    if isinstance(value, bytes | bytearray | memoryview):
        return bytes(value).decode("utf-8", errors="replace")
    return json_text(str(value))


def to_json_object(value: Mapping[Any, object]) -> dict[str, JsonValue]:
    """Return a mapping as a JSON object, converting keys and values alike."""
    return {_json_key(key): to_json_value(member) for key, member in value.items()}


def json_text(text: str) -> str:
    """Return *text* as a strict JSON parser accepts it: pairs joined, unpaired surrogates spelled ``\\udcXX``."""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        # Pairs are joined first: `surrogate_safe_text` spells out every surrogate.
        return surrogate_safe_text(text.encode("utf-16", "surrogatepass").decode("utf-16", "surrogatepass"))
    return text


PATH_KEY_PREFIX = "path-b64:"


def encode_wire_path_key(path: str) -> str:
    """Encode *path* losslessly for exact ACP round-trips (including lone surrogates)."""
    raw = path.encode("utf-8", errors="surrogatepass")
    return PATH_KEY_PREFIX + base64.urlsafe_b64encode(raw).decode("ascii")


def decode_wire_path_key(key: str) -> str:
    """Decode a wire path key produced by :func:`encode_wire_path_key`."""
    if not key.startswith(PATH_KEY_PREFIX):
        raise ValueError("Invalid path key.")
    encoded = key.removeprefix(PATH_KEY_PREFIX)
    try:
        raw = base64.urlsafe_b64decode(encoded.encode("ascii"))
        if base64.urlsafe_b64encode(raw).decode("ascii") != encoded:
            raise ValueError("Invalid path key.")
        return raw.decode("utf-8", errors="surrogatepass")
    except (ValueError, UnicodeDecodeError) as exc:
        raise ValueError("Invalid path key.") from exc


PROFILE_ID_KEY_PREFIX = "profile-b64:"


def wire_profile_id(profile_id: str) -> str:
    """Return the ACP wire identifier for a model profile ID.

    Valid UTF-8 IDs pass through unchanged; IDs containing surrogates use a
    lossless ``profile-b64:`` encoding so distinct IDs never collide on the wire.
    """
    try:
        profile_id.encode("utf-8")
    except UnicodeEncodeError:
        raw = profile_id.encode("utf-8", errors="surrogatepass")
        return PROFILE_ID_KEY_PREFIX + base64.urlsafe_b64encode(raw).decode("ascii")
    return profile_id


def decode_wire_profile_id(wire_id: str) -> str:
    """Decode an ACP wire model profile ID produced by :func:`wire_profile_id`."""
    if not wire_id.startswith(PROFILE_ID_KEY_PREFIX):
        return wire_id
    encoded = wire_id.removeprefix(PROFILE_ID_KEY_PREFIX)
    try:
        raw = base64.urlsafe_b64decode(encoded.encode("ascii"))
        if base64.urlsafe_b64encode(raw).decode("ascii") != encoded:
            raise ValueError("Invalid model profile id.")
        decoded = raw.decode("utf-8", errors="surrogatepass")
        if wire_profile_id(decoded) != wire_id:
            raise ValueError("Invalid model profile id.")
        return decoded
    except (ValueError, UnicodeDecodeError) as exc:
        raise ValueError("Invalid model profile id.") from exc


def _wire_tokens(text: str) -> list[str]:
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        joined = text.encode("utf-16", "surrogatepass").decode("utf-16", "surrogatepass")
        return [surrogate_safe_text(ch) if 0xD800 <= ord(ch) <= 0xDFFF else ch for ch in joined]
    return list(text)


def json_text_prefix(text: str, limit: int, *, ellipsis: str = "…") -> str:
    """Truncate *text* to at most *limit* wire characters without splitting ``\\udcXX`` escapes."""
    if limit <= 0:
        return ""
    tokens = _wire_tokens(text)
    if sum(len(tok) for tok in tokens) <= limit:
        return "".join(tokens)
    budget = limit - len(ellipsis)
    if budget <= 0:
        return ellipsis[:limit]
    kept: list[str] = []
    used = 0
    for tok in tokens:
        if used + len(tok) > budget:
            break
        kept.append(tok)
        used += len(tok)
    return "".join(kept) + ellipsis


def json_text_suffix(text: str, limit: int, *, ellipsis: str = "") -> str:
    """Keep the trailing *limit* wire characters of *text* without splitting ``\\udcXX`` escapes."""
    if limit <= 0:
        return ""
    tokens = _wire_tokens(text)
    if sum(len(tok) for tok in tokens) <= limit:
        return "".join(tokens)
    budget = limit - len(ellipsis)
    if budget <= 0:
        return ellipsis[:limit]
    kept: list[str] = []
    used = 0
    for tok in reversed(tokens):
        if used + len(tok) > budget:
            break
        kept.append(tok)
        used += len(tok)
    kept.reverse()
    return ellipsis + "".join(kept)


def _json_key(key: object) -> str:
    plain = to_json_value(key)
    # A converted value always encodes; non-string keys read as their JSON text.
    return plain if isinstance(plain, str) else json.dumps(plain)
