# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for ACP prompt content conversion."""

from __future__ import annotations

import base64

import pytest
from acp.helpers import audio_block, image_block, resource_block, resource_link_block, text_block
from acp.schema import BlobResourceContents, TextResourceContents

from chrys.app.acp import content as content_module
from chrys.app.acp.content import AcpContentError, convert_prompt_blocks
from chrys.app.cli import acp as acp_cli
from chrys.foundation.text.images import MAX_IMAGE_BYTES, inspect_image_dimensions
from tests.support.images import image_bytes, noisy_image_bytes


def test_convert_prompt_blocks_keeps_plain_text_as_normal_user_text() -> None:
    converted = convert_prompt_blocks([text_block("hello")], vision_enabled=False)

    assert converted.message.text == "hello"
    assert converted.message.prepared_contents is None
    assert converted.has_images is False


def test_convert_prompt_blocks_attaches_images_when_vision_enabled() -> None:
    data = base64.b64encode(image_bytes("PNG")).decode("ascii")

    converted = convert_prompt_blocks([text_block("describe"), image_block(data, "image/png")], vision_enabled=True)

    assert converted.message.text == "describe"
    assert converted.message.prepared_contents is not None
    assert converted.message.prepared_contents[0] == "describe"
    assert converted.message.prepared_contents[1].media_type == "image/png"
    assert converted.has_images is True


def test_convert_prompt_blocks_types_an_image_by_its_bytes() -> None:
    data = base64.b64encode(image_bytes("JPEG")).decode("ascii")

    converted = convert_prompt_blocks([image_block(data, "image/png")], vision_enabled=True)

    assert converted.message.prepared_contents is not None
    assert converted.message.prepared_contents[-1].media_type == "image/jpeg"


def test_convert_prompt_blocks_rejects_images_the_model_apis_cannot_read() -> None:
    data = base64.b64encode(image_bytes("BMP")).decode("ascii")

    with pytest.raises(AcpContentError, match="Unsupported image format"):
        convert_prompt_blocks([image_block(data, "image/png")], vision_enabled=True)


def test_convert_prompt_blocks_rejects_images_when_vision_disabled() -> None:
    data = base64.b64encode(b"image-bytes").decode("ascii")

    with pytest.raises(AcpContentError, match="does not support image input"):
        convert_prompt_blocks([image_block(data, "image/png")], vision_enabled=False)


def test_convert_prompt_blocks_compresses_images_over_the_send_limit() -> None:
    source = noisy_image_bytes("PNG")
    assert len(source) > MAX_IMAGE_BYTES

    converted = convert_prompt_blocks(
        [image_block(base64.b64encode(source).decode("ascii"), "image/png")], vision_enabled=True
    )

    assert converted.message.prepared_contents is not None
    image = converted.message.prepared_contents[-1]
    assert image.media_type == "image/jpeg"
    data = base64.b64decode(image.uri.split(",", 1)[1])
    assert data.startswith(b"\xff\xd8\xff")
    assert len(data) <= MAX_IMAGE_BYTES
    assert inspect_image_dimensions(data) == (640, 480)


def test_convert_prompt_blocks_keeps_images_within_the_send_limit_as_sent() -> None:
    source = image_bytes("PNG", size=(64, 48))

    converted = convert_prompt_blocks(
        [image_block(base64.b64encode(source).decode("ascii"), "image/png")], vision_enabled=True
    )

    assert converted.message.prepared_contents is not None
    image = converted.message.prepared_contents[-1]
    assert image.media_type == "image/png"
    assert base64.b64decode(image.uri.split(",", 1)[1]) == source


def test_convert_prompt_blocks_rejects_images_it_cannot_compress() -> None:
    # A PNG signature in front of bytes no decoder reads.
    data = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * MAX_IMAGE_BYTES).decode("ascii")

    with pytest.raises(AcpContentError, match="could not be read as a supported image"):
        convert_prompt_blocks([image_block(data, "image/png")], vision_enabled=True)


def _minimal_png_header(width: int, height: int) -> bytes:
    import struct
    import zlib

    ihdr_body = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    ihdr_chunk = (
        struct.pack(">I", len(ihdr_body)) + b"IHDR" + ihdr_body + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr_body))
    )
    iend_chunk = struct.pack(">I", 0) + b"IEND" + struct.pack(">I", zlib.crc32(b"IEND"))
    return b"\x89PNG\r\n\x1a\n" + ihdr_chunk + iend_chunk


def test_convert_prompt_blocks_rejects_small_corrupt_and_oversized_dimension_images() -> None:
    """Images within max_bytes must still pass decoder and pixel-limit validation."""
    corrupt_small = base64.b64encode(b"\x89PNG\r\n\x1a\nnot-a-valid-png").decode("ascii")
    with pytest.raises(AcpContentError, match="could not be read as a supported image"):
        convert_prompt_blocks([image_block(corrupt_small, "image/png")], vision_enabled=True)

    # 9000x9000 (81M pixels): exceeds the project 80,000,000-pixel limit while staying below
    # Pillow's ~89.5M DecompressionBombWarning threshold, so validate_image_dimensions() is exercised.
    oversized_png = _minimal_png_header(9_000, 9_000)
    assert len(oversized_png) < MAX_IMAGE_BYTES
    with pytest.raises(AcpContentError, match="limit 80,000,000 pixels"):
        convert_prompt_blocks(
            [image_block(base64.b64encode(oversized_png).decode("ascii"), "image/png")],
            vision_enabled=True,
        )

    # 10000x10000 (100M pixels): also rejects images that trip Pillow's decompression bomb warning.
    bomb_png = _minimal_png_header(10_000, 10_000)
    assert len(bomb_png) < MAX_IMAGE_BYTES
    with pytest.raises(AcpContentError):
        convert_prompt_blocks(
            [image_block(base64.b64encode(bomb_png).decode("ascii"), "image/png")],
            vision_enabled=True,
        )


def test_convert_prompt_blocks_rejects_base64_over_the_source_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(content_module, "_MAX_BASE64_IMAGE_CHARS", 8)
    data = base64.b64encode(image_bytes("PNG")).decode("ascii")

    with pytest.raises(AcpContentError, match=r"exceeds the 32\.0 MB limit"):
        convert_prompt_blocks([image_block(data, "image/png")], vision_enabled=True)


def test_the_largest_prompt_image_fits_the_line_the_server_reads_a_message_as() -> None:
    # With room left for the rest of the prompt: a longer line ends the connection.
    assert content_module._MAX_BASE64_IMAGE_CHARS + 4 * 1024 * 1024 <= acp_cli.DEFAULT_STDIO_BUFFER_LIMIT_BYTES


def test_convert_prompt_blocks_rejects_images_over_the_source_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    source = image_bytes("PNG")
    monkeypatch.setattr(content_module, "MAX_ACP_IMAGE_BYTES", len(source) - 1)

    with pytest.raises(AcpContentError, match="exceeds the"):
        convert_prompt_blocks([image_block(base64.b64encode(source).decode("ascii"), "image/png")], vision_enabled=True)


def test_convert_prompt_blocks_rejects_audio() -> None:
    with pytest.raises(AcpContentError, match="Audio content is not supported"):
        convert_prompt_blocks([audio_block("AAAA", "audio/wav")], vision_enabled=True)


def test_convert_prompt_blocks_preserves_resource_context_as_text() -> None:
    converted = convert_prompt_blocks(
        [
            text_block("use this"),
            resource_link_block("readme", "file:///repo/README.md", mime_type="text/markdown", size=12),
            resource_block(TextResourceContents(uri="file:///repo/a.txt", text="embedded", mimeType="text/plain")),
        ],
        vision_enabled=False,
    )

    assert "use this" in converted.message.text
    assert "Resource link: readme" in converted.message.text
    assert "URI: file:///repo/README.md" in converted.message.text
    assert "Embedded resource: file:///repo/a.txt (text/plain)" in converted.message.text
    assert "embedded" in converted.message.text


def test_convert_prompt_blocks_rejects_embedded_blobs() -> None:
    with pytest.raises(AcpContentError, match="Embedded blob resources are not supported"):
        convert_prompt_blocks(
            [resource_block(BlobResourceContents(uri="file:///repo/blob.bin", blob="AAAA"))],
            vision_enabled=True,
        )
