# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for ChrysException logging redaction."""

from __future__ import annotations

import logging

import pytest

from chrys.kernel.exceptions import ChrysException, ToolExecutionException


def test_chrys_exception_debug_log_redacts_message_and_inner_exception(caplog: pytest.LogCaptureFixture) -> None:
    inner = RuntimeError("GET https://mcp.example.test/sse?token=secret-query Authorization: Bearer secret-bearer")
    with caplog.at_level(logging.DEBUG, logger="chrys.kernel.exceptions"):
        err = ToolExecutionException(
            "Failed MCP call with x-api-key: secret-key",
            inner_exception=inner,
        )

    assert err.args[0] == "Failed MCP call with x-api-key: secret-key"
    assert err.args[1] is inner
    records = [record for record in caplog.records if record.name == "chrys.kernel.exceptions"]
    (record,) = records
    message = record.getMessage()
    assert message == "ToolExecutionException (cause: RuntimeError)"
    assert "RuntimeError" in message
    assert "secret-query" not in message
    assert "secret-bearer" not in message
    assert "secret-key" not in message
    assert record.exc_info is None


def test_chrys_exception_skips_debug_logging_at_info_level(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.INFO, logger="chrys.kernel.exceptions"):
        ChrysException("x-api-key: hidden", inner_exception=ValueError("Bearer hidden"))

    records = [record for record in caplog.records if record.name == "chrys.kernel.exceptions"]
    assert records == []
