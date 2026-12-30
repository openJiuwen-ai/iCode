# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Direct shortcut submission checks the agent that will receive its body."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from chrys.foundation.events import types as ev
from chrys.foundation.platform import get_platform
from chrys.service.plugins.plan import apply_plan, plan_install
from chrys.service.profiles.agents.schema import SkillConfig
from tests.app.tui.screens.test_prompt_shortcut_direct_send import (
    await_shortcut_sent,
    enable_direct_send,
    open_shortcut,
)
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    BETA,
    card_state,
    make_agent,
    profile_tag,
    running_session,
    turn_finished,
    user_bubbles,
    write_shortcut,
)
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, with_wait_deadline

if TYPE_CHECKING:
    from tests.support.engines import AgentEngineFactory

pytestmark = pytest.mark.usefixtures("immediate_shortcut_read")


def _install_managed_skills(tmp_path: Path) -> None:
    package = tmp_path / "package"
    (package / "review").mkdir(parents=True)
    for name, content in {
        "icode.plugin.yaml": (
            "plugin_api: 1\nid: example/plugin\nversion: 1.0.0\ncomponents:\n"
            "  skill/review: {path: review, alias: Review}\n"
            "  shortcut/outer: {path: outer.md, alias: zzouter}\n"
        ),
        "review/SKILL.md": "---\nname: review\ndescription: Managed review\n---\nReview.",
        "outer.md": "/review sample",
    }.items():
        plant_owner_only_bytes(package / name, content.encode("utf-8"))
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(package), scope="user")
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)


@pytest.mark.parametrize(
    ("source", "body", "preview", "invoke_skill"),
    [
        ("inline", "/review sample", True, True),
        ("inline", "/review", True, True),
        ("inline", "ordinary sample", False, False),
        ("file", "/tmp sample", True, True),
        ("file", "/usr/local/bin/tool sample", False, False),
        ("none", "/tmp sample", False, False),
        ("managed", "/Review sample", True, True),
        ("managed", "/example/plugin:skill/review sample", True, True),
    ],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_receiver_skill_submission(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    source: str,
    body: str,
    preview: bool,
    invoke_skill: bool,
) -> None:
    alpha, beta = make_agent(ALPHA), make_agent(BETA)
    if source == "inline":
        beta.skills.inline.append(SkillConfig(name="review", description="Review", instructions="Review carefully."))
    elif source == "file":
        root = tmp_path / "beta-skills"
        (root / "tmp").mkdir(parents=True)
        plant_owner_only_bytes(root / "tmp" / "SKILL.md", b"---\nname: tmp\ndescription: File skill\n---\nReview.")
        beta.skills.paths.append(str(root))
    elif source == "managed":
        # An alias hidden by the current agent becomes available after the switch.
        alpha.skills.inline.append(SkillConfig(name="review", description="Alpha review", instructions="Review."))
        await asyncio.to_thread(_install_managed_skills, tmp_path)

    write_shortcut("zzouter", f"---\nagent: {BETA}\n---\n{body}")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[alpha, beta]) as session:
        enable_direct_send(session)
        await open_shortcut(session, "zzouter")
        await session.pilot.press("enter")
        if preview:
            assert session.chat.text == body and card_state(session.main).agent.value == BETA
            assert profile_tag(session.main) == ALPHA
            assert not session.seen.of(ev.SessionOnlySwitch) and not session.seen.of(ev.UserMessage)
            assert session.model.call_count == 0
            await session.pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        (switch,) = session.seen.of(ev.SessionOnlySwitch)
        assert switch.applied and session.seen.position(switch) < session.seen.position(sent)
        assert profile_tag(session.main) == BETA
        assert session.model.call_count == 1 and user_bubbles(session.main) == [body]
        assert (
            any(
                "[Skill Reference] User explicitly invoked a skill:" in message.text
                for message in session.model.call_history[0][0]
            )
            is invoke_skill
        )
