# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Guard roots match actual headless restoration, including empty directory arguments."""

import sys
from functools import partial

import pytest


@pytest.mark.parametrize("short", [False, True])
def test_empty_workdir_matches_actual_cli_restore(monkeypatch, tmp_path, capsys, short):
    from chrys.app.cli import app, run
    from chrys.foundation import guard
    from chrys.foundation.util.session_ids import session_short_id
    from chrys.orchestration.session_host import ChrysSessionHost
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.state.store import JsonFileStateStore
    from tests.app.cli.test_guard_storage_startup import _SESSION, _configured_session, _unavailable
    from tests.orchestration import _session_host_helpers as host_helpers

    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    saved, sessions = _configured_session(monkeypatch, tmp_path, "user")
    _, models = host_helpers._make_settings_and_models()
    profiles = host_helpers._make_agent_registry(host_helpers._make_profile())
    client = MockChatClient(responses=[MockResponse(text="done")])
    host_helpers._patch_runtime(monkeypatch, [client], [])
    monkeypatch.setattr(
        run, "ChrysSessionHost", partial(ChrysSessionHost, agent_registry=profiles, model_registry=models)
    )
    selector = session_short_id(_SESSION) if short else _SESSION
    argv = ["run", "-s", selector, "--workdir", "", "-a", "Headless", "hello", "--json"]
    roots = app._sandbox_launch_roots(argv)
    assert app._sandbox_launch_roots(["run", "-s", selector]) == [str(saved)]
    # Kernel confinement belongs in isolated child-process tests, never this pytest worker.
    monkeypatch.setattr(guard, "_load_process_guard", _unavailable)
    monkeypatch.setattr(sys, "argv", ["icode", *argv])
    assert app.main() == 0, capsys.readouterr()
    restored = JsonFileStateStore(sessions).resolve_startup_session_sync(_SESSION)
    assert restored is not None and restored.primary_cwd == str(saved)
    assert roots == [restored.primary_cwd], {"guard_roots": roots, "actual_restored_cwd": restored.primary_cwd}
