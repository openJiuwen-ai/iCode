# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for raw LLM HTTP request/response logging."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import subprocess
import sys

import pytest

from chrys.foundation.config.settings import SESSION_ROOT_DIR_ENV_VAR
from chrys.foundation.errors import REDACTED
from chrys.foundation.platform.process import windows_hidden_subprocess_kwargs
from chrys.foundation.util.chrys_headers import X_SESSION_ID_HEADER
from chrys.foundation.util.session_ids import session_short_id
from chrys.service.llm.raw_http_log import (
    RAW_HTTP_LOG_ENV,
    RAW_HTTP_LOG_FILE,
    build_raw_http_event_hooks,
    raw_http_log_path,
    raw_http_logging_enabled,
)
from chrys.service.profiles.models.schema import ModelProfile


def _profile() -> ModelProfile:
    return ModelProfile(id="profile-1", name="Debug Profile", provider="openai", model_id="gpt-debug")


def test_raw_http_logging_disabled_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(RAW_HTTP_LOG_ENV, raising=False)

    assert RAW_HTTP_LOG_ENV == "CHRYS_DEBUG_LLM_RAW_HTTP_LOG"
    assert raw_http_logging_enabled() is False
    assert raw_http_log_path("sess-1", None) is None


def test_raw_http_log_path_uses_session_dir(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    monkeypatch.setenv(RAW_HTTP_LOG_ENV, "1")

    assert raw_http_log_path("sess-1", tmp_path) == tmp_path / RAW_HTTP_LOG_FILE


def test_raw_http_log_path_uses_session_root_env(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    custom_root = tmp_path / "custom-root"
    monkeypatch.setenv(RAW_HTTP_LOG_ENV, "1")
    monkeypatch.setenv(SESSION_ROOT_DIR_ENV_VAR, str(custom_root))

    assert (
        raw_http_log_path("sess-1", None) == custom_root / "sessions" / session_short_id("sess-1") / RAW_HTTP_LOG_FILE
    )


@pytest.mark.asyncio
async def test_raw_http_event_hooks_write_full_request_and_response(tmp_path) -> None:
    import httpx

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-raw")

    async def _handler(request: httpx.Request) -> httpx.Response:
        assert await request.aread() == b'{"prompt":"hello"}'
        return httpx.Response(
            200,
            headers={"X-Request-Id": "resp-123", "Content-Type": "application/json"},
            content=b'{"ok":true}',
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        response = await client.post(
            "https://example.test/v1/chat/completions",
            headers={"Authorization": "Bearer raw-secret"},
            content=b'{"prompt":"hello"}',
        )

    assert response.text == '{"ok":true}'
    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert [record["event"] for record in records] == ["request", "response"]
    assert records[0]["exchange_id"] == records[1]["exchange_id"]
    assert records[0]["session_id"] == "sess-raw"
    assert records[0]["model_profile"] == {
        "id": "profile-1",
        "name": "Debug Profile",
        "provider": "openai",
        "model_id": "gpt-debug",
    }

    request_headers = dict(records[0]["request"]["headers"])
    assert request_headers["authorization"] == f"Bearer {REDACTED}"
    assert records[0]["request"]["method"] == "POST"
    assert records[0]["request"]["url"] == "https://example.test/v1/chat/completions"
    assert records[0]["request"]["body"] == {
        "size_bytes": 18,
        "encoding": "utf-8",
        "json": {"prompt": "hello"},
    }

    response_headers = dict(records[1]["response"]["headers"])
    assert response_headers["x-request-id"] == "resp-123"
    assert records[1]["response"]["status_code"] == 200
    assert records[1]["response"]["body"] == {
        "size_bytes": 11,
        "encoding": "utf-8",
        "json": {"ok": True},
    }


@pytest.mark.asyncio
async def test_raw_http_event_hooks_use_wire_session_header_for_log_session_id(tmp_path) -> None:
    import httpx

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="client-session")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"ok":true}')

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        await client.post(
            "https://example.test/v1/chat/completions",
            headers={X_SESSION_ID_HEADER: "wire-session"},
            content=b"{}",
        )

    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert [record["session_id"] for record in records] == ["wire-session", "wire-session"]


@pytest.mark.asyncio
async def test_raw_http_event_hooks_use_wire_session_header_for_streaming_response(tmp_path) -> None:
    import httpx

    class _TwoChunkStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"hello "
            yield b"world"

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="client-session")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=_TwoChunkStream())

    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client,
        client.stream("GET", "https://example.test/stream", headers={X_SESSION_ID_HEADER: "wire-session"}) as response,
    ):
        _ = [chunk async for chunk in response.aiter_bytes()]

    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    # The streaming response record is appended lazily as bytes are consumed; it
    # must still carry the per-request wire session id, not the client default.
    assert [record["event"] for record in records] == ["request", "response"]
    assert [record["session_id"] for record in records] == ["wire-session", "wire-session"]


@pytest.mark.asyncio
async def test_raw_http_event_hooks_keep_concurrent_request_session_ids_distinct(tmp_path) -> None:
    import httpx

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="client-session")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"ok":true}')

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        await asyncio.gather(
            client.post(
                "https://example.test/v1/chat/completions",
                headers={X_SESSION_ID_HEADER: "route-a"},
                content=b"{}",
            ),
            client.post(
                "https://example.test/v1/chat/completions",
                headers={X_SESSION_ID_HEADER: "route-b"},
                content=b"{}",
            ),
        )

    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    # Correlation is per-``httpx.Request`` (via request.extensions), so two
    # concurrent requests sharing one client must not cross-contaminate: each
    # request+response pair shares exactly one wire session id, and the two
    # pairs carry the two distinct ids.
    session_ids_by_exchange: dict[str, set[str]] = {}
    for record in records:
        session_ids_by_exchange.setdefault(record["exchange_id"], set()).add(record["session_id"])

    assert len(session_ids_by_exchange) == 2
    assert all(len(ids) == 1 for ids in session_ids_by_exchange.values())
    assert {next(iter(ids)) for ids in session_ids_by_exchange.values()} == {"route-a", "route-b"}


@pytest.mark.asyncio
async def test_raw_http_event_hooks_preserve_non_utf8_bodies(tmp_path) -> None:
    import httpx

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-raw")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"\xff\x00")

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        await client.post("https://example.test/binary", content=b"\xfe")

    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert records[0]["request"]["body"] == {"size_bytes": 1, "encoding": "base64", "base64": "/g=="}
    assert records[1]["response"]["body"] == {"size_bytes": 2, "encoding": "base64", "base64": "/wA="}


@pytest.mark.asyncio
async def test_raw_http_event_hooks_do_not_preconsume_streaming_response(tmp_path) -> None:
    import httpx

    class _TwoChunkStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"hello "
            yield b"world"

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-raw")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=_TwoChunkStream())

    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client,
        client.stream("GET", "https://example.test/stream") as response,
    ):
        chunks = [chunk async for chunk in response.aiter_bytes()]

    assert chunks == [b"hello ", b"world"]
    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert [record["event"] for record in records] == ["request", "response"]
    assert records[1]["response"]["body"] == {
        "size_bytes": 11,
        "encoding": "utf-8",
        "text": "hello world",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("buffered", [True, False])
@pytest.mark.parametrize("body_format", ["json", "sse"])
async def test_raw_http_event_hooks_preserve_response_when_diagnostic_parsing_fails(
    tmp_path, buffered: bool, body_format: str
) -> None:
    import httpx

    digit_limit = sys.get_int_max_str_digits()
    if digit_limit == 0:
        pytest.skip("integer string conversion is unlimited")
    number = b"9" * (digit_limit + 1)
    payload = b'{"count": ' + number + b"}" if body_format == "json" else b"retry: " + number + b"\ndata: ready\n\n"

    class _FixtureStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield payload

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-raw")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        if buffered:
            return httpx.Response(200, content=payload)
        return httpx.Response(200, stream=_FixtureStream())

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        response = await client.get("https://example.test/stream")

    assert response.content == payload
    _, response_log = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert response_log["response"]["body"] == {
        "size_bytes": len(payload),
        "encoding": "utf-8",
        "parse_error": "ValueError",
    }


@pytest.mark.asyncio
async def test_raw_http_event_hooks_do_not_classify_plain_event_line_as_sse(tmp_path) -> None:
    import httpx

    payload = b"event: deprecated_api\n"
    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-raw")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, content=payload)

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        await client.get("https://example.test/error")

    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert records[1]["response"]["body"] == {
        "size_bytes": len(payload),
        "encoding": "utf-8",
        "text": payload.decode("utf-8"),
    }


@pytest.mark.asyncio
async def test_raw_http_event_hooks_expand_sse_json_data(tmp_path) -> None:
    import httpx

    class _SseStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'data: {"id":"chunk-1","choices":[{"delta":{"content":"Hi"}}]}\n\n'
            yield b"event: usage\n"
            yield b'data: {"total_tokens":12}\n\n'
            yield b"data: [DONE]\n\n"

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-raw")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=_SseStream())

    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client,
        client.stream("GET", "https://example.test/stream") as response,
    ):
        chunks = [chunk async for chunk in response.aiter_bytes()]

    assert chunks == [
        b'data: {"id":"chunk-1","choices":[{"delta":{"content":"Hi"}}]}\n\n',
        b"event: usage\n",
        b'data: {"total_tokens":12}\n\n',
        b"data: [DONE]\n\n",
    ]
    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert records[1]["response"]["body"] == {
        "size_bytes": sum(len(chunk) for chunk in chunks),
        "encoding": "utf-8",
        "sse": [
            {
                "data_json": {
                    "id": "chunk-1",
                    "choices": [{"delta": {"content": "Hi"}}],
                }
            },
            {"event": "usage", "data_json": {"total_tokens": 12}},
            {"data": "[DONE]"},
        ],
    }


@pytest.mark.asyncio
async def test_raw_http_event_hooks_redact_credentials_and_enforce_owner_only_permissions(tmp_path) -> None:
    import httpx

    log_dir = tmp_path / "private-session"
    log_path = log_dir / RAW_HTTP_LOG_FILE
    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-raw")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={
                "X-Request-Id": "resp-456",
                "Set-Cookie": "sid=resp-secret; HttpOnly",
                "Location": "https://example.test/cb?token=loc-secret&state=ok",
                "Content-Type": "application/json",
            },
            content=b'{"ok":true}',
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        await client.post(
            "https://example.test/v1/chat?api-version=2024-02-01&api_key=query-secret&%74oken=tok-secret",
            headers={
                "Authorization": "Bearer auth-secret",
                "X-Api-Key": "header-secret",
                "X-Api-Token": "token-hdr-secret",
                "Ocp-Apim-Subscription-Key": "apim-hdr-secret",
                "Cookie": "session=cookie-secret",
                "X-Custom-Header": "visible",
            },
            content=json.dumps(
                {
                    "prompt": "hello",
                    "mcp_servers": [
                        {
                            "type": "url",
                            "name": "srv",
                            "url": "https://mcp.example.test/sse?token=mcp-url-secret",
                            "authorization_token": "hosted-mcp-secret",
                            "headers": {
                                "Authorization": "ApiKey mcp-hdr-secret",
                                "Ocp-Apim-Subscription-Key": "mcp-apim-secret",
                                "X-Api-Key": ["sample-private-value"],
                                "X-Custom": "kept",
                            },
                        }
                    ],
                    "tools": [
                        {
                            "type": "mcp",
                            "server_label": "resp-srv",
                            "server_url": "https://mcp.example.test/resp?api_key=resp-url-secret",
                            "authorization": "resp-auth-secret",
                            "headers": {"Authorization": "Bearer resp-hdr-secret", "X-Custom": "ok"},
                        }
                    ],
                }
            ).encode("utf-8"),
        )
        await client.get("https://user:pw@example.test/v1/models")

    raw_text = log_path.read_text(encoding="utf-8")
    for secret in (
        "auth-secret",
        "header-secret",
        "token-hdr-secret",
        "apim-hdr-secret",
        "cookie-secret",
        "resp-secret",
        "loc-secret",
        "query-secret",
        "tok-secret",
        "mcp-url-secret",
        "hosted-mcp-secret",
        "mcp-hdr-secret",
        "mcp-apim-secret",
        "sample-private-value",
        "resp-url-secret",
        "resp-auth-secret",
        "resp-hdr-secret",
        "pw",
    ):
        assert secret not in raw_text

    records = [json.loads(line) for line in raw_text.splitlines()]
    request_headers = dict(records[0]["request"]["headers"])
    assert request_headers["authorization"] == f"Bearer {REDACTED}"
    assert request_headers["x-api-key"] == REDACTED
    assert request_headers["x-api-token"] == REDACTED
    assert request_headers["ocp-apim-subscription-key"] == REDACTED
    assert request_headers["cookie"] == REDACTED
    assert request_headers["x-custom-header"] == "visible"
    assert records[0]["request"]["url"] == (
        f"https://example.test/v1/chat?api-version=2024-02-01&api_key={REDACTED}&%74oken={REDACTED}"
    )
    assert records[0]["request"]["body"]["json"]["mcp_servers"] == [
        {
            "type": "url",
            "name": "srv",
            "url": f"https://mcp.example.test/sse?token={REDACTED}",
            "authorization_token": REDACTED,
            "headers": {
                "Authorization": f"ApiKey {REDACTED}",
                "Ocp-Apim-Subscription-Key": REDACTED,
                "X-Api-Key": REDACTED,
                "X-Custom": "kept",
            },
        }
    ]

    response_headers = dict(records[1]["response"]["headers"])
    assert response_headers["set-cookie"] == REDACTED
    assert response_headers["location"] == f"https://example.test/cb?token={REDACTED}&state=ok"
    assert response_headers["x-request-id"] == "resp-456"

    basic_headers = dict(records[2]["request"]["headers"])
    assert basic_headers["authorization"] == f"Basic {REDACTED}"
    assert records[2]["request"]["url"] == f"https://{REDACTED}@example.test/v1/models"

    if sys.platform != "win32":
        assert stat.S_IMODE(log_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(log_dir.stat().st_mode) == 0o700


@pytest.mark.asyncio
async def test_raw_http_event_hooks_tighten_legacy_log_in_place(tmp_path) -> None:
    import httpx

    from chrys.foundation.platform.files import (
        SecureFileError,
        atomic_write_owner_only_bytes,
        secure_open_owner_only_append,
    )

    log_path = tmp_path / RAW_HTTP_LOG_FILE
    legacy = b'{"event":"legacy"}\n'
    if sys.platform == "win32":
        # Elevated tokens can default to a group owner. Give this fixture a user
        # owner and then widen only its DACL to match an eligible legacy file.
        atomic_write_owner_only_bytes(log_path, legacy)
        await asyncio.to_thread(
            subprocess.run,
            ["icacls.exe", str(log_path), "/grant", "*S-1-1-0:R"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
            timeout=10,
            **windows_hidden_subprocess_kwargs(),
        )
        with pytest.raises(SecureFileError, match="DACL grants access to another Windows principal"):
            secure_open_owner_only_append(log_path, tighten_legacy_permissions=False)
    else:
        log_path.write_bytes(legacy)
        log_path.chmod(0o644)

    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-legacy")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"ok":true}')

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        response = await client.get("https://example.test/v1/ping")

    assert response.status_code == 200
    if sys.platform != "win32":
        assert stat.S_IMODE(log_path.stat().st_mode) == 0o600
    # The capture hook must have tightened the existing file before appending.
    handle = secure_open_owner_only_append(log_path, tighten_legacy_permissions=False)
    os.close(handle.fd)
    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert [record["event"] for record in records] == ["legacy", "request", "response"]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX parent symlink rejection check")
@pytest.mark.asyncio
async def test_raw_http_event_hooks_refuse_legacy_file_behind_symlink_parent_without_chmod(tmp_path) -> None:
    import httpx

    from tests.support.symlinks import symlink_or_skip

    real_dir = tmp_path / "real-dir"
    real_dir.mkdir()
    real_file = real_dir / RAW_HTTP_LOG_FILE
    real_file.write_text('{"event":"untouched"}\n', encoding="utf-8")
    real_file.chmod(0o644)

    linked_dir = tmp_path / "linked-dir"
    symlink_or_skip(linked_dir, real_dir, target_is_directory=True)
    log_path = linked_dir / RAW_HTTP_LOG_FILE

    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-link")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"ok":true}')

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        response = await client.get("https://example.test/v1/ping")

    assert response.status_code == 200
    assert stat.S_IMODE(real_file.stat().st_mode) == 0o644
    assert real_file.read_text(encoding="utf-8") == '{"event":"untouched"}\n'


@pytest.mark.asyncio
async def test_raw_http_event_hooks_refuse_symlink_log_target(tmp_path, caplog: pytest.LogCaptureFixture) -> None:
    import httpx

    from tests.support.symlinks import symlink_or_skip

    victim = tmp_path / "victim.txt"
    victim.write_text("original", encoding="utf-8")
    log_path = tmp_path / RAW_HTTP_LOG_FILE
    symlink_or_skip(log_path, victim)

    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-raw")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"ok":true}')

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        response = await client.post("https://example.test/v1/chat", content=b"{}")

    assert response.status_code == 200
    assert victim.read_text(encoding="utf-8") == "original"
    assert "Failed to write raw LLM HTTP log" in caplog.text


@pytest.mark.asyncio
async def test_raw_http_event_hooks_do_not_create_missing_dir_under_symlink_ancestor(tmp_path) -> None:
    import httpx

    from tests.support.symlinks import symlink_or_skip

    real_root = tmp_path / "real-root"
    real_root.mkdir()
    linked_root = tmp_path / "linked-root"
    symlink_or_skip(linked_root, real_root, target_is_directory=True)
    log_path = linked_root / "missing-session" / RAW_HTTP_LOG_FILE

    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-missing")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"ok":true}')

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        response = await client.get("https://example.test/v1/ping")

    assert response.status_code == 200
    assert not (real_root / "missing-session").exists()


@pytest.mark.parametrize("initial_mode", [0o600] if sys.platform == "win32" else [0o644, 0o600])
@pytest.mark.asyncio
async def test_raw_http_event_hooks_refuse_hard_linked_legacy_log_without_chmod(
    tmp_path,
    initial_mode: int,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import os

    import httpx

    shared = tmp_path / "shared.jsonl"
    shared.write_text('{"event":"shared"}\n', encoding="utf-8")
    shared.chmod(initial_mode)
    log_path = tmp_path / RAW_HTTP_LOG_FILE
    os.link(shared, log_path)

    hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-hardlink")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"ok":true}')

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        response = await client.get("https://example.test/v1/ping")

    assert response.status_code == 200
    if sys.platform != "win32":
        assert stat.S_IMODE(shared.stat().st_mode) == initial_mode
    assert "SecureFileError" in caplog.text
    assert shared.read_text(encoding="utf-8") == '{"event":"shared"}\n'


@pytest.mark.asyncio
@pytest.mark.parametrize("ancestor_alias", [False, True])
async def test_raw_http_log_path_supports_existing_linked_session_archive(
    tmp_path, monkeypatch: pytest.MonkeyPatch, ancestor_alias: bool
) -> None:
    import httpx

    from tests.support.symlinks import symlink_or_skip

    physical_archive = tmp_path / "physical-archive"
    physical_archive.mkdir()
    alias = tmp_path / "linked-session"
    symlink_or_skip(alias, physical_archive.parent if ancestor_alias else physical_archive, target_is_directory=True)
    linked_session = alias / physical_archive.name if ancestor_alias else alias
    monkeypatch.setenv(RAW_HTTP_LOG_ENV, "1")

    missing = alias / "not-created"
    assert raw_http_log_path("sess-linked", missing) == missing / RAW_HTTP_LOG_FILE
    resolved = raw_http_log_path("sess-linked", linked_session)
    assert resolved == physical_archive.resolve() / RAW_HTTP_LOG_FILE
    assert resolved is not None

    hooks = build_raw_http_event_hooks(log_path=resolved, profile=_profile(), session_id="sess-linked")

    async def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"ok":true}')

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
        response = await client.get("https://example.test/v1/ping")

    assert response.status_code == 200
    assert resolved.exists()
    assert '"event":"request"' in resolved.read_text(encoding="utf-8")


def test_capture_redacts_named_header_rows_in_a_hosted_mcp_request() -> None:
    from chrys.service.llm.raw_http_log import _redact_request_body_record

    rows = [
        {"name": "Authorization", "value": "Basic sample-credential"},
        {"name": "X-Api-Key", "value": "sample-api-key"},
        {"name": "Content-Type", "value": "application/json"},
    ]
    capture = {"json": {"mcp_servers": [{"headers": rows}]}}
    assert _redact_request_body_record(capture)["json"]["mcp_servers"][0]["headers"] == [
        {"name": "Authorization", "value": f"Basic {REDACTED}"},
        {"name": "X-Api-Key", "value": REDACTED},
        {"name": "Content-Type", "value": "application/json"},
    ]


def test_raw_http_log_redacts_real_anthropic_mcp_server_encoder_output() -> None:
    from chrys.service.llm.anthropic_messages.request import encode_tools
    from chrys.service.llm.raw_http_log import _redact_request_body_record

    encoded = encode_tools(
        {
            "tools": [
                {
                    "type": "mcp",
                    "server_label": "docs",
                    "server_url": "https://mcp.example.test/sse?gatewayToken=REAL_ENCODER_QUERY_SECRET&api-version=1",
                    "headers": {"authorization": "Bearer REAL_ENCODER_AUTH_SECRET"},
                }
            ]
        }
    )
    assert encoded is not None
    redacted = _redact_request_body_record({"json": encoded})
    assert isinstance(redacted, dict)
    server = redacted["json"]["mcp_servers"][0]
    assert "REAL_ENCODER_QUERY_SECRET" not in str(server)
    assert "REAL_ENCODER_AUTH_SECRET" not in str(server)
    assert "api-version=1" in server["url"]
    assert server["authorization_token"] == "<redacted>"


@pytest.mark.asyncio
async def test_raw_http_log_tightens_owner_write_only_legacy_0244_file(tmp_path) -> None:
    import os
    import stat
    import sys

    import httpx

    if sys.platform == "win32" or os.geteuid() == 0:
        pytest.skip("POSIX owner-write-only mode bits, not as root")

    log_path = tmp_path / "sess-0244" / RAW_HTTP_LOG_FILE
    log_path.parent.mkdir(parents=True)
    log_path.write_text('{"event":"legacy"}\n', encoding="utf-8")
    log_path.chmod(0o244)
    try:
        hooks = build_raw_http_event_hooks(log_path=log_path, profile=_profile(), session_id="sess-0244")

        async def _handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, content=b'{"ok":true}')

        async with httpx.AsyncClient(transport=httpx.MockTransport(_handler), event_hooks=hooks) as client:
            response = await client.get("https://example.test/v1/ping")

        assert response.status_code == 200
        assert stat.S_IMODE(log_path.stat().st_mode) == 0o600
        text = log_path.read_text(encoding="utf-8")
        assert '{"event":"legacy"}' in text
        assert '"event":"request"' in text
    finally:
        if log_path.exists():
            log_path.chmod(0o600)
