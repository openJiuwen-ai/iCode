# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Skill-switch warnings reach TUI notifications in English and Chinese."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from chrys.app.tui.i18n import LocaleController
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import Warning
from chrys.orchestration.skill_warnings import publish_skill_warnings
from chrys.service.approval.policy import ApprovalMode
from chrys.service.skills.adapter import _FileSkillLoadTracker, managed_skill_warnings
from chrys.service.skills.loader import SKILL_FILE_NAME, load_file_skill
from chrys.service.skills.model import Skill, SkillLoadFailure, SkillProviderWarning
from chrys.service.skills.provider import StagedSkillRefresh
from tests.support.tui_helpers import make_backend_handler


def _write_skill(root: Path, name: str, text: str) -> None:
    folder = root / name
    folder.mkdir()
    (folder / SKILL_FILE_NAME).write_text(text, encoding="utf-8")


def _local_warnings(tmp_path: Path) -> list[SkillProviderWarning]:
    root = tmp_path / "skills"
    root.mkdir()
    _write_skill(
        root,
        "normal",
        "---\nname: normal\ndescription: Normal\nlicense:\nDisable-Model-Invocation: true\n---\nBody.",
    )
    _write_skill(
        root,
        "degrade",
        "---\nname: degrade\ndescription: Degrade\ndisable-model-invocation: typo\n---\nBody.",
    )
    _write_skill(
        root,
        "conflict",
        "---\nname: conflict\ndescription: Check code: find issues\n"
        "disable-model-invocation: true\nDisable-Model-Invocation: false\n---\nBody.",
    )
    _write_skill(
        root,
        "malformed",
        "---\nname: malformed\ndescription: Malformed\ndisable-model-invocation: [broken\n---\nBody.",
    )
    _write_skill(root, "old-error", "---\nname: old-error\n---\nBody.")

    tracker = _FileSkillLoadTracker()
    loaded: list[Skill] = []
    failures: list[SkillLoadFailure] = []
    for folder in sorted(root.iterdir()):
        result = load_file_skill(str(folder), script_extensions=())
        if isinstance(result, Skill):
            loaded.append(result)
        else:
            failures.append(result)
    assert sorted(skill.name for skill in loaded) == ["degrade", "normal"]
    committed = tracker.record_committed(StagedSkillRefresh(skills=loaded, failures=failures))
    return sorted(committed, key=lambda warning: warning.message)


def _skill_warnings(tmp_path: Path) -> list[SkillProviderWarning]:
    local = _local_warnings(tmp_path)
    managed = managed_skill_warnings(
        cast(
            Any,
            (
                SimpleNamespace(
                    pin=SimpleNamespace(component_ref=SimpleNamespace(qualified_route="acme/flow:skill/invalid")),
                    disable_model_invocation="invalid",
                ),
                SimpleNamespace(
                    pin=SimpleNamespace(component_ref=SimpleNamespace(qualified_route="acme/flow:skill/conflict")),
                    disable_model_invocation=None,
                ),
            ),
        )
    )
    return [*local, *managed]


def _screen(notifications: list[tuple[str, str]]) -> SimpleNamespace:
    return SimpleNamespace(
        _debug=lambda *_args: None,
        header_approval_mode=ApprovalMode.MANUAL,
        notify=lambda message, *, title, severity="information", timeout=3, markup=False: notifications.append(
            (message, title)
        ),
    )


def _expected_messages(tmp_path: Path) -> dict[str, list[str]]:
    root = tmp_path / "skills"
    conflict = root / "conflict" / SKILL_FILE_NAME
    degrade = root / "degrade" / SKILL_FILE_NAME
    malformed = root / "malformed" / SKILL_FILE_NAME
    old_error = root / "old-error" / SKILL_FILE_NAME
    managed_en = [
        (
            "Skill 'acme/flow:skill/invalid' has an invalid disable-model-invocation value; "
            "treating as true (hidden from automatic matching, still invocable by name)."
        ),
        "Skill 'acme/flow:skill/conflict' has conflicting disable-model-invocation keys; skipping skill.",
    ]
    managed_zh = [
        (
            "Skill 'acme/flow:skill/invalid' 的 disable-model-invocation 值无效，"  # noqa: RUF001
            "已按 true 处理（从自动匹配目录隐藏，仍可点名调用）。"  # noqa: RUF001
        ),
        "Skill 'acme/flow:skill/conflict' 存在冲突的 disable-model-invocation 字段，已跳过该 Skill。",  # noqa: RUF001
    ]
    return {
        "en": [
            f"Skill 'conflict' failed to load — conflicting disable-model-invocation keys ({conflict}).",
            (
                f"Skill 'degrade' ({degrade}) has an invalid disable-model-invocation value; "
                "treating as true (hidden from automatic matching, still invocable by name)."
            ),
            f"Skill 'malformed' failed to load — malformed disable-model-invocation value ({malformed}).",
            f"Skill 'old-error' failed to load — skill 'old-error' is missing a `description` ({old_error}).",
            *managed_en,
        ],
        "zh-Hans": [
            f"Skill 'conflict'（{conflict}）加载失败：存在冲突的 disable-model-invocation 字段。",  # noqa: RUF001
            (
                f"Skill 'degrade'（{degrade}）的 disable-model-invocation 值无效，"  # noqa: RUF001
                "已按 true 处理（从自动匹配目录隐藏，仍可点名调用）。"  # noqa: RUF001
            ),
            f"Skill 'malformed'（{malformed}）加载失败：disable-model-invocation 值格式错误，无法解析。",  # noqa: RUF001
            f"Skill 'old-error' failed to load — skill 'old-error' is missing a `description` ({old_error}).",
            *managed_zh,
        ],
    }


@pytest.mark.asyncio
async def test_invalid_skill_switch_warnings_render_in_tui(tmp_path: Path) -> None:
    bus = EventBus()
    published: list[Warning] = []

    async def capture(event: Warning) -> None:
        published.append(event)

    await bus.subscribe(Warning, capture)
    warnings = _skill_warnings(tmp_path)
    expected = _expected_messages(tmp_path)
    assert [warning.message for warning in warnings] == expected["en"]
    await publish_skill_warnings(bus, warnings, session_id="session-1", request_id="request-1")
    assert [(event.code, event.display_message, event.session_id, event.request_id) for event in published] == [
        (warning.code, warning.display_message, "session-1", "request-1") for warning in warnings
    ]

    for locale, messages in expected.items():
        notifications: list[tuple[str, str]] = []
        handler = make_backend_handler(
            _screen(notifications),
            locale_controller=LocaleController(Settings(locale=locale)),
        )
        for event in published:
            await handler.on_warning(event)
        assert notifications == [(message, "Warning" if locale == "en" else "警告") for message in messages]
