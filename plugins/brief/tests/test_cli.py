# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The evaluation launcher's configuration directory option."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest
from plugins.brief.scripts.brief.implementation import cli

import chrys.foundation.platform as platform_module


@pytest.fixture
def run_arguments(tmp_path, monkeypatch):
    """Arguments of a valid run, with iCode's configuration directory at ``tmp_path / "native"``."""
    native = tmp_path / "native"
    native.mkdir()
    monkeypatch.setattr(platform_module, "get_platform", lambda: SimpleNamespace(config_dir=native))
    task = tmp_path / "task.md"
    task.write_text("Fix it", encoding="utf-8")
    return ["--task", str(task), "--cwd", str(tmp_path), "--model", "m1", "--icode", "icode"]


@pytest.fixture
def launched(monkeypatch):
    """The launches the run would make, in place of starting iCode."""
    launches = []

    def run(command, *, env, check):
        launches.append((command, env))
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(subprocess, "run", run)
    return launches


def test_run_refuses_a_directory_icode_does_not_read(tmp_path, run_arguments, launched, capsys):
    other = tmp_path / "other"

    with pytest.raises(SystemExit) as stopped:
        cli.main([*run_arguments, "--config-dir", str(other)])

    assert stopped.value.code == 2
    message = capsys.readouterr().err
    assert str(other) in message
    assert str(tmp_path / "native") in message
    assert launched == []


def test_run_accepts_the_directory_icode_reads(tmp_path, run_arguments, launched):
    assert cli.main([*run_arguments, "--config-dir", str(tmp_path / "native")]) == 0

    ((command, env),) = launched
    assert command[:2] == ["icode", "run"]
    # Nothing pretends to move the directory: the host reads no such variable.
    assert "CHRYS_CONFIG_DIR" not in env


def test_run_without_the_option_launches(run_arguments, launched):
    assert cli.main(run_arguments) == 0
    assert len(launched) == 1
