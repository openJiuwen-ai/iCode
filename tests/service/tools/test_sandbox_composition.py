# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unsupported sandbox composition refuses before starting a server or sending a request."""

from __future__ import annotations

import sys
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from chrys.foundation import guard
from chrys.foundation.config.settings import Settings
from chrys.service.sandbox import backend, client, supervisor


class _ActiveGuard(guard._NoGuard):
    @property
    def active(self) -> bool:
        return True


@pytest.mark.parametrize("state", ["active", "retained", "inherited"])
@pytest.mark.parametrize("url", ["", "http://sandbox.invalid"])
async def test_jiuwenbox_refuses_a_confined_process_before_io(
    monkeypatch: pytest.MonkeyPatch, state: str, url: str
) -> None:
    monkeypatch.setattr(guard, "_current", _ActiveGuard() if state == "active" else guard._NoGuard())
    monkeypatch.setattr(guard, "_process_confined", state == "retained")
    monkeypatch.setenv(guard.ENV_INHERITED, "1" if state == "inherited" else "0")
    calls: list[str] = []

    @asynccontextmanager
    async def no_server(network_mode: str = "guarded"):
        calls.append("server")
        raise AssertionError("an unsupported combination started jiuwenbox")
        yield  # pragma: no cover

    def no_client(base_url: str, token: str, timeout: float, *, trust_env: bool):
        calls.append("client")
        raise AssertionError("an unsupported combination contacted jiuwenbox")

    monkeypatch.setattr(supervisor, "leased_server", no_server)
    monkeypatch.setattr(client, "connect", no_client)
    settings = Settings(sandbox_enabled=True, sandbox_url=url, sandbox_token="do-not-echo")
    with pytest.raises(backend.SandboxError, match="cannot be combined") as caught:
        await backend.run_shell(settings, argv=["echo", "sentinel"], cwd="/work", timeout_seconds=5, linux=True)
    assert calls == []
    assert "--no-sandbox" in str(caught.value)
    assert "sandbox.enabled" in str(caught.value)
    assert "do-not-echo" not in str(caught.value)
    assert not url or url not in str(caught.value)


@pytest.mark.skipif(sys.platform != "linux", reason="the Shell sandbox backend requires Linux")
@pytest.mark.parametrize("url", ["", "http://sandbox.invalid"])
async def test_shell_reports_the_combination_without_host_fallback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, url: str
) -> None:
    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.foundation.tool_result_metadata import TOOL_ERROR_KIND_METADATA_KEY, TOOL_ERRORED_METADATA_KEY
    from chrys.service.tools.builtins.shell import ShellTools
    from tests.service.tools.test_shell_sandbox import _forbid_host, _metadata

    monkeypatch.setattr(guard, "_process_confined", True)
    _forbid_host(monkeypatch)
    shell = ShellTools(SessionEnvironment.capture(), settings=Settings(sandbox_enabled=True, sandbox_url=url))
    marker = tmp_path / "must-not-run"
    with _metadata() as metadata:
        result = await shell.execute(f"touch {marker}", reason="composition boundary")
    assert result.startswith("Error:")
    assert "cannot be combined" in result
    assert metadata[TOOL_ERROR_KIND_METADATA_KEY] == "sandbox_unavailable"
    assert metadata[TOOL_ERRORED_METADATA_KEY] is True
    assert not marker.exists()
