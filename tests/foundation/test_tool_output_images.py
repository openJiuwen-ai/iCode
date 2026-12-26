# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Structured tool output: the SDK types and the image checks a tool result passes."""

from __future__ import annotations

from io import BytesIO

import pytest
from PIL import Image

from chrys.extensions import ImageData, ToolOutput, ToolResult
from chrys.foundation.text.images import (
    MAX_TOOL_OUTPUT_IMAGES,
    ImageProcessingError,
    validate_tool_output_images,
)


def _png(size: tuple[int, int] = (3, 2)) -> bytes:
    out = BytesIO()
    Image.new("RGB", size, (200, 10, 10)).save(out, format="PNG")
    return out.getvalue()


def test_valid_images_keep_order_and_size() -> None:
    images = (ImageData(_png((3, 2)), "image/png"), ImageData(_png((5, 7)), "image/png"))
    loaded = validate_tool_output_images(images)
    assert [(i.width, i.height) for i in loaded] == [(3, 2), (5, 7)]
    assert [i.data for i in loaded] == [i.data for i in images]


def test_mismatched_media_type_rejects_everything() -> None:
    images = (ImageData(_png(), "image/png"), ImageData(_png(), "image/jpeg"))
    with pytest.raises(ImageProcessingError):
        validate_tool_output_images(images)


def test_corrupt_and_unsupported_images_are_rejected() -> None:
    with pytest.raises(ImageProcessingError):
        validate_tool_output_images((ImageData(b"\x89PNG\r\n\x1a\nbroken", "image/png"),))
    with pytest.raises(ImageProcessingError):
        validate_tool_output_images((ImageData(_png(), "image/gif"),))


def test_too_many_images_are_rejected() -> None:
    images = tuple(ImageData(_png(), "image/png") for _ in range(MAX_TOOL_OUTPUT_IMAGES + 1))
    with pytest.raises(ImageProcessingError):
        validate_tool_output_images(images)


def test_tool_output_checks_its_fields() -> None:
    assert ToolOutput().images == ()
    assert ToolOutput("x", (ImageData(b"a", "image/png"),)).images == (ImageData(b"a", "image/png"),)
    with pytest.raises(ValueError):
        ToolOutput(images=(b"raw",))  # ty: ignore[invalid-argument-type]
    with pytest.raises(ValueError):
        ImageData(b"", "image/png")


def test_tool_result_image_count_defaults_to_zero() -> None:
    assert ToolResult(text="", failed=False, rejected=False, duration_ms=1).image_count == 0
