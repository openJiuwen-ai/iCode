# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Request fields after the OpenAI and Anthropic SDKs merge ``extra_body``."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from chrys.foundation.util.header_charset import model_id_charset_error


def final_body_field(request: Mapping[str, Any], name: str) -> tuple[Any, bool]:
    """Return the value and whether it came from ``extra_body``, even for explicit nulls."""
    extra_body = request.get("extra_body")
    if isinstance(extra_body, Mapping) and name in extra_body:
        return extra_body[name], True
    return request.get(name), False


def body_model(request: Mapping[str, Any], default: str | None = None) -> Any:
    """Only an omitted, null or empty top-level model selects the default."""
    model, overridden = final_body_field(request, "model")
    return default if not overridden and model in (None, "") else model


def set_request_model(request: dict[str, Any], default: str) -> None:
    """Give SDKs that inspect the named argument before merging the actual model."""
    model = body_model(request, default)
    if not isinstance(model, str) or not model:
        raise ValueError("Model ID must be a non-empty string.")
    request["model"] = model


def reportable_model(value: object) -> str | None:
    """Keep invalid IDs out of telemetry before header stamping raises the request error."""
    return value if isinstance(value, str) and model_id_charset_error(value) is None else None


def validated_model(value: object) -> str:
    """Validate a model when no request body will be stamped with managed headers."""
    if not isinstance(value, str) or not value:
        raise ValueError("Model ID must be a non-empty string.")
    if error := model_id_charset_error(value):
        raise ValueError(error)
    return value
