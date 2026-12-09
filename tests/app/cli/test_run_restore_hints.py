# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for configuration hint preservation in headless ``icode run`` failures."""

from __future__ import annotations

import json

import pytest

from chrys.app.cli import run as run_cli
from chrys.foundation.events.types import Error, Warning
from chrys.foundation.i18n.formatting import format_message
from chrys.orchestration.session_host import HeadlessRunError
from tests.app.cli.test_run import FakeHost, _fake_bootstrap, _patch_failure_host, _patch_host, _patch_runtime, headless


@pytest.mark.parametrize("as_json", [False, True])
@pytest.mark.parametrize("message_has_hint", [False, True])
def test_headless_error_without_display_preserves_configuration_hint(monkeypatch, capsys, as_json, message_has_hint):
    from chrys.foundation.config import yaml_store

    hint = yaml_store._UNREADABLE.bind(path="settings.yaml", detail="sharing violation")
    expected = f"Could not rebuild session. {format_message(hint)}"

    def failure() -> HeadlessRunError:
        return HeadlessRunError(
            Error(
                code="session_restore_failed",
                message=expected if message_has_hint else "Could not rebuild session.",
                display_hint=hint,
                session_id="canonical-session-id",
            )
        )

    _patch_runtime(monkeypatch)
    _patch_failure_host(monkeypatch, failure)
    monkeypatch.setenv("CHRYS_LOCALE", "zh-Hans")
    args = ["must not submit", "--agent", "Headless"]
    if as_json:
        args.append("--json")
    assert run_cli.main(args) == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    if as_json:
        assert json.loads(captured.err) == {
            "error": expected,
            "code": "session_restore_failed",
            "session_id": "canonical-session-id",
        }
    else:
        assert captured.err == f"Error: {expected}\n"


@pytest.mark.parametrize(
    ("mode", "message_has_hint"),
    [
        pytest.param("text", False, id="text"),
        pytest.param("progress", False, id="progress"),
        pytest.param("json", False, id="json"),
        pytest.param("json", True, id="json-hint-already-in-message"),
    ],
)
def test_run_warning_displays_its_reason(monkeypatch, capsys, mode, message_has_hint):
    from chrys.foundation.config import yaml_store

    _patch_host(monkeypatch)
    hint = yaml_store._UNREADABLE.bind(path="settings.yaml", detail="sharing violation")
    message = "Could not read previous settings."
    with_hint = f"{message} {format_message(hint)}"
    warning = Warning(
        code="settings_read_failed",
        message=with_hint if message_has_hint else message,
        display_hint=hint,
    )
    args = ["hello", "--agent", "Headless"]
    if mode == "progress":
        monkeypatch.setattr(headless, "bootstrap_runtime", _fake_bootstrap())
        FakeHost.run_events = [warning]
    else:
        if mode == "json":
            monkeypatch.setenv("CHRYS_LOCALE", "zh-Hans")
        monkeypatch.setattr(headless, "bootstrap_runtime", _fake_bootstrap(warnings=[warning]))
        args.append("--json" if mode == "json" else "--quiet")

    assert run_cli.main(args) == 0

    stderr = capsys.readouterr().err
    rendered = json.loads(stderr)["warning"] if mode == "json" else stderr
    assert "Could not read previous settings." in rendered
    assert "sharing violation" in rendered
    if mode == "json":
        assert rendered == with_hint
