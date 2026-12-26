# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Settings panel layout for the user-level Auto Memory options."""

from __future__ import annotations

from chrys.app.tui.screens.settings.layout import HintArgs, tab_by_id
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.spec import Kind, WorkdirMerge, specs_by_key


def test_models_tab_places_memory_section_after_agent() -> None:
    models = tab_by_id("models")
    assert models is not None
    sections = [(section.title.fallback, [row.key for row in section.rows]) for section in models.sections]
    assert sections[:2] == [
        ("Agent", ["agent.default_profile"]),
        ("Memory", ["memory.enabled"]),
    ]


def test_memory_rows_show_final_labels_hints_and_default_arguments() -> None:
    models = tab_by_id("models")
    assert models is not None
    memory = next(section for section in models.sections if section.title.fallback == "Memory")
    (enabled,) = memory.rows
    assert enabled.hint is not None
    assert enabled.hint.fallback == (
        "Off by default. Lets the agent remember your preferences and project notes across sessions."
    )
    assert enabled.hint_args is HintArgs.NONE


def test_memory_settings_are_user_level_only() -> None:
    specs = specs_by_key(Settings)
    enabled = specs["memory.enabled"]
    assert enabled.kind is Kind.BOOL
    assert enabled.workdir_merge is WorkdirMerge.DENY
    assert Settings().memory_enabled is False
