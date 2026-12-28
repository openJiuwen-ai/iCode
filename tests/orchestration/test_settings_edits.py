# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Local SDK projections for committed and effective interactive settings."""

from __future__ import annotations

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings, PersistResult, SettingsHandle
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.sdk import SettingsEdits


@pytest.mark.parametrize("from_env", [False, True])
def test_approval_receipt_before_first_edit_respects_environment(from_env: bool) -> None:
    key = "approval.default_mode"
    handle = SettingsHandle(
        LoadedSettings(
            settings=Settings(default_approval_mode="manual"),
            provenance={key: SettingOrigin(layer=Source.ENV)} if from_env else {},
        )
    )
    receipt = PersistResult(written={key: "auto"}, rejected={})
    receipt.confirm(handle)
    edits = SettingsEdits(handle)
    assert handle.loaded.value_for(key) == ("manual" if from_env else "auto")
    assert edits.projected_value(key, {key: "bypass"}) == ("manual" if from_env else "bypass")
    assert not edits.reload_dirty()


def test_deferred_sandbox_value_only_appears_in_the_editor() -> None:
    handle = SettingsHandle(
        LoadedSettings(
            settings=Settings(sandbox_backend="jiuwenbox"),
            provenance={},
            sandbox_next_start={"sandbox.backend": ("process", SettingOrigin(layer=Source.DEFAULT))},
        )
    )
    edits = SettingsEdits(handle)
    assert handle.loaded.value_for("sandbox.backend") == "jiuwenbox"
    assert edits.projected_value("sandbox.backend") == "process"
    assert edits.restart_pending_keys() == {"sandbox.backend"}
    assert not edits.reload_dirty()
