# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP replay shows tool-result images as text only."""

from __future__ import annotations

from typing import Any

from chrys.app.acp.history import _tool_call_result
from chrys.kernel import Content

_PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16


def _replay(result: list[Content]) -> Any:
    content = Content.from_function_result("c1", result=result).to_dict()
    return _tool_call_result(content, "replay-1", "view_image", "read")


def test_pure_image_result_replays_a_placeholder_without_bytes() -> None:
    update = _replay([Content.from_data(_PNG, "image/png")])

    [block] = update.content
    assert block.content.text == "[image/png image]"
    assert "base64" not in update.model_dump_json()


def test_text_result_keeps_its_text_when_images_follow() -> None:
    update = _replay([Content.from_text("caption"), Content.from_data(_PNG, "image/png")])

    [block] = update.content
    assert block.content.text == "caption"
