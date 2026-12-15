# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Workspace management reaches its real dispatcher without activating a guard."""

from __future__ import annotations

import json
import sys

import pytest

from chrys.app.cli import app
from chrys.foundation import guard
from chrys.foundation.platform import get_platform
from chrys.service.workspaces.registry import WorkspaceRegistry
from tests.support.secure_files import plant_owner_only_bytes


@pytest.fixture(autouse=True)
def _owned_stdio_environment(monkeypatch):
    # Real bootstrap configures these for children; keep those writes test-owned.
    monkeypatch.setenv("PYTHONUTF8", "1")
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")


def _requested_unavailable(monkeypatch):
    path = get_platform().config_dir / "settings.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, b"sandbox.files.enabled: true\n")

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_process_guard", missing)


@pytest.mark.parametrize("command", ["workspace", "workspaces"])
@pytest.mark.parametrize("args", [[], ["list"], ["--json"], ["list", "--json"]])
@pytest.mark.parametrize("flags", [[], ["--sandbox", "--sandbox-on-unavailable=refuse"]])
def test_workspace_listing_reaches_real_runtime(monkeypatch, capsys, command, args, flags):
    _requested_unavailable(monkeypatch)
    monkeypatch.setattr(sys, "argv", ["icode", *flags, command, *args])
    assert app.main() == 0
    output = capsys.readouterr()
    if "--json" in args:
        assert json.loads(output.out) == {"workspaces": []}
    else:
        assert "No workspaces." in output.out
    assert "sandbox requested but NOT active" not in output.err
    assert guard.status().requested is False


@pytest.mark.parametrize("command", ["workspace", "workspaces"])
def test_workspace_edits_still_work_without_guard(monkeypatch, tmp_path, command):
    _requested_unavailable(monkeypatch)
    monkeypatch.chdir(tmp_path)
    registry = WorkspaceRegistry()
    for args in (["new", "Team"], ["rename", "Team", "Renamed"], ["delete", "Renamed"]):
        monkeypatch.setattr(sys, "argv", ["icode", command, *args])
        assert app.main() == 0
        entries = registry.snapshot().workspaces
        if args[0] == "delete":
            assert entries == ()
        else:
            assert len(entries) == 1 and entries[0].name == args[-1]
            assert entries[0].primary_cwd == str(tmp_path)
    assert guard.status().requested is False


@pytest.mark.parametrize("command", [["run"], ["acp"], ["workflow", "run"], ["workflow", "validate"], []])
def test_management_exemption_does_not_disable_runtime_guard(monkeypatch, command):
    _requested_unavailable(monkeypatch)
    with pytest.raises(SystemExit) as stopped:
        app._enable_sandbox(command)
    assert stopped.value.code == guard.EXIT_UNAVAILABLE
