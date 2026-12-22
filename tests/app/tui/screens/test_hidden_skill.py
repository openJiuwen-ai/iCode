# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The TUI keeps hidden skills out of model catalogs while slash and prose calls still load them."""

from __future__ import annotations

import asyncio

import pytest

from chrys.foundation.config.settings import Settings
from tests.app import _hidden_skill_support as hidden
from tests.app.tui.screens import test_prompt_shortcut_send as harness
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, wait_for, with_wait_deadline

pytestmark = pytest.mark.usefixtures("clear_model_profile_env", "frozen_earlier_heap")


@pytest.mark.parametrize(("prompt", "slash"), hidden.CASES)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_tui_can_explicitly_invoke_a_hidden_skill(agent_engine, tmp_path, monkeypatch, prompt, slash) -> None:
    skill_root = await asyncio.to_thread(hidden.write_hidden_skill, tmp_path / "skills")
    profile = hidden.hidden_skill_profile(skill_root, name=harness.ALPHA)
    async with harness.running_session(
        agent_engine,
        tmp_path,
        monkeypatch,
        agents=(profile,),
        models=harness.mock_models(),
        settings=Settings(model_profile=harness.MAIN_MODEL, workspace_change_notice=False, session_title_auto=False),
    ) as session:
        session.model.scripted.extend(hidden.hidden_skill_responses())
        if slash:
            await harness.type_text(session.pilot, f"/{hidden.SKILL}")
            await wait_for(
                lambda: any(row.split()[:1] == [f"/{hidden.SKILL}"] for row in harness._suggestion_rows(session.main)),
                pilot=session.pilot,
                description="hidden skill listed in completions",
            )
            await session.pilot.press("escape")
            session.chat.clear()
            await wait_for(
                lambda: session.chat.text == "" and not harness.suggestions_open(session.main),
                pilot=session.pilot,
                description="composer cleared",
            )
        await harness.send_plain(session, prompt, typed=False)
        await harness.turn_finished(session)
        hidden.assert_hidden_skill_requests(session.model, prompt=prompt, slash=slash)
