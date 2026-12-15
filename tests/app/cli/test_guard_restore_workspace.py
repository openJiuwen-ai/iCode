# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Runtime boundary regressions from the sandbox review."""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from chrys.app.cli import app
from chrys.foundation import guard
from chrys.foundation.util.session_ids import session_short_id
from chrys.service.state.store import JsonFileStateStore
from chrys.service.workspaces.registry import WorkspaceRegistry
from tests.app.cli.test_guard_review import _SESSION, _saved_session, _user_settings
from tests.support.workspace_engine import mock_headless_workspace_restore


@pytest.mark.parametrize("short_selector", [False, True], ids=["full-id", "short-id"])
@pytest.mark.parametrize(
    "selection", ["omitted", "same", "relative", "dot", "different", "workspace", "symlink", "missing-reference"]
)
def test_restored_workspace_roots_agree(monkeypatch, tmp_path, short_selector, selection):
    saved = _saved_session(tmp_path)
    references = [tmp_path / "reference-a", tmp_path / "reference-b"]
    for reference in references:
        reference.mkdir()
    alias = tmp_path / "alias"
    if selection == "symlink":
        from tests.support.symlinks import symlink_or_skip

        symlink_or_skip(alias, saved, target_is_directory=True)
    different = tmp_path / "different"
    different.mkdir()
    registry = WorkspaceRegistry()
    workspace = registry.create("Acceptance", str(saved), [str(p) for p in references])
    registry.set_session_workspace(_SESSION, workspace.id)
    if selection == "missing-reference":
        references[-1].rmdir()
        references.pop()
    _user_settings("workdir.config_enabled: true\n")
    mock_headless_workspace_restore(monkeypatch, JsonFileStateStore())
    launch, runtime = [], []

    from chrys.service.sandbox import tool_calls

    def record(host):
        runtime.append(list(host.workspace_roots))
        return tool_calls._NoToolCalls()

    monkeypatch.setattr(tool_calls, "attach", record)

    def install(argv, decision, config_dir):
        launch.extend(decision.launch_roots)
        return guard._NoGuard(guard.GuardStatus(state="active", requested=True))

    monkeypatch.setattr(guard, "_current", guard._NoGuard())
    monkeypatch.setattr(guard, "_launch_decision", None)
    monkeypatch.setattr(guard, "_load_process_guard", lambda: SimpleNamespace(install=install))
    monkeypatch.chdir(tmp_path)
    extra = {
        "omitted": [],
        "same": ["-C", str(saved)],
        "relative": ["-C", "saved"],
        "dot": ["-C", str(saved) + "/."],
        "different": ["-C", str(different)],
        "workspace": ["--workspace", workspace.id],
        "symlink": ["-C", str(alias)],
        "missing-reference": ["-C", str(saved)],
    }[selection]
    selector = session_short_id(_SESSION) if short_selector else _SESSION
    monkeypatch.setattr(
        sys, "argv", ["icode", "run", "--sandbox", "-s", selector, *extra, "-a", "Headless", "hello", "--json"]
    )
    assert app.main() == 0
    expected = [str(different)] if selection == "different" else [str(saved), *(str(p) for p in references)]

    def normalize(roots):
        return list(dict.fromkeys(str(Path(p).resolve()) for p in roots))

    assert runtime and normalize(runtime[-1]) == expected
    assert normalize(launch) == expected, "sandbox startup and restored runtime must use the same workspace"
