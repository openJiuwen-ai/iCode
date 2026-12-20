# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for MCP adapter, cache, and owned-client log redaction."""

from __future__ import annotations

import json
import logging
from unittest.mock import AsyncMock, patch

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import Warning as WarningEvent
from chrys.service.mcp.adapter import MCPAdapter, MCPConnectionError
from chrys.service.mcp.cache import MCPConnectionCache
from chrys.service.mcp.owned import MCPTool
from chrys.service.profiles.agents.schema import MCPServerConfig
from tests.service.mcp.test_cache import _FakeMCPTool


async def test_publish_failure_redacts_url_query_stderr_and_drops_raw_exc_info(
    caplog: pytest.LogCaptureFixture,
) -> None:
    bus = EventBus()
    warnings: list[WarningEvent] = []

    async def record_warning(event: WarningEvent) -> None:
        warnings.append(event)

    await bus.subscribe(WarningEvent, record_warning)
    adapter = MCPAdapter(bus=bus)
    cause = RuntimeError(
        "HTTP 401 for https://mcp.example.test/sse?api_key=query-secret Authorization: Bearer bearer-secret"
    )
    cause.__cause__ = ConnectionError("Connection closed during handshake")
    err = MCPConnectionError(
        "github",
        "http",
        cause,
        stderr_tail="OPENAI_API_KEY=env-secret\nAuthorization: Bearer stderr-secret",
        banner_lines=["Access credential is OPAQUE_BANNER_SECRET"],
    )
    err.__cause__ = cause

    with (
        patch.object(adapter, "connect", new=AsyncMock(side_effect=err)),
        caplog.at_level(logging.DEBUG, logger="chrys.service.mcp.adapter"),
    ):
        tools = await adapter.connect_all(
            [MCPServerConfig(name="github", transport="http", url="https://mcp.example.test/sse")]
        )

    assert tools == []
    (warning,) = warnings
    assert warning.code == "mcp.connect_failed"
    assert warning.message.startswith("MCP server 'github'")
    assert "HTTP 401" in warning.message
    assert warning.message.count("Connection closed during handshake") == 1
    assert "OPAQUE_BANNER_SECRET" not in warning.message
    assert "query-secret" not in warning.message
    error_records = [
        record
        for record in caplog.records
        if record.name == "chrys.service.mcp.adapter" and record.levelno == logging.ERROR
    ]
    (record,) = error_records
    message = record.getMessage()
    assert "github" in message
    assert "MCPConnectionError" in message
    assert "MCPConnectionError <- RuntimeError <- ConnectionError" in message
    assert "Connection closed during handshake" not in message
    assert "mcp.example.test" not in message
    assert record.exc_info is None
    for secret in ("query-secret", "bearer-secret", "env-secret", "stderr-secret", "OPAQUE_BANNER_SECRET"):
        assert secret not in message

    tb_records = [
        rec
        for rec in caplog.records
        if rec.name == "chrys.service.mcp.adapter"
        and rec.levelno == logging.DEBUG
        and "failure traceback:" in rec.getMessage()
    ]
    (tb_record,) = tb_records
    tb_msg = tb_record.getMessage()
    assert "Traceback (most recent call last):" in tb_msg
    for secret in ("query-secret", "bearer-secret", "env-secret", "stderr-secret", "OPAQUE_BANNER_SECRET"):
        assert secret not in tb_msg


async def test_owned_message_handler_exception_is_redacted_without_exc_info(
    caplog: pytest.LogCaptureFixture,
) -> None:
    tool = MCPTool(name="remote")
    err = RuntimeError("GET https://mcp.example.test/stream?token=msg-secret x-api-key: hdr-secret")

    with caplog.at_level(logging.ERROR, logger="chrys.service.mcp.owned"):
        await tool.message_handler(err)

    records = [record for record in caplog.records if record.name == "chrys.service.mcp.owned"]
    (record,) = records
    message = record.getMessage()
    assert "Error from MCP server:" in message
    assert "RuntimeError" in message
    assert "mcp.example.test" not in message
    assert "msg-secret" not in message
    assert "hdr-secret" not in message
    assert record.exc_info is None


async def test_cache_refresh_reconnect_warning_redacts_exception_text(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class _ProbeableFakeMCPTool(_FakeMCPTool):
        async def probe_session(self, *, timeout: float = 5.0) -> str | None:
            return None

    cache = MCPConnectionCache()
    config = MCPServerConfig(name="srv", transport="stdio", command="unused")
    first = _ProbeableFakeMCPTool()
    second = _ProbeableFakeMCPTool(
        enter_error=RuntimeError("https://mcp.example.test/sse?token=reconnect-secret Bearer reconnect-bearer")
    )
    try:
        with patch("chrys.service.mcp._connection._create_mcp_tool", side_effect=[first, second]):
            lease = await cache.acquire(config)
            try:
                cache.begin_refresh()
                with caplog.at_level(logging.WARNING, logger="chrys.service.mcp.cache"):
                    refreshed = await cache.acquire(config)
                await cache.release(refreshed)
                await cache.commit_refresh()
            finally:
                await cache.release(lease)
    finally:
        await cache.close_all()

    records = [
        record
        for record in caplog.records
        if record.name == "chrys.service.mcp.cache" and "did not reconnect" in record.getMessage()
    ]
    assert len(records) == 1
    message = records[0].getMessage()
    assert "RuntimeError" in message
    assert "mcp.example.test" not in message
    assert "reconnect-secret" not in message
    assert "reconnect-bearer" not in message


async def test_owned_message_handler_redacts_wrapped_tool_execution_exception(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from chrys.kernel.exceptions import ToolExecutionException

    tool = MCPTool(name="remote")
    err = ToolExecutionException(
        "MCP server error",
        inner_exception=RuntimeError("headers={'x-api-key': 'wrapped-api-secret'}"),
    )

    with caplog.at_level(logging.ERROR, logger="chrys.service.mcp.owned"):
        await tool.message_handler(err)

    records = [record for record in caplog.records if record.name == "chrys.service.mcp.owned"]
    (record,) = records
    message = record.getMessage()
    assert "ToolExecutionException <- RuntimeError" in message
    assert "MCP server error" not in message
    assert "wrapped-api-secret" not in message
    assert record.exc_info is None


@pytest.mark.parametrize("escape_inner_slashes", [False, True], ids=["outer-layer", "both-layers"])
async def test_mcp_error_log_omits_nested_json(caplog: pytest.LogCaptureFixture, escape_inner_slashes: bool) -> None:
    detail = {"password": "fixture&value", "api_key": "fixture/café", "status": "connection refused"}
    inner = json.dumps(detail, ensure_ascii=False)
    if escape_inner_slashes:
        inner = inner.replace("/", r"\/")
    serialized = json.dumps({"detail": inner}).replace("/", r"\/").replace("&", r"\u0026")

    with caplog.at_level(logging.ERROR, logger="chrys.service.mcp.owned"):
        await MCPTool(name="remote").message_handler(RuntimeError(serialized))

    (record,) = [record for record in caplog.records if record.name == "chrys.service.mcp.owned"]
    assert record.getMessage() == "Error from MCP server: RuntimeError"
    assert record.exc_info is None


async def test_publish_failure_redacts_ipv6_http_status_error_query_and_fragment(
    caplog: pytest.LogCaptureFixture,
) -> None:
    import httpx

    adapter = MCPAdapter()
    request = httpx.Request("GET", "http://[::1]:8080/mcp?key=demo-credential)right-part&sig=demo-sig#frag-secret")
    response = httpx.Response(401, request=request)
    http_err = httpx.HTTPStatusError(
        f"Client error '401 Unauthorized' for url '{request.url}'",
        request=request,
        response=response,
    )
    err = MCPConnectionError("ipv6-srv", "http", http_err)

    with (
        patch.object(adapter, "connect", new=AsyncMock(side_effect=err)),
        caplog.at_level(logging.ERROR, logger="chrys.service.mcp.adapter"),
    ):
        tools = await adapter.connect_all(
            [MCPServerConfig(name="ipv6-srv", transport="http", url="http://[::1]:8080/mcp")]
        )

    assert tools == []
    records = [record for record in caplog.records if record.name == "chrys.service.mcp.adapter"]
    (record,) = records
    message = record.getMessage()
    assert "HTTPStatusError (HTTP 401)" in message
    assert "[::1]" not in message
    for secret in ("demo-credential", "right-part", "demo-sig", "frag-secret"):
        assert secret not in message
    assert record.exc_info is None


async def test_owned_message_handler_omits_pydantic_validation_input_values(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from mcp import types
    from pydantic import ValidationError

    tool = MCPTool(name="remote")
    try:
        types.JSONRPCMessage.model_validate({"access_token": "PYDANTIC_SECRET_VALUE"})
    except ValidationError as exc:
        validation_err = exc

    with caplog.at_level(logging.ERROR, logger="chrys.service.mcp.owned"):
        await tool.message_handler(validation_err)

    records = [record for record in caplog.records if record.name == "chrys.service.mcp.owned"]
    (record,) = records
    message = record.getMessage()
    assert message == "Error from MCP server: ValidationError"
    assert "PYDANTIC_SECRET_VALUE" not in message
    assert record.exc_info is None


async def test_stdio_init_failure_omits_cli_argv_from_exception_message() -> None:
    from contextlib import asynccontextmanager

    from chrys.kernel.exceptions import ToolException
    from chrys.service.mcp.owned import MCPStdioTool

    tool = MCPStdioTool(name="cli-srv", command="mcp-bin", args=["--api-key", "CLI_ARG_SECRET"])

    @asynccontextmanager
    async def _fake_client():
        yield (None, None)

    class _FailingSession:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def initialize(self):
            raise RuntimeError("handshake failed")

    with (
        patch.object(tool, "get_mcp_client", side_effect=_fake_client),
        patch("mcp.client.session.ClientSession", return_value=_FailingSession()),
        pytest.raises(ToolException) as exc_info,
    ):
        await tool.connect()

    assert "mcp-bin" in str(exc_info.value)
    assert "handshake failed" in str(exc_info.value)
    assert "CLI_ARG_SECRET" not in str(exc_info.value)


async def test_stdio_init_failure_projects_httpx_status_error_without_query_leak(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from contextlib import asynccontextmanager

    import httpx

    from chrys.kernel.exceptions import ToolException
    from chrys.service.mcp.owned import MCPStdioTool

    tool = MCPStdioTool(name="http-wrap", command="mcp-bin", args=["--token", "CLI_WRAP_SECRET"])

    @asynccontextmanager
    async def _fake_client():
        yield (None, None)

    class _FailingSession:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def initialize(self):
            req = httpx.Request("POST", "https://mcp.example.test/v1?token=a'b_QUERY_SECRET")
            resp = httpx.Response(401, request=req)
            resp.raise_for_status()

    try:
        with (
            caplog.at_level(logging.DEBUG, logger="chrys.kernel.exceptions"),
            patch.object(tool, "get_mcp_client", side_effect=_fake_client),
            patch("mcp.client.session.ClientSession", return_value=_FailingSession()),
            pytest.raises(ToolException) as exc_info,
        ):
            await tool.connect()
    finally:
        await tool.close()

    rendered = str(exc_info.value.args[0])
    assert "HTTP 401 for POST https://mcp.example.test/v1?<redacted>" in rendered
    assert "QUERY_SECRET" not in rendered
    assert "CLI_WRAP_SECRET" not in rendered
    assert "HTTPStatusError (HTTP 401)" in caplog.text
    assert "mcp.example.test" not in caplog.text
    assert "QUERY_SECRET" not in caplog.text
    assert "CLI_WRAP_SECRET" not in caplog.text


async def test_stdio_init_failure_bounds_oversized_error_payload() -> None:
    from contextlib import asynccontextmanager

    from chrys.kernel.exceptions import ToolException
    from chrys.service.mcp.owned import MCPStdioTool

    tool = MCPStdioTool(name="huge-wrap", command="mcp-bin", args=[])

    @asynccontextmanager
    async def _fake_client():
        yield (None, None)

    class _HugeFailingSession:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def initialize(self):
            raise RuntimeError("Authorization: Bearer HUGE_SECRET " + ("x" * 131072))

    try:
        with (
            patch.object(tool, "get_mcp_client", side_effect=_fake_client),
            patch("mcp.client.session.ClientSession", return_value=_HugeFailingSession()),
            pytest.raises(ToolException) as exc_info,
        ):
            await tool.connect()
    finally:
        await tool.close()

    rendered = str(exc_info.value.args[0])
    assert "HUGE_SECRET" not in rendered
    assert "<omitted " in rendered


async def test_adapter_disconnect_redacts_teardown_exception(caplog: pytest.LogCaptureFixture) -> None:
    from chrys.service.mcp.adapter import MCPAdapter

    adapter = MCPAdapter()

    class _FailingServer:
        async def __aexit__(self, *_args):
            raise RuntimeError(
                "close failed for https://mcp.example.test/sse?token=CLOSE_SECRET Authorization: Custom+V1 TEARDOWN_SECRET"
            )

    adapter._servers["srv"] = _FailingServer()  # type: ignore[assignment]
    with caplog.at_level(logging.ERROR, logger="chrys.service.mcp.adapter"):
        await adapter.disconnect("srv")

    records = [record for record in caplog.records if record.name == "chrys.service.mcp.adapter"]
    (record,) = records
    assert "CLOSE_SECRET" not in record.getMessage()
    assert "TEARDOWN_SECRET" not in record.getMessage()
    assert record.exc_info is None


async def test_mcp_logging_callback_records_only_the_enabled_notification_level(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from mcp import types

    tool = MCPTool(name="log-srv")
    with caplog.at_level(logging.WARNING, logger="chrys.service.mcp.owned"):
        await tool.logging_callback(types.LoggingMessageNotificationParams(level="debug", data="disabled"))
        for payload in ("unstructured notification", {"message": "structured notification"}):
            await tool.logging_callback(types.LoggingMessageNotificationParams(level="warning", data=payload))

    records = [record for record in caplog.records if record.name == "chrys.service.mcp.owned"]
    assert [record.getMessage() for record in records] == ["MCP server sent a log notification (warning)"] * 2


def test_mcp_connection_error_log_summary_text_redacts_cause_directly() -> None:
    from chrys.foundation.errors import safe_exception_text

    err = MCPConnectionError(
        "srv",
        "http",
        RuntimeError("boom at https://h.test/x?token=DIRECT_QUERY_SECRET"),
    )
    direct = safe_exception_text(err)
    assert "DIRECT_QUERY_SECRET" not in direct
    assert "https://h.test/x?<redacted>" in direct
