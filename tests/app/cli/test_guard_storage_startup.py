# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Guard admission and runtime restoration agree on user-configured storage."""

from __future__ import annotations

import json
import sys
from functools import partial

import pytest

from chrys.app.cli import app, run
from chrys.foundation import guard
from chrys.foundation.config.process_env import process_env_snapshot
from chrys.foundation.config.settings import SESSION_ROOT_DIR_ENV_VAR, resolve_sessions_dir
from chrys.foundation.platform import get_platform
from chrys.foundation.util.session_ids import session_short_id
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.state.store import JsonFileStateStore
from tests.orchestration import _session_host_helpers as host_helpers
from tests.service.state._store_helpers import legacy_envelope
from tests.support.secure_files import plant_owner_only_bytes

_SESSION = "12345678-1234-4234-8234-123456789abc"


@pytest.fixture(autouse=True)
def _owned_stdio_environment(monkeypatch):
    # Real bootstrap configures these for children; keep those writes test-owned.
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")


def _configured_session(monkeypatch, tmp_path, source):
    # The common fixture exports this variable; retaining it hides the user-file bug.
    monkeypatch.delenv(SESSION_ROOT_DIR_ENV_VAR)
    config = get_platform().config_dir
    user_root, env_root = tmp_path / "user storage", tmp_path / "environment storage"
    roots = {"default": config, "user": user_root, "nested": user_root, "env": env_root, "both": env_root}
    root = roots[source]
    doc = {"workdir.config_enabled": True, "llm.model_profile": "mock-profile"}
    if source in {"user", "both"}:
        doc["storage.session_root_dir"] = str(user_root)
    elif source == "nested":
        doc["storage"] = {"session_root_dir": str(user_root)}
    if source in {"env", "both"}:
        monkeypatch.setenv(SESSION_ROOT_DIR_ENV_VAR, str(env_root))
    config.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(config / "settings.yaml", json.dumps(doc).encode())
    saved = tmp_path / "saved workdir"
    (saved / ".chrys").mkdir(parents=True)
    plant_owner_only_bytes(saved / ".chrys/settings.yaml", b"sandbox.files.enabled: true\n")
    sessions = root / "sessions"
    sessions.mkdir(parents=True, exist_ok=True)
    envelope = legacy_envelope(_SESSION, primary_cwd=str(saved), working_dirs=[str(saved)], agent_profile="Headless")
    plant_owner_only_bytes(sessions / f"{session_short_id(_SESSION)}.json", json.dumps(envelope).encode())
    return saved, sessions


def _unavailable():
    raise LookupError("test guard unavailable")


@pytest.mark.parametrize("source", ["default", "user", "nested", "env", "both"])
@pytest.mark.parametrize("command", [["run"], [], [app._TUI_SUBPROCESS_COMMAND]])
@pytest.mark.parametrize("selector", [_SESSION, session_short_id(_SESSION)])
def test_guard_lookup_uses_runtime_storage_sources(monkeypatch, tmp_path, capsys, source, command, selector):
    saved, sessions = _configured_session(monkeypatch, tmp_path, source)
    assert process_env_snapshot() is None
    monkeypatch.setattr(guard, "_load_process_guard", _unavailable)
    app._enable_sandbox([*command, "-s", selector])
    assert guard.status().requested is True
    assert "sandbox requested but NOT active" in capsys.readouterr().err
    assert app._sandbox_launch_roots([*command, "-s", selector]) == [str(saved)]
    assert resolve_sessions_dir(create=False) == sessions


@pytest.mark.parametrize("source", ["default", "user", "nested", "env", "both"])
def test_real_bootstrap_and_engine_restore_custom_storage(monkeypatch, tmp_path, capsys, source):
    saved, sessions = _configured_session(monkeypatch, tmp_path, source)
    _, models = host_helpers._make_settings_and_models()
    profiles = host_helpers._make_agent_registry(host_helpers._make_profile())
    client = MockChatClient(responses=[MockResponse(text="done")])
    host_helpers._patch_runtime(monkeypatch, [client], [])
    # Keep actual bootstrap, settings loading and default store construction.
    monkeypatch.setattr(
        run, "ChrysSessionHost", partial(ChrysSessionHost, agent_registry=profiles, model_registry=models)
    )
    monkeypatch.setattr(guard, "_load_process_guard", _unavailable)
    monkeypatch.setattr(sys, "argv", ["icode", "run", "-s", _SESSION, "-a", "Headless", "hello", "--json"])
    assert process_env_snapshot() is None
    assert app.main() == 0
    output = capsys.readouterr()
    assert json.loads(output.out)["result"] == "done"
    assert "sandbox requested but NOT active" in output.err
    assert guard.status().requested is True
    assert len(client.call_history) == 1
    assert resolve_sessions_dir(create=False) == sessions
    restored = JsonFileStateStore().resolve_startup_session_sync(_SESSION)
    assert restored is not None and restored.primary_cwd == str(saved)


def test_custom_storage_lookup_starts_no_threads(monkeypatch, tmp_path):
    import threading

    saved, _ = _configured_session(monkeypatch, tmp_path, "user")

    def unexpected_thread(self):
        raise AssertionError("pre-guard session lookup must not start threads")

    monkeypatch.setattr(threading.Thread, "start", unexpected_thread)
    assert app._sandbox_launch_roots(["run", "-s", _SESSION]) == [str(saved)]
