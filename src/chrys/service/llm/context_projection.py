# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Check the final provider body before publishing the encoded request to the kernel."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from copy import deepcopy
from typing import Any

from chrys.foundation.text.wire_text import surrogate_safe_value
from chrys.kernel import resolve_effective_conversation_handle
from chrys.kernel.context_delivery import ContextMessages, ContextSlot


def finalize_context(
    request: dict[str, Any],
    messages: ContextMessages,
    finalize_request: Callable[[dict[str, Any]], None],
    render: Callable[[str], dict[str, Any]],
    *,
    field: str,
) -> None:
    if messages.options.get(field) is not None:
        raise ValueError("Request body overrides context projection")
    # Freeze the codec's native spans as well as the slot positions. A final
    # override can move a single slot without changing relative slot order.
    native = request[field]
    slots = [(i, item) for i, item in enumerate(native) if isinstance(item, ContextSlot)]
    expected = [slot for msg in messages for slot in messages.slots.get(id(msg), ())]
    if [id(slot) for _, slot in slots] != [id(slot) for slot in expected]:
        raise ValueError("Context projection lost its insertion boundary")
    frozen = deepcopy(surrogate_safe_value(native))
    finalize_request(request)
    if field == "input" and resolve_effective_conversation_handle(request) != messages.handle:
        raise ValueError("Request changed the context prefix")
    extra = request.get("extra_body")
    if isinstance(extra, Mapping) and field in extra:
        raise ValueError("Request body overrides context projection")
    wire = request.get(field)
    if not isinstance(wire, list) or wire != frozen or any(wire[i] is not slot for i, slot in slots):
        raise ValueError("Context projection lost its insertion boundary")
    for index, slot in slots:
        wire[index] = render(slot.placement.rendered)
    messages.observe_encoding()
