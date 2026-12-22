# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Headless runs keep hidden skills out of model catalogs while slash and prose calls still load them."""

from __future__ import annotations

import json
from unittest.mock import create_autospec

import pytest

from chrys.app.cli import headless
from chrys.app.cli import run as run_cli
from chrys.foundation.i18n import Localizer
from tests.app import _hidden_skill_support as hidden
from tests.support.workspace_engine import patch_headless_host


@pytest.mark.parametrize(("prompt", "slash"), hidden.CASES)
def test_run_can_explicitly_invoke_a_hidden_skill(tmp_path, monkeypatch, capsys, prompt, slash) -> None:
    profile_name, loaded, profiles, models, client, store = hidden.hidden_skill_runtime(
        tmp_path, monkeypatch, hidden.write_hidden_skill(tmp_path / "skills")
    )
    prepared = headless.PreparedRuntime(loaded, Localizer("en"), [])
    monkeypatch.setattr(headless, "prepare_runtime", create_autospec(headless.prepare_runtime, return_value=prepared))
    patch_headless_host(monkeypatch, profiles, models, store)
    argv = [prompt, "-a", profile_name, "--workdir", str(tmp_path), "--json"]
    assert run_cli.main(argv) == 0
    assert json.loads(capsys.readouterr().out)["result"] == hidden.FINAL
    hidden.assert_hidden_skill_requests(client, prompt=prompt, slash=slash)
