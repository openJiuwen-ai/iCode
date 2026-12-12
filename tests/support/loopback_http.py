# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared checks and request limits for the loopback HTTP and HTTPS tests."""

from __future__ import annotations

import ssl

import httpcore
import httpx

# Use the same limits for both sides of a loopback comparison. A cold TLS
# handshake can take seconds on Windows, and MCP's SSE read limit is 300s.
LOOPBACK_TIMEOUT = httpx.Timeout(5.0, connect=10.0)


def assert_certificate_verification_failed(error: BaseException) -> None:
    """A refused connection or a failed proxy must not satisfy the negative control."""
    assert isinstance(error, httpx.ConnectError)
    cause = error.__cause__
    assert isinstance(cause, httpcore.ConnectError)
    assert any(isinstance(arg, ssl.SSLCertVerificationError) for arg in cause.args), cause
