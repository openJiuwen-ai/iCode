# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A write whose preview fails: the screen and the engine agree on what happened to it."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.app.tui.screens.dialogs.approval.bodies import file_edit
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    InvocationToolCallResult,
    SetApprovalMode,
)
from chrys.foundation.tool_result_metadata import TOOL_ERROR_DETAILS_METADATA_KEY, TOOL_ERROR_KIND_METADATA_KEY
from chrys.service.approval.judge import ApprovalJudge, JudgeVerdict
from chrys.service.llm.mock import MockResponse
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.profiles.models.env_bridge import activate_model_profile
from chrys.service.tools.builtins.filesystem import FilesystemTools
from tests.app.tui.screens.test_manual_reload import settings_path
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    MAIN_MODEL,
    make_agent,
    running_session,
    send_plain,
    turn_finished,
)
from tests.support.event_capture import capture_events
from tests.support.symlinks import symlink_or_skip
from tests.support.waiting import wait_for

pytestmark = pytest.mark.usefixtures("clear_model_profile_env", "frozen_earlier_heap")


@pytest.mark.parametrize(
    ("name", "saved", "reads", "asked"),
    [
        pytest.param("notes.txt", None, True, False, id="plain"),
        pytest.param("notes.txt", "now absent\n", True, False, id="starts-to-match"),
        pytest.param("notes.txt", "saved elsewhere\n", True, False, id="user-saves"),
        pytest.param(".env", None, True, True, id="sensitive"),
        pytest.param("notes.txt", None, False, True, id="cannot-read"),
    ],
)
async def test_a_write_without_a_preview(name, saved, reads, asked, agent_engine, tmp_path, monkeypatch) -> None:
    settings_path()
    activate_model_profile(MAIN_MODEL)
    target = Path.cwd() / name
    target.write_text("original\n", encoding="utf-8")
    agent = make_agent(ALPHA)
    agent.tools.builtins = ["filesystem.write", *(["filesystem.read"] if reads else [])]
    agent.approval = ApprovalConfig(default="auto", overrides={"filesystem.write": "require"})
    async with running_session(
        agent_engine, tmp_path, monkeypatch, settings=load_settings().settings, agents=[agent]
    ) as s:
        build_body = s.main._view_adapter.build_approval_body

        async def build_then_save(event: ApprovalRequest) -> object | None:
            body = await build_body(event)
            if saved is not None:
                await asyncio.to_thread(target.write_text, saved, encoding="utf-8")
            return body

        monkeypatch.setattr(s.main._view_adapter, "build_approval_body", build_then_save)
        requests = await capture_events(s.bus, ApprovalRequest)
        responses = await capture_events(s.bus, ApprovalResponse)
        results = await capture_events(s.bus, InvocationToolCallResult)
        args = {"path": str(target), "old_string": "absent", "new_string": "edited"}
        s.model.scripted = [MockResponse(tool_calls=[("edit_file", "f1", args)]), MockResponse(text="Done.")]

        await send_plain(s, "edit a file", typed=False)
        if asked:
            await wait_for(lambda: s.app.screen is not s.main, pilot=s.pilot, description="the approval dialog")
            assert responses == []
            s.main._handle_approval_response(ApprovalResponse(request_id=requests[0].request_id, reason="no"))
        await turn_finished(s)

        (response,), (result,) = responses, results
        assert response.approved is False
        assert target.read_text(encoding="utf-8") == (saved or "original\n")
        assert s.engine.mutation_tracker.get_rollback_plan(1).paths == set()
        stored = [
            content.additional_properties["_approval"]["status"]
            for message in s.engine.history_messages
            for content in message.contents
            if "_approval" in content.additional_properties
        ]
        if asked:
            assert stored == ["user_rejected"]
            assert TOOL_ERROR_DETAILS_METADATA_KEY not in result.metadata
        elif saved == "now absent\n":
            assert stored == []
            assert result.metadata[TOOL_ERROR_KIND_METADATA_KEY] == "not_previewed"
        else:
            assert stored == []
            assert result.result.startswith("Error: old_string not found")
            assert result.metadata[TOOL_ERROR_KIND_METADATA_KEY] == "old_string_not_found"
            assert result.metadata[TOOL_ERROR_DETAILS_METADATA_KEY]["path"] == str(target)


async def test_a_write_whose_link_moved_after_the_request_is_not_judged_by_the_new_file(
    agent_engine, tmp_path, monkeypatch
) -> None:
    settings_path()
    activate_model_profile(MAIN_MODEL)
    for name, text in (("shown.txt", "original\n"), ("other.txt", "absent absent\n")):
        (Path.cwd() / name).write_text(text, encoding="utf-8")
    link = Path.cwd() / "link.txt"
    symlink_or_skip(link, Path.cwd() / "shown.txt")
    agent = make_agent(ALPHA)
    agent.tools.builtins = ["filesystem.write", "filesystem.read"]
    agent.approval = ApprovalConfig(default="auto", overrides={"filesystem.write": "require"})
    async with running_session(
        agent_engine, tmp_path, monkeypatch, settings=load_settings().settings, agents=[agent]
    ) as s:
        build_body = s.main._view_adapter.build_approval_body

        async def build_then_move(event: ApprovalRequest) -> object | None:
            body = await build_body(event)
            link.unlink()
            link.symlink_to(Path.cwd() / "other.txt")
            return body

        monkeypatch.setattr(s.main._view_adapter, "build_approval_body", build_then_move)
        results = await capture_events(s.bus, InvocationToolCallResult)
        args = {"path": str(link), "old_string": "absent", "new_string": "edited"}
        s.model.scripted = [MockResponse(tool_calls=[("edit_file", "f1", args)]), MockResponse(text="Done.")]

        await send_plain(s, "edit a file", typed=False)
        await turn_finished(s)

        (result,) = results
        assert "changed after approval" in result.result
        assert (Path.cwd() / "other.txt").read_text(encoding="utf-8") == "absent absent\n"


@pytest.mark.parametrize("mode", ["manual", "auto"])
async def test_stopping_while_the_preview_is_worked_out_ends_the_turn(
    mode, agent_engine, tmp_path, monkeypatch
) -> None:
    settings_path()
    activate_model_profile(MAIN_MODEL)
    target = Path.cwd() / "notes.txt"
    target.write_text("original\n", encoding="utf-8")
    agent = make_agent(ALPHA)
    agent.tools.builtins = ["filesystem.write", "filesystem.read"]
    agent.approval = ApprovalConfig(default="auto", overrides={"filesystem.write": "require"})
    async with running_session(
        agent_engine, tmp_path, monkeypatch, settings=load_settings().settings, agents=[agent]
    ) as s:
        await s.bus.publish(SetApprovalMode(mode=mode))
        judge = create_autospec(ApprovalJudge, instance=True)
        judge.evaluate.return_value = JudgeVerdict(approved=False, reason="flagged")
        monkeypatch.setattr(s.engine.current.require_loaded().bindings.approval, "_approval_judge", judge)
        build_body = s.main._view_adapter.build_approval_body

        async def build_then_stop(event: ApprovalRequest) -> object | None:
            body = await build_body(event)
            s.main.action_interrupt()
            return body

        monkeypatch.setattr(s.main._view_adapter, "build_approval_body", build_then_stop)
        args = {"path": str(target), "old_string": "absent", "new_string": "edited"}
        s.model.scripted = [MockResponse(tool_calls=[("edit_file", "f1", args)]), MockResponse(text="Done.")]

        await send_plain(s, "edit a file", typed=False)
        await turn_finished(s)

        judge.evaluate.assert_not_called()
        assert s.app.screen is s.main
        assert target.read_text(encoding="utf-8") == "original\n"


@pytest.mark.parametrize("blocked_read", ["preview", "write-check"])
async def test_stopping_a_blocked_write_read_allows_the_app_to_close(
    blocked_read, agent_engine, tmp_path, monkeypatch
) -> None:
    settings_path()
    activate_model_profile(MAIN_MODEL)
    target = Path.cwd() / "notes.txt"
    target.write_text("original\n", encoding="utf-8")
    agent = make_agent(ALPHA)
    agent.tools.builtins = ["filesystem.write", "filesystem.read"]
    agent.approval = ApprovalConfig(default="auto", overrides={"filesystem.write": "require"})
    release = threading.Event()
    finished = threading.Event()
    readers: list[threading.Thread] = []
    plan_edit_file = file_edit.plan_edit_file
    failure_without_writing = FilesystemTools.failure_without_writing

    def block_read() -> None:
        readers.append(threading.current_thread())
        release.wait()

    def blocked_plan(path, old_string, new_string, replace_all=False, *, base_cwd=None):
        block_read()
        try:
            return plan_edit_file(path, old_string, new_string, replace_all, base_cwd=base_cwd)
        finally:
            finished.set()

    def blocked_check(self, function, arguments):
        block_read()
        try:
            return failure_without_writing(self, function, arguments)
        finally:
            finished.set()

    if blocked_read == "preview":
        monkeypatch.setattr(file_edit, "plan_edit_file", blocked_plan)
    else:
        monkeypatch.setattr(FilesystemTools, "failure_without_writing", blocked_check)
    try:
        async with running_session(
            agent_engine, tmp_path, monkeypatch, settings=load_settings().settings, agents=[agent]
        ) as s:
            args = {"path": str(target), "old_string": "absent", "new_string": "edited"}
            s.model.scripted = [MockResponse(tool_calls=[("edit_file", "f1", args)]), MockResponse(text="Done.")]
            await send_plain(s, "edit a file", typed=False)
            await wait_for(lambda: bool(readers), pilot=s.pilot, description="write read blocked")
            assert s.engine.is_turn_lifecycle_active
            s.main.action_interrupt()
            await turn_finished(s)
            assert s.app.screen is s.main
            assert target.read_text(encoding="utf-8") == "original\n"
            assert s.engine.mutation_tracker is not None
            assert s.engine.mutation_tracker.get_rollback_plan(1).paths == set()
        assert not s.app.is_running
        (reader,) = readers
        # Closing the app leaves this read alive; daemon threads do not hold up process exit.
        assert reader.is_alive()
        assert reader.daemon is True
        assert not release.is_set()
        assert target.read_text(encoding="utf-8") == "original\n"
    finally:
        release.set()
        await wait_for(lambda: not readers or finished.is_set(), description="blocked reads released")
