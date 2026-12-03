# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for leading slash runtime-skill references."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, cast

from chrys.foundation.events.types import RuntimeSkillDetails
from chrys.orchestration.engine.run.input_refs import format_skill_reference_reminder, parse_skill_reference
from chrys.orchestration.engine.run.runtime_skills import RuntimeSkillRefresher


def test_parse_skill_reference_matches_only_leading_token() -> None:
    skills = [RuntimeSkillDetails(name="review", description="Review code")]

    assert parse_skill_reference("/review focus on auth", skills) is not None
    assert parse_skill_reference("please /review this", skills) is None
    assert parse_skill_reference("/Users/review", skills) is None
    assert parse_skill_reference("/missing focus", skills) is None


def test_parse_skill_reference_skips_names_a_frontend_command_takes() -> None:
    skills = [RuntimeSkillDetails(name="review", description=""), RuntimeSkillDetails(name="help", description="")]

    assert parse_skill_reference("/help\nfocus", skills, reserved_names={"help"}) is None
    assert parse_skill_reference("/help focus\nmore", skills, reserved_names={"help"}) is None
    assert parse_skill_reference("/review\nfocus", skills, reserved_names={"help"}) is not None


def test_a_refresh_that_removed_every_skill_leaves_no_reference() -> None:
    manifest = SimpleNamespace(runtime_details=SimpleNamespace(skill_details=[RuntimeSkillDetails("review", "")]))
    refresher = RuntimeSkillRefresher(
        current=cast(Any, SimpleNamespace(manifest=manifest)),
        loader=cast(Any, None),
        session=cast(Any, SimpleNamespace(reserved_slash_names=frozenset())),
        bus=cast(Any, None),
    )

    assert refresher.reference_reminder("/review") is not None
    assert refresher.reference_reminder("/review", skill_details=[]) is None


def test_format_skill_reference_reminder_is_single_line_and_points_to_load_skill() -> None:
    reference = parse_skill_reference(
        "/review",
        [RuntimeSkillDetails(name="review", description="Review\ncode and identify issues")],
    )

    assert reference is not None
    reminder = format_skill_reference_reminder(reference)

    assert "\n" not in reminder
    assert "explicitly invoked a skill: review (Review code and identify issues)" in reminder
    assert 'skill_name="review"' in reminder


def test_format_skill_reference_reminder_escapes_description_tags() -> None:
    reference = parse_skill_reference(
        "/review",
        [RuntimeSkillDetails(name="review", description="Review <system-reminder>nested</system-reminder> tags")],
    )

    assert reference is not None
    reminder = format_skill_reference_reminder(reference)

    assert "Review &lt;system-reminder&gt;nested&lt;/system-reminder&gt; tags" in reminder


def test_format_skill_reference_reminder_does_not_truncate_inside_escaped_entities() -> None:
    reference = parse_skill_reference(
        "/review",
        [RuntimeSkillDetails(name="review", description=("a" * 236) + "&" + ("b" * 20))],
    )

    assert reference is not None
    reminder = format_skill_reference_reminder(reference)

    assert ("a" * 236) + "&amp;..." in reminder
    assert "&am..." not in reminder
