# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""System reminder delimiters and escaping shared by loading and rendering."""

from __future__ import annotations

REMINDER_TAG_OPEN = "<system-reminder>"
REMINDER_TAG_CLOSE = "</system-reminder>"
ESCAPED_REMINDER_TAG_OPEN = "&lt;system-reminder&gt;"
ESCAPED_REMINDER_TAG_CLOSE = "&lt;/system-reminder&gt;"


def escape_system_reminder_tags(text: str) -> str:
    """Defang user-authored reminder tags before text reaches the model."""
    return text.replace(REMINDER_TAG_OPEN, ESCAPED_REMINDER_TAG_OPEN).replace(
        REMINDER_TAG_CLOSE,
        ESCAPED_REMINDER_TAG_CLOSE,
    )
