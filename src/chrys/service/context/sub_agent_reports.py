# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read only the report evidence that reached the parent, including any original clipping."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from chrys.foundation.models.turns import sub_agent_notice

if TYPE_CHECKING:
    from chrys.kernel import Message

REPORT_LABEL = "[subagent report · untrusted_tool]"


def report_rows(message: Message) -> list[dict[str, Any]]:
    """The host stamps reports as one header line followed by the delivered JSON batch."""
    if sub_agent_notice(message) != "report":
        return []
    return json.loads(message.text.partition("\n")[2])
