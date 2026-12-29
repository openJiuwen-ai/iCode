# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Direct shortcut submission checks the agent that will receive its body."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from textual import events

from chrys.foundation.events import types as ev
from chrys.foundation.platform import get_platform
from chrys.service.plugins.plan import apply_plan, plan_install
from chrys.service.profiles.agents.schema import SkillConfig
from chrys.service.state.store import JsonFileStateStore
from tests.app.tui.screens.test_prompt_shortcut_direct_send import enable_direct_send
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    BETA,
    FAST_MODEL,
    card_state,
    make_agent,
    profile_tag,
    running_session,
    turn_finished,
    type_text,
    user_bubbles,
    write_shortcut,
)
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, wait_for, with_wait_deadline

if TYPE_CHECKING:
    from tests.support.engines import AgentEngineFactory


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
    "case",
    [
        "beta",
        "off",
        "tab",
        "send",
        "alpha",
        "both",
        "bare-shared",
        "bare-target",
        "none",
        "normal",
        "path",
        "file-empty",
        "file-tmp",
        "file-same-empty",
        "path-new-files",
        "normal-new-files",
        "edited-source",
        "shared-on",
        "shared-off",
        "cwd-on",
        "cwd-disabled",
        "model-only",
        "invalid-inline",
        "case-sensitive",
        "fullwidth",
        "leading",
        "arguments",
        "folded",
        "builtin-multiline",
        "builtin-alias",
        "same-agent",
        "managed-alias",
        "managed-qualified",
        "managed-unknown",
        "outer-pin",
    ],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_receiver_skill_submission(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    alpha, beta = make_agent(ALPHA), make_agent(BETA)
    preview = case not in {
        "none",
        "normal",
        "path",
        "file-same-empty",
        "path-new-files",
        "normal-new-files",
        "shared-off",
        "cwd-disabled",
        "model-only",
        "invalid-inline",
        "case-sensitive",
        "builtin-multiline",
        "builtin-alias",
        "same-agent",
        "managed-unknown",
        "outer-pin",
    }
    body = {
        "bare-shared": "/review",
        "bare-target": "/review",
        "normal": "ordinary sample",
        "path": "/usr/local/bin/tool sample",
        "path-new-files": "/usr/local/bin/tool sample",
        "normal-new-files": "ordinary sample",
        "file-empty": "/tmp sample",
        "file-tmp": "/tmp sample",
        "case-sensitive": "/Review sample",
        "fullwidth": "／review sample",  # noqa: RUF001 — exercise the supported fullwidth slash
        "leading": "  /review sample",
        "builtin-multiline": "/new\nexplanation",
        "builtin-alias": "/details\nexplanation",
        "managed-alias": "/Review sample",
        "managed-qualified": "/example/plugin:skill/review sample",
        "managed-unknown": "/example/plugin:skill/missing sample",
    }.get(case, "/review sample")
    if case == "bare-target":
        alpha.skills.inline.append(SkillConfig(name="reviewer", description="Other", instructions="Other."))
    if case in {"alpha", "both", "bare-shared", "managed-alias", "managed-qualified", "managed-unknown", "outer-pin"}:
        alpha.skills.inline.append(SkillConfig(name="review", description="Alpha review", instructions="Review."))
    no_target_inline = {
        "alpha",
        "none",
        "file-same-empty",
        "path-new-files",
        "normal-new-files",
        "edited-source",
        "file-empty",
        "file-tmp",
        "shared-on",
        "shared-off",
        "cwd-on",
        "cwd-disabled",
        "model-only",
        "managed-alias",
        "managed-qualified",
        "managed-unknown",
    }
    if case not in no_target_inline:
        beta.skills.inline.append(
            SkillConfig(
                name={"builtin-multiline": "new", "builtin-alias": "details"}.get(case, "review"),
                description="" if case == "invalid-inline" else "Beta review",
                instructions="Review carefully.",
            )
        )
    if case in {"file-empty", "file-tmp", "file-same-empty", "path-new-files", "normal-new-files", "edited-source"}:
        root = tmp_path / "beta-skills"
        root.mkdir()
        beta.skills.paths.append(str(root))
        if case == "file-same-empty":
            alpha.skills.paths.append(str(root))
        if case == "file-tmp":
            (root / "tmp").mkdir()
            plant_owner_only_bytes(root / "tmp" / "SKILL.md", b"---\nname: tmp\ndescription: File skill\n---\nReview.")
    if case in {"shared-on", "shared-off"}:
        alpha.skills.auto_load_user_agents_skills = False
        beta.skills.auto_load_user_agents_skills = case == "shared-on"
    if case in {"cwd-on", "cwd-disabled"}:
        alpha.skills.auto_load_cwd_agents_skills = False
    if case.startswith("managed-") or case == "outer-pin":
        await asyncio.to_thread(_install_managed_skills, tmp_path)
    declaration = {"model-only": "model: Fast", "same-agent": "agent: Alpha"}.get(case, "agent: Beta")
    template = "$ARGUMENTS" if case in {"arguments", "folded"} else body
    if case != "outer-pin":
        write_shortcut("zzouter", f"---\n{declaration}\n---\n{template}")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[alpha, beta]) as session:
        if case != "off":
            enable_direct_send(session)
        session.engine.settings_handle.override(workdir_skills_enabled=case == "cwd-on")
        if case == "edited-source":
            edited_alpha = make_agent(ALPHA)
            edited_alpha.skills.paths = list(beta.skills.paths)
            session.main._services.agent_registry.register(edited_alpha)
        invocation = "/zzouter " + body if case in {"arguments", "folded"} else "/zzouter"
        if case == "folded":
            body += "\nmore" * 6
            invocation = "/zzouter " + body
            await session.chat._on_paste(events.Paste(invocation))
        else:
            await type_text(session.pilot, invocation)
        await wait_for(
            lambda: session.main._suggestions._prompt_shortcuts_loading is None,
            pilot=session.pilot,
            description="shortcuts ready",
        )
        if case == "send":
            await click_when_settled(session.pilot, "#send-btn")
        else:
            await session.pilot.press("tab" if case == "tab" else "enter")
        if preview:
            draft = session.bar.draft()
            assert draft.sent_text() == body.strip()
            assert draft.owner is not None
            assert card_state(session.main).agent is not None
            assert profile_tag(session.main) == ALPHA
            for event in (
                ev.SessionOnlySwitch,
                ev.UserMessage,
                ev.TurnStarted,
                ev.InvocationToolCallStart,
                ev.PromptCommandsRunning,
            ):
                assert session.seen.of(event) == []
            assert session.model.call_count == 0
            assert user_bubbles(session.main) == []
            saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
            assert saved is None or not [message for message in saved["messages"] if message.role == "user"]
            await session.pilot.press("enter")
        await wait_for(lambda: bool(session.seen.of(ev.UserMessage)), pilot=session.pilot, description="confirmed send")
        await turn_finished(session, opener=session.seen.of(ev.UserMessage)[0])
        assert profile_tag(session.main) == (ALPHA if case in {"model-only", "same-agent", "outer-pin"} else BETA)
        assert len(session.seen.of(ev.SessionOnlySwitch)) == (0 if case in {"outer-pin", "same-agent"} else 1)
        assert len(session.seen.of(ev.UserMessage)) == 1
        assert session.model.call_count == 1
        message = session.seen.of(ev.UserMessage)[0]
        started = session.seen.of(ev.TurnStarted)[0]
        assert session.seen.position(message) < session.seen.position(started)
        if switches := session.seen.of(ev.SessionOnlySwitch):
            assert switches[0].applied is True
            assert session.seen.position(switches[0]) < session.seen.position(message)
        assert session.seen.of(ev.InvocationToolCallStart) == []
        assert session.seen.of(ev.PromptCommandsRunning) == []
        reminder = case not in {
            "alpha",
            "none",
            "normal",
            "path",
            "file-empty",
            "file-same-empty",
            "path-new-files",
            "normal-new-files",
            "edited-source",
            "shared-on",
            "shared-off",
            "cwd-on",
            "cwd-disabled",
            "model-only",
            "invalid-inline",
            "case-sensitive",
            "builtin-multiline",
            "builtin-alias",
            "same-agent",
            "managed-unknown",
            "outer-pin",
        }
        assert (
            any(
                "[Skill Reference] User explicitly invoked a skill:" in message.text
                for message in session.model.call_history[0][0]
            )
            is reminder
        )
        saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert [message.text for message in saved["messages"] if message.role == "user"] == [body.strip()]
        assert user_bubbles(session.main) == [body.strip()]
        if case == "model-only":
            assert session.seen.of(ev.SessionOnlySwitch)[0].model_profile == FAST_MODEL
