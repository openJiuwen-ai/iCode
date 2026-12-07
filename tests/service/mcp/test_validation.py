# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Validation rules for MCP server configuration."""

from __future__ import annotations

import pytest

from chrys.service.mcp.validation import (
    McpHttpUrlError,
    is_blank_mcp_stdio_command,
    normalize_mcp_http_url,
    validate_mcp_http_url,
)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("  HTTPS://API.Example.COM/Mcp?Key=Val#Frag  ", "https://api.example.com/Mcp?Key=Val#Frag"),
        ("HTTP://User:Pass@API.Example.COM:8443/Mcp", "http://User:Pass@api.example.com:8443/Mcp"),
        ("https://[2001:DB8::1]:8080/Mcp", "https://[2001:db8::1]:8080/Mcp"),
        ("HTTPS://{{HOST}}/Mcp", "https://{{HOST}}/Mcp"),
        ("https://A\tB.com/X", "https://A\tB.com/X"),
        ("https://Ex\r\n.com/X", "https://Ex\r\n.com/X"),
        ("FTP://API.Example.COM/mcp", "FTP://API.Example.COM/mcp"),
    ],
)
def test_normalize_mcp_http_url(raw: str, expected: str) -> None:
    assert normalize_mcp_http_url(raw) == expected


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("", McpHttpUrlError.REQUIRED),
        (None, McpHttpUrlError.REQUIRED),
        (123, McpHttpUrlError.REQUIRED),
        ("example.com/mcp", McpHttpUrlError.SCHEME),
        ("ftp://example.com/mcp", McpHttpUrlError.SCHEME),
        ("https://", McpHttpUrlError.HOST),
        ("http:///mcp", McpHttpUrlError.HOST),
        ("http://[::1", McpHttpUrlError.HOST),
        ("https://exa mple.com/mcp", McpHttpUrlError.INVALID_CHARS),
        ("https://example.com/mcp\n", McpHttpUrlError.INVALID_CHARS),
        ("https://:not-a-port/mcp", McpHttpUrlError.HOST),
        ("https://example.com:0/mcp", McpHttpUrlError.PORT),
        ("https://example.com:65536/mcp", McpHttpUrlError.PORT),
        ("https://example.com:not-a-port/mcp", McpHttpUrlError.PORT),
        ("https://example.com:-1/mcp", McpHttpUrlError.PORT),
        ("https://example.com:8080:9090/mcp", McpHttpUrlError.PORT),
        ("https://[::1]:bad/mcp", McpHttpUrlError.PORT),
        ("http://example.com", None),
        ("https://example.com/mcp", None),
        ("https://example.com:/mcp", None),
        ("https://example.com:1/mcp", None),
        ("https://example.com:8080/mcp", None),
        ("https://example.com:65535/mcp", None),
        ("https://[::1]:8080/mcp", None),
    ],
)
def test_validate_mcp_http_url(url: object, expected: McpHttpUrlError | None) -> None:
    assert validate_mcp_http_url(url) is expected


def test_is_blank_mcp_stdio_command_handles_non_strings() -> None:
    assert is_blank_mcp_stdio_command("") is True
    assert is_blank_mcp_stdio_command("   ") is True
    assert is_blank_mcp_stdio_command(None) is True
    assert is_blank_mcp_stdio_command(123) is True
    assert is_blank_mcp_stdio_command("uvx") is False
